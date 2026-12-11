"""Twinscape server: scene API, asset streaming, pipeline runs, Home Assistant bridge, SPA."""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
from pathlib import Path

from fastapi import Body, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse

from twinscape_pipelines import storage

from . import __version__
from .ha import HomeAssistant, bound_entities
from .jobs import Jobs
from .scenes import SceneError, SceneStore, asset_uri, build_owner, debug_layer, default_refs, layer_status, validate

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("twinscape")

STATIC = Path(os.environ.get("STATIC_ROOT", Path(__file__).resolve().parents[2] / "web" / "dist"))
SEED = Path(os.environ.get("SCENE_SEED_DIR", Path(__file__).resolve().parents[2] / "scenes"))
EDIT_TOKEN = os.environ.get("TWINSCAPE_EDIT_TOKEN", "")
CHUNK = 8 * 1024 * 1024  # bounded ranged reads: Garage drops slow readers mid-stream

store = SceneStore(default_refs(), SEED if SEED.exists() else None)
ha = HomeAssistant()
jobs = Jobs()


@contextlib.asynccontextmanager
async def lifespan(_app: FastAPI):
    await ha.start()
    yield
    await ha.stop()


app = FastAPI(title="Twinscape", version=__version__, lifespan=lifespan)


def _scene(scene_id: str) -> dict:
    try:
        return store.get(scene_id)
    except KeyError:
        raise HTTPException(404, f"no scene {scene_id}") from None


def _check_edit(request: Request) -> None:
    if EDIT_TOKEN and request.headers.get("x-twinscape-token") != EDIT_TOKEN:
        raise HTTPException(403, "editing needs the edit token")


# --------------------------------------------------------------------------- meta


@app.get("/api/health")
def health() -> dict:
    return {"ok": True, "version": __version__}


@app.get("/api/status")
def status() -> dict:
    """Everything an operator needs to debug the platform itself, in one call."""
    return {
        "version": __version__,
        "scenes": default_refs(),
        "homeAssistant": {"enabled": ha.enabled, "connected": ha.connected, "error": ha.last_error,
                          "entities": len(ha.states)},
        "pipelines": {"enabled": jobs.enabled, "namespace": jobs.namespace, "image": jobs.image, "error": jobs.error},
        "editProtected": bool(EDIT_TOKEN),
    }


# --------------------------------------------------------------------------- scenes


@app.get("/api/scenes")
def list_scenes() -> list[dict]:
    return store.all()


@app.get("/api/scenes/{scene_id}")
def get_scene(scene_id: str) -> dict:
    return _scene(scene_id)


@app.put("/api/scenes/{scene_id}")
def put_scene(scene_id: str, request: Request, scene: dict = Body(...)) -> dict:
    _check_edit(request)
    try:
        return store.save(scene_id, scene)
    except SceneError as exc:
        raise HTTPException(422, str(exc)) from None


@app.post("/api/scenes/validate")
def validate_scene(scene: dict = Body(...)) -> dict:
    try:
        validate(scene)
        return {"ok": True}
    except SceneError as exc:
        return {"ok": False, "error": str(exc)}


@app.get("/api/scenes/{scene_id}/status")
def scene_status(scene_id: str) -> dict:
    sc = _scene(scene_id)
    return {lay["id"]: layer_status(sc, lay) for lay in sc["layers"] if lay.get("kind") != "ha-lights"}


@app.get("/api/scenes/{scene_id}/layers/{layer_id}/build")
def layer_build_report(scene_id: str, layer_id: str) -> Response:
    sc = _scene(scene_id)
    try:
        data = storage.get_bytes(asset_uri(sc, f"layers/{layer_id}/build.json"))
    except Exception:  # noqa: BLE001
        raise HTTPException(404, "never built") from None
    return Response(data, media_type="application/json", headers={"cache-control": "no-cache"})


@app.get("/api/scenes/{scene_id}/debug")
def scene_debug(scene_id: str) -> dict:
    """Everything the debug panel needs in one read: build manifests, freshness, last run.

    Reads the manifests and source heads itself so the panel shows the built ETag
    next to the current one, and the newest job per layer, without a second round.
    """
    sc = _scene(scene_id)
    reports: dict[str, dict | None] = {}
    current: dict[str, dict | None] = {}
    for lay in sc["layers"]:
        if lay.get("kind") == "ha-lights":
            continue
        owner = build_owner(lay)
        try:
            reports[owner] = json.loads(storage.get_bytes(asset_uri(sc, f"layers/{owner}/build.json")))
        except Exception:  # noqa: BLE001
            reports[owner] = None
        src = (reports[owner] or {}).get("source") or ""
        if src.startswith("s3://"):
            try:
                current[owner] = storage.head(src)
            except Exception:  # noqa: BLE001
                current[owner] = None
    return {"pipelines": {"enabled": jobs.enabled, "error": jobs.error, "namespace": jobs.namespace},
            "layers": debug_layer(sc, reports, current, jobs.runs(scene_id))}


@app.api_route("/api/scenes/{scene_id}/assets/{path:path}", methods=["GET", "HEAD"])
async def get_asset(scene_id: str, path: str, request: Request) -> Response:
    sc = _scene(scene_id)
    try:
        uri = asset_uri(sc, path)
    except SceneError:
        raise HTTPException(400, "bad path") from None
    bucket, key = storage.parse(uri)
    s3 = storage.client(bucket)
    try:
        head = await asyncio.to_thread(s3.head_object, Bucket=bucket, Key=key)
    except Exception:  # noqa: BLE001
        raise HTTPException(404, f"no asset {path}") from None
    etag = head["ETag"]
    size = head["ContentLength"]
    # Keys are stable across rebuilds, so revalidate every time (ETag -> 304)
    # instead of caching by age, or a rebuild stays invisible for the TTL.
    headers = {"etag": etag, "cache-control": "no-cache", "content-length": str(size),
               "x-twinscape-sha256": head.get("Metadata", {}).get("sha256", "")}
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers={"etag": etag, "cache-control": "no-cache"})
    ctype = head.get("ContentType") or "application/octet-stream"
    if request.method == "HEAD":
        return Response(status_code=200, headers=headers, media_type=ctype)

    async def body():
        off = 0
        while off < size:
            end = min(off + CHUNK, size) - 1
            for attempt in range(3):
                try:
                    obj = await asyncio.to_thread(s3.get_object, Bucket=bucket, Key=key, Range=f"bytes={off}-{end}")
                    data = await asyncio.to_thread(obj["Body"].read)
                    break
                except Exception as exc:  # noqa: BLE001
                    log.warning("chunk %s-%s of %s failed (%s), attempt %s", off, end, key, exc, attempt + 1)
                    if attempt == 2:
                        raise
                    await asyncio.sleep(0.5 * (attempt + 1))
            yield data
            off = end + 1

    return StreamingResponse(body(), media_type=ctype, headers=headers)


# --------------------------------------------------------------------------- pipelines


@app.get("/api/pipelines")
def pipelines(scene: str | None = None) -> dict:
    return {"enabled": jobs.enabled, "error": jobs.error, "runs": jobs.runs(scene)}


@app.post("/api/scenes/{scene_id}/layers/{layer_id}/build")
def trigger_build(scene_id: str, layer_id: str, request: Request) -> dict:
    _check_edit(request)
    sc = _scene(scene_id)
    lay = next((x for x in sc["layers"] if x["id"] == layer_id), None)
    if not lay or not lay.get("build"):
        raise HTTPException(404, "layer has no build recipe")
    try:
        name = jobs.create(scene_id, store.uri(scene_id), layer_id)
    except RuntimeError as exc:
        raise HTTPException(503, str(exc)) from None
    return {"job": name}


@app.get("/api/pipelines/{name}/logs")
def job_logs(name: str) -> Response:
    return Response(jobs.logs(name), media_type="text/plain")


# --------------------------------------------------------------------------- Home Assistant


@app.get("/api/scenes/{scene_id}/ha/states")
def ha_states(scene_id: str) -> dict:
    sc = _scene(scene_id)
    bound = bound_entities(sc)
    return {"connected": ha.connected, "enabled": ha.enabled, "error": ha.last_error,
            "states": ha.subset(bound), "organisation": ha.organisation(bound)}


@app.post("/api/scenes/{scene_id}/ha/call")
async def ha_call(scene_id: str, payload: dict = Body(...)) -> dict:
    sc = _scene(scene_id)
    entity, service = payload.get("entity"), payload.get("service", "toggle")
    if entity not in bound_entities(sc):
        raise HTTPException(403, "entity is not bound in this scene")
    if not ha.enabled:
        raise HTTPException(503, "Home Assistant not configured")
    try:
        await ha.call(entity, service, payload.get("data"))
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None
    return {"ok": True}


@app.websocket("/api/scenes/{scene_id}/ha/stream")
async def ha_stream(ws: WebSocket, scene_id: str) -> None:
    await ws.accept()
    try:
        sc = store.get(scene_id)
    except Exception:  # noqa: BLE001
        await ws.close(code=4404)
        return
    allowed = bound_entities(sc)
    q: asyncio.Queue = asyncio.Queue()
    ha.listeners.add(q)
    try:
        await ws.send_text(json.dumps({"type": "snapshot", "states": ha.subset(allowed),
                                       "connected": ha.connected,
                                       "organisation": ha.organisation(allowed)}))
        while True:
            st = await q.get()
            if st["entity_id"] in allowed:
                from .ha import _slim
                await ws.send_text(json.dumps({"type": "state", "state": _slim(st)}))
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        ha.listeners.discard(q)


# --------------------------------------------------------------------------- SPA


@app.get("/{full_path:path}")
def spa(full_path: str) -> Response:
    if full_path.startswith("api/"):
        return JSONResponse({"detail": "not found"}, status_code=404)
    root = STATIC.resolve()
    candidate = (root / full_path).resolve()
    if full_path and candidate.is_file() and root in candidate.parents:
        cache = "public, max-age=31536000, immutable" if "/assets/" in f"/{full_path}" else "no-cache"
        return FileResponse(candidate, headers={"cache-control": cache})
    index = root / "index.html"
    if not index.exists():
        return JSONResponse({"detail": "web build missing"}, status_code=503)
    return FileResponse(index, headers={"cache-control": "no-cache"})
