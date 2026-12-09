"""Scene manifests: load, validate, enrich with build status, save with history."""
from __future__ import annotations

import datetime as dt
import json
import logging
import os
from pathlib import Path
from typing import Any

import yaml

from twinscape_pipelines import storage

log = logging.getLogger("twinscape.scenes")

LAYER_KINDS = {"gltf", "splat", "ha-lights"}


class SceneError(ValueError):
    pass


def validate(scene: dict) -> dict:
    """Light structural validation — enough to keep a bad edit from breaking the viewer."""
    if not isinstance(scene, dict):
        raise SceneError("scene must be a mapping")
    for key in ("id", "title", "storage", "layers"):
        if key not in scene:
            raise SceneError(f"missing '{key}'")
    st = scene["storage"]
    if not isinstance(st, dict) or not st.get("bucket") or not st.get("prefix"):
        raise SceneError("storage needs bucket + prefix")
    ids = set()
    for lay in scene["layers"]:
        if not isinstance(lay, dict) or not lay.get("id"):
            raise SceneError("every layer needs an id")
        if lay["id"] in ids:
            raise SceneError(f"duplicate layer id {lay['id']}")
        ids.add(lay["id"])
        if lay.get("kind") not in LAYER_KINDS:
            raise SceneError(f"layer {lay['id']}: kind must be one of {sorted(LAYER_KINDS)}")
        if lay["kind"] in ("gltf", "splat") and not lay.get("asset"):
            raise SceneError(f"layer {lay['id']}: needs an asset")
        tr = lay.get("transform") or {}
        for k, n in (("translation", 3), ("rotation", 3), ("scale", 3)):
            v = tr.get(k)
            if v is not None and (not isinstance(v, list) or len(v) != n or not all(isinstance(x, (int, float)) for x in v)):
                raise SceneError(f"layer {lay['id']}: transform.{k} must be {n} numbers")
    for b in (scene.get("bindings") or {}).get("lights", []) or []:
        if not str(b.get("entity", "")).startswith("light."):
            raise SceneError(f"binding {b}: only light.* entities can be bound (for now)")
    return scene


class SceneStore:
    """Scenes live in object storage; bundled YAML files seed them on first use."""

    def __init__(self, refs: list[str], seed_dir: Path | None) -> None:
        self.refs = refs  # s3:// uris of scene.yaml
        self.seed_dir = seed_dir
        self._by_id: dict[str, str] = {}

    def _seed(self, uri: str) -> dict | None:
        if not self.seed_dir:
            return None
        for f in sorted(self.seed_dir.glob("*.yaml")):
            sc = yaml.safe_load(f.read_text())
            st = sc.get("storage", {})
            if f"s3://{st.get('bucket')}/{st.get('prefix', '').strip('/')}/scene.yaml" == uri:
                log.info("seeding %s from %s", uri, f)
                storage.put_bytes(f.read_bytes(), uri, "application/yaml")
                return sc
        return None

    def load_uri(self, uri: str) -> dict:
        try:
            sc = yaml.safe_load(storage.get_bytes(uri))
        except Exception as exc:  # noqa: BLE001
            if "NoSuchKey" in repr(exc) or "404" in repr(exc):
                sc = self._seed(uri)
                if sc is None:
                    raise
            else:
                raise
        self._by_id[sc["id"]] = uri
        return sc

    def all(self) -> list[dict]:
        out = []
        for uri in self.refs:
            try:
                sc = self.load_uri(uri)
                out.append({"id": sc["id"], "title": sc.get("title"), "uri": uri,
                            "views": list((sc.get("views") or {}).keys())})
            except Exception as exc:  # noqa: BLE001
                out.append({"uri": uri, "error": str(exc)})
        return out

    def uri(self, scene_id: str) -> str:
        if scene_id not in self._by_id:
            self.all()
        if scene_id not in self._by_id:
            raise KeyError(scene_id)
        return self._by_id[scene_id]

    def get(self, scene_id: str) -> dict:
        return self.load_uri(self.uri(scene_id))

    def save(self, scene_id: str, scene: dict) -> dict:
        validate(scene)
        if scene["id"] != scene_id:
            raise SceneError("scene id cannot change")
        uri = self.uri(scene_id)
        # keep history: every save leaves the previous version next to it
        try:
            prev = storage.get_bytes(uri)
            ts = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
            storage.put_bytes(prev, uri.rsplit("/", 1)[0] + f"/history/scene-{ts}.yaml", "application/yaml")
        except Exception as exc:  # noqa: BLE001
            log.warning("could not snapshot previous scene: %s", exc)
        storage.put_bytes(yaml.safe_dump(scene, sort_keys=False, allow_unicode=True).encode(), uri, "application/yaml")
        return scene


def asset_uri(scene: dict, path: str) -> str:
    st = scene["storage"]
    path = path.lstrip("/")
    if ".." in path.split("/"):
        raise SceneError("bad path")
    return f"s3://{st['bucket']}/{st['prefix'].strip('/')}/{path}"


def build_owner(layer: dict) -> str:
    """The layer whose build produces this layer's assets (a derived layer has no recipe)."""
    if layer.get("build"):
        return layer["id"]
    asset = layer.get("asset", "")
    if asset.startswith("layers/"):
        return asset.split("/")[1]
    return layer["id"]


def debug_layer(scene: dict, reports: dict[str, dict | None],
                current: dict[str, dict | None], runs: list[dict]) -> dict[str, dict]:
    """Assemble the debug panel's per-layer view from already-read build manifests.

    Pure: the caller does the storage reads and passes build reports keyed by build
    owner, the current source heads keyed by build owner, and the job runs (newest
    first). Keeping this free of I/O makes the empty/stale/last-run rules testable.
    """
    last: dict[str, dict] = {}
    for r in runs:
        last.setdefault(r.get("layer") or "", r)
    out: dict[str, dict] = {}
    for lay in scene["layers"]:
        if lay.get("kind") == "ha-lights":
            continue
        lid = lay["id"]
        owner = build_owner(lay)
        rep = reports.get(owner)
        entry: dict[str, Any] = {"id": lid, "buildLayer": owner, "kind": lay.get("kind")}
        if rep is None:
            entry["build"] = None
            entry["state"] = "never-built" if lay.get("build") else "static"
        else:
            src = rep.get("source") or ""
            built = (rep.get("sourceHead") or {}).get("etag")
            entry["build"] = {
                "status": rep.get("status"), "finished": rep.get("finished"),
                "seconds": rep.get("seconds"), "recipe": rep.get("recipe"),
                "source": src, "error": rep.get("error"),
                "sourceHead": rep.get("sourceHead"), "outputs": rep.get("outputs"),
                "diff": rep.get("diff"),
            }
            cur = current.get(owner)
            if src.startswith("s3://") and built and cur:
                entry["sourceNow"] = {"etag": cur["etag"], "lastModified": cur.get("lastModified"),
                                     "size": cur.get("size")}
                entry["stale"] = cur["etag"] != built
            elif src.startswith("s3://"):
                entry["sourceError"] = "source unavailable"
        entry["lastRun"] = last.get(lid)
        out[lid] = entry
    return out


def layer_status(scene: dict, layer: dict) -> dict[str, Any]:
    """Build report summary + freshness against the source object."""
    lid = layer["id"]
    owner = build_owner(layer)
    out: dict[str, Any] = {"buildLayer": owner}
    try:
        rep = json.loads(storage.get_bytes(asset_uri(scene, f"layers/{owner}/build.json")))
    except Exception:  # noqa: BLE001
        out["state"] = "never-built" if layer.get("build") or owner != lid else "static"
        return out
    out.update({k: rep.get(k) for k in ("status", "finished", "seconds", "recipe", "source", "error")})
    out["outputs"] = {k: {"bytes": v.get("bytes"), "sha256": (v.get("sha256") or "")[:12]}
                      for k, v in (rep.get("outputs") or {}).items()}
    src = rep.get("source", "")
    built = (rep.get("sourceHead") or {}).get("etag")
    out["state"] = rep.get("status", "unknown")
    if src.startswith("s3://") and built:
        try:
            cur = storage.head(src)
            out["sourceNow"] = {"etag": cur["etag"], "lastModified": cur["lastModified"]}
            if cur["etag"] != built:
                out["state"] = "stale"
        except Exception as exc:  # noqa: BLE001
            out["sourceError"] = str(exc)
    return out


def default_refs() -> list[str]:
    raw = os.environ.get("TWINSCAPE_SCENES", "")
    return [r.strip() for r in raw.split(",") if r.strip()]
