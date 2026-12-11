"""Build scene layers: fetch a source, run its recipe, publish artifacts + a build report.

    tsp build scenes/achterhekers57.yaml --layer house
    tsp build s3://bim/twinscape/achterhekers57/scene.yaml --all

Every layer build writes ``layers/<id>/build.json`` next to its artifacts. That
report records the source object's ETag / LastModified, so the platform can
flag a layer as STALE when its source changes. (A derived artifact verifies
perfectly against itself; only a freshness check against its source catches
"consistent but old".)

Recipes
-------
ifc     IFC -> model.glb (meshopt) + index.json (+ spaces.glb room volumes)
usd     any USD/USDZ (optionally limited to root prims) -> model.glb (meshopt, webp)
splat   PLY/SPZ/SOG/... Gaussian splat -> splat.spz (optionally rotated/filtered)
gltf    an existing glTF/GLB -> model.glb (meshopt, webp)
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import yaml

from . import storage

TOOLS_DIR = Path(os.environ.get("TWINSCAPE_NODE_TOOLS", Path(__file__).resolve().parents[1] / "node_modules" / ".bin"))


def _bin(name: str) -> str:
    p = TOOLS_DIR / name
    return str(p) if p.exists() else (shutil.which(name) or name)


def _sha(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_scene(ref: str) -> tuple[dict, str | None]:
    if ref.startswith("s3://"):
        return yaml.safe_load(storage.get_bytes(ref)), ref
    return yaml.safe_load(Path(ref).read_text()), None


def layer_uri(scene: dict, layer_id: str, name: str) -> str:
    st = scene["storage"]
    return f"s3://{st['bucket']}/{st['prefix'].strip('/')}/layers/{layer_id}/{name}"


class Steps:
    def __init__(self) -> None:
        self.log: list[dict] = []

    def run(self, name: str, cmd: list[str] | None = None, fn=None, **kw):
        t = time.time()
        print(f"--> {name}", flush=True)
        rec: dict = {"step": name}
        try:
            if cmd:
                print("    $ " + " ".join(cmd), flush=True)
                p = subprocess.run(cmd, capture_output=True, text=True, **kw)
                tail = (p.stdout + p.stderr).strip().splitlines()[-12:]
                for line in tail:
                    print("    " + line, flush=True)
                rec["output"] = tail
                if p.returncode:
                    raise RuntimeError(f"{name}: exit {p.returncode}")
                return p
            return fn()
        finally:
            rec["seconds"] = round(time.time() - t, 2)
            self.log.append(rec)


def optimize_glb(steps: Steps, src: Path, dst: Path, texture_size: int = 2048) -> None:
    steps.run("optimize (gltf-transform: meshopt, webp, keep node identity)", [
        _bin("gltf-transform"), "optimize", str(src), str(dst),
        "--compress", "meshopt", "--texture-compress", "webp", "--texture-size", str(texture_size),
        # node names carry identity (IFC GlobalId / USD prim path): never join or flatten
        "--join", "false", "--flatten", "false", "--instance", "false",
        "--simplify", "false", "--palette", "false",
    ])


def recipe_ifc(steps: Steps, src: Path, work: Path, opts: dict) -> dict[str, Path]:
    from . import ifc2glb, ifc_index
    raw = work / "raw.glb"
    exclude = tuple(opts.get("exclude", ifc2glb.DEFAULT_EXCLUDE))
    rep = steps.run("ifc2glb (IfcOpenShell geometry, GlobalId node names)",
                    fn=lambda: ifc2glb.convert(str(src), str(raw), exclude=exclude))
    steps.log[-1]["report"] = rep
    out = {"model.glb": work / "model.glb"}
    optimize_glb(steps, raw, out["model.glb"])
    idx = steps.run("ifc_index (storeys, rooms, fixtures, psets)", fn=lambda: ifc_index.build(str(src)))
    steps.log[-1]["report"] = idx["counts"]
    (work / "index.json").write_text(json.dumps(idx, separators=(",", ":"), ensure_ascii=False))
    out["index.json"] = work / "index.json"
    if opts.get("spaces", True):
        sp_raw = work / "spaces_raw.glb"
        r2 = steps.run("ifc2glb spaces (IfcSpace volumes)",
                       fn=lambda: ifc2glb.convert(str(src), str(sp_raw), include=("IfcSpace",)))
        steps.log[-1]["report"] = r2
        if r2["elements"]:
            out["spaces.glb"] = work / "spaces.glb"
            optimize_glb(steps, sp_raw, out["spaces.glb"])
    return out


def recipe_usd(steps: Steps, src: Path, work: Path, opts: dict) -> dict[str, Path]:
    from . import usd2glb
    raw = work / "raw.glb"
    rep = steps.run("usd2glb (OpenUSD compose -> glTF)", fn=lambda: usd2glb.convert(
        str(src), raw, opts.get("roots"), int(opts.get("maxTexture", 2048)), bool(opts.get("lights", True))))
    steps.log[-1]["report"] = rep.__dict__
    if not rep.meshes:
        raise RuntimeError("usd2glb produced no meshes")
    out = {"model.glb": work / "model.glb"}
    optimize_glb(steps, raw, out["model.glb"], int(opts.get("maxTexture", 2048)))
    return out


def recipe_gltf(steps: Steps, src: Path, work: Path, opts: dict) -> dict[str, Path]:
    out = {"model.glb": work / "model.glb"}
    optimize_glb(steps, src, out["model.glb"], int(opts.get("maxTexture", 2048)))
    return out


COL_X, COL_Z = -1.02, 0.34  # IFC HE200B column, site frame (the anchor of the fit)


def _register_steps(reg: dict) -> list[str]:
    """Bake a horizontal similarity into the asset (post-actions frame).

    The registration is the column-vector map

        p' = s * R(yaw) * (p - a) + a + d

    with R(yaw) a rotation about +Y. Measured against splat-transform 3.13.1
    (probed on synthetic single-gaussian clouds, 2026-12-10):

      * ``-r "0,g,0"`` applies, in the column convention, the XZ block
        ``[[cos g, -sin g], [sin g, cos g]]`` -- so ``g = yaw`` realises R(yaw)
        directly (-yaw gives the transpose, which scores much worse).
      * ``-t "tx,ty,tz"`` is NOT a plain translation: it maps to the offset
        ``(-tx, -ty, +tz)`` (x/y sign-flipped, z as given). A naive
        ``-t t_des`` therefore lands ~2*tx off in x. The offset we actually
        want is ``t = a + d - s*R*a``; passing ``-t "-tx,0,tz"`` realises it.

    One invocation ``-s s -r "0,yaw,0" -t "-tx,0,tz"`` (after the build
    actions) was verified to reproduce the fit on the output cloud:
    mean wall distance 0.399 -> 0.299 m, points within 0.35 m of the anchor
    column 430 -> 5,886 (the same numbers as the Python similarity fit on
    the raw cloud, 0.304/0.282 depending on sample -- the asset round-trip
    through SPZ is the dominant residual, not the composition).
    """
    anchor = reg.get("anchor", [COL_X, COL_Z])
    delta = reg.get("translation", [0.0, 0.0])
    ax, az = float(anchor[0]), float(anchor[1])
    dx, dz = float(delta[0]), float(delta[1])
    s = float(reg.get("scale", 1.0))
    yaw = float(reg.get("yawDeg", 0.0))
    if s == 1.0 and yaw == 0.0 and dx == 0.0 and dz == 0.0:
        return []
    th = math.radians(yaw)
    cos_, sin_ = math.cos(th), math.sin(th)
    # offset t = a + d - s*R*a, with R*a = (ax*cos - az*sin, ax*sin + az*cos)
    rax = ax * cos_ - az * sin_
    raz = ax * sin_ + az * cos_
    tx = ax + dx - s * rax
    tz = az + dz - s * raz
    steps: list[str] = []
    if s != 1.0:
        steps += ["-s", repr(s)]
    if yaw != 0.0:
        steps += ["-r", f"0,{yaw:g},0"]
    if tx != 0.0 or tz != 0.0:
        # splat-transform applies -t as (-tx, -ty, +tz): negate x.
        steps += ["-t", f"{(-tx):g},0,{tz:g}"]
    return steps


def _affine_matrix(reg: dict) -> tuple[tuple[float, float], tuple[float, float]]:
    """2x2 XZ matrix for a register block.

    ``matrix`` (explicit [[m00,m01],[m10,m11]]) wins verbatim -- the align
    panel emits the exact composed matrix (shear included). Otherwise
    A = R(yaw) * diag(scaleX, scaleZ), bake convention XZ [[c,-s],[s,c]]
    (which is three.js rotationY(-yaw))."""
    m = reg.get("matrix")
    if m:
        return ((float(m[0][0]), float(m[0][1])), (float(m[1][0]), float(m[1][1])))
    sx = float(reg.get("scaleX", reg.get("scale", 1.0)))
    sz = float(reg.get("scaleZ", reg.get("scale", 1.0)))
    yaw = float(reg.get("yawDeg", 0.0))
    th = math.radians(yaw)
    c, sn = math.cos(th), math.sin(th)
    return ((c * sx, -sn * sz), (sn * sx, c * sz))


def _apply_affine_ply(src: Path, dst: Path, reg: dict) -> None:
    """Bake an anisotropic registration into a PLY cloud.

    splat-transform's -s is uniform-only, so R*diag(sx,sz) with sx != sz
    (or any scaleY != 1) cannot be expressed as -s/-r/-t actions. This
    rewrites gaussian centres directly: p' = A(p-a)+a+d in the post-action
    (Y-up) frame, where A is R(yaw)*diag(scaleX,scaleZ) in XZ and Y scales
    about the anchor's Y (``anchorY``, default 0 = pre-lift floor frame)
    plus ``translationY``. Only centres move; scales/rotations/colours are
    untouched (at these anisotropies the covariance error is second-order,
    and the centres are what the fits score).
    """
    (a00, a01), (a10, a11) = _affine_matrix(reg)
    anchor = reg.get("anchor", [COL_X, COL_Z])
    delta = reg.get("translation", [0.0, 0.0])
    ax, az = float(anchor[0]), float(anchor[1])
    dx, dz = float(delta[0]), float(delta[1])
    sy = float(reg.get("scaleY", 1.0))
    ay = float(reg.get("anchorY", 0.0))
    dy = float(reg.get("translationY", 0.0))
    data = src.read_bytes()
    hdr_end = data.index(b"end_header\n") + len(b"end_header\n")
    header = data[:hdr_end].decode()
    props = [ln.split()[-1] for ln in header.splitlines() if ln.startswith("property")]
    n = int([ln for ln in header.splitlines() if ln.startswith("element vertex")][0].rsplit(" ", 1)[-1])
    import struct as _struct
    row = _struct.Struct("<" + "f" * len(props))
    ix, iy, iz = props.index("x"), props.index("y"), props.index("z")
    body = bytearray(data[hdr_end:hdr_end + row.size * n])
    for i in range(n):
        vals = list(row.unpack_from(body, i * row.size))
        x, z = vals[ix] - ax, vals[iz] - az
        vals[ix] = a00 * x + a01 * z + ax + dx
        vals[iz] = a10 * x + a11 * z + az + dz
        if sy != 1.0 or dy != 0.0:
            vals[iy] = (vals[iy] - ay) * sy + ay + dy
        row.pack_into(body, i * row.size, *vals)
    dst.write_bytes(header.encode() + bytes(body))


def recipe_splat(steps: Steps, src: Path, work: Path, opts: dict) -> dict[str, Path]:
    out = {"splat.spz": work / "splat.spz"}
    reg = opts.get("register") or {}
    # Runtime registration (default since v0.1.14): the web layer applies
    # the register on the node, so the asset must be UNregistered --
    # baking it into centres only (covariances untreated) smears elongated
    # gaussians at any non-trivial yaw. registerBaked: true opts back in.
    if reg and not opts.get("registerBaked"):
        reg = {}
    _sx = float(reg.get("scaleX", reg.get("scale", 1.0)))
    _sz = float(reg.get("scaleZ", reg.get("scale", 1.0)))
    _sy = float(reg.get("scaleY", 1.0))
    _has_matrix = bool(reg.get("matrix"))
    anisotropic = (_sx != _sz or _has_matrix or _sy != 1.0
                   or float(reg.get("translationY", 0.0)) != 0.0)
    if anisotropic:
        # two stages: actions -> intermediate PLY (Y-up), affine bake, -> SPZ
        staged = work / "staged.ply"
        cmd = [_bin("splat-transform"), "-w", "-q", str(src)]
        cmd += [str(x) for x in opts.get("actions", [])]
        cmd += ["--filter-nan", str(staged)]
        steps.run("splat-transform (actions) -> staged .ply", cmd)
        baked = work / "registered.ply"
        steps.run("affine registration bake (centres)", fn=lambda: _apply_affine_ply(staged, baked, reg))
        steps.run("splat-transform -> .spz", [_bin("splat-transform"), "-w", "-q", str(baked), "--filter-nan", str(out["splat.spz"])])
    else:
        cmd = [_bin("splat-transform"), "-w", "-q", str(src)]
        # e.g. ["-r", "90,0,0"] to bring a Z-up capture into glTF's Y-up
        cmd += [str(x) for x in opts.get("actions", [])]
        # horizontal registration (scale/yaw/translation about an anchor), baked
        # into the asset so the runtime transform stays a pure vertical lift.
        if reg:
            cmd += _register_steps(reg)
        cmd += ["--filter-nan", str(out["splat.spz"])]
        steps.run("splat-transform -> .spz", cmd)
    stats = steps.run("splat stats", [_bin("splat-transform"), str(out["splat.spz"]), "--stats", "null"])
    steps.log[-1]["output"] = [ln for ln in stats.stdout.splitlines() if ln.startswith("| ")][:6]
    return out


RECIPES = {"ifc": recipe_ifc, "usd": recipe_usd, "gltf": recipe_gltf, "splat": recipe_splat}
CONTENT_TYPES = {".glb": "model/gltf-binary", ".json": "application/json", ".spz": "application/octet-stream"}
STAT_KEYS = ("meshes", "primitives", "triangles", "textures", "images")


def glb_stats(path: Path) -> dict[str, int | None]:
    """Mesh/primitive/texture counts for a glTF/GLB, read from its JSON chunk.

    Deliberately dependency-free: the build job must not need a parser installed
    to report what it produced, and the numbers are what the debug panel diffs.
    Non-glTF outputs (index.json, splat.spz) carry no counts.
    """
    stats = {k: None for k in STAT_KEYS}
    data = path.read_bytes()
    if data[:4] != b"glTF":
        return stats
    try:
        jlen, jtype = struct.unpack_from("<I4s", data, 12)
        if jtype != b"JSON":
            return stats
        doc = json.loads(data[20:20 + jlen])
    except (struct.error, ValueError, KeyError):
        return stats
    meshes = doc.get("meshes") or []
    accessors = doc.get("accessors") or []

    def triangles(primitive: dict) -> int:
        if "indices" in primitive:
            count = accessors[primitive["indices"]]["count"]
        else:
            count = accessors[primitive["attributes"]["POSITION"]]["count"]
        return count // 3  # glTF primitives are triangles; non-indexed are the exception

    stats["meshes"] = len(meshes)
    stats["primitives"] = sum(len(m.get("primitives") or []) for m in meshes)
    stats["triangles"] = sum(triangles(p) for m in meshes for p in (m.get("primitives") or []))
    stats["textures"] = len(doc.get("textures") or [])
    stats["images"] = len(doc.get("images") or [])
    return stats


def compute_diff(prev: dict | None, new: dict) -> dict | None:
    """Per-output before/after for size and mesh stats, between two build manifests.

    Returns None when there is no previous manifest (first build) or nothing to
    compare. Missing counts on either side stay None rather than being read as 0,
    so a pre-stats build never looks like it lost geometry.
    """
    if not prev:
        return None
    before = prev.get("outputs") or {}
    after = new.get("outputs") or {}
    rows = []
    for name in sorted(set(before) | set(after)):
        a, b = before.get(name) or {}, after.get(name) or {}
        row: dict[str, dict] = {"output": name}
        for key in ("bytes", *STAT_KEYS):
            av, bv = a.get(key), b.get(key)
            both = isinstance(av, (int, float)) and isinstance(bv, (int, float))
            row[key] = {"before": av, "after": bv, "delta": (bv - av) if both else None}
        rows.append(row)
    return {"previous_finished": prev.get("finished"), "outputs": rows}


def build_layer(scene: dict, layer: dict, publish: bool = True, keep: Path | None = None) -> dict:
    b = layer.get("build")
    if not b:
        raise SystemExit(f"layer {layer['id']} has no build recipe")
    recipe = RECIPES[b["recipe"]]
    started = dt.datetime.now(dt.timezone.utc)
    report: dict = {"format": "twinscape.build/1", "scene": scene["id"], "layer": layer["id"],
                    "recipe": b["recipe"], "source": b["source"], "options": b.get("options", {}),
                    "started": started.isoformat(), "host": os.uname().nodename}
    if b["source"].startswith("s3://"):
        report["sourceHead"] = storage.head(b["source"])
    # Keep the previous manifest for the diff. Store only the diff, never the whole
    # previous report — nesting reports would double the manifest on every build.
    prev: dict | None = None
    if publish:
        try:
            prev = json.loads(storage.get_bytes(layer_uri(scene, layer["id"], "build.json")))
        except Exception:  # noqa: BLE001
            prev = None
    steps = Steps()
    work = Path(tempfile.mkdtemp(prefix=f"tsp-{layer['id']}-", dir=os.environ.get("TMPDIR")))
    try:
        src = work / ("source" + Path(b["source"]).suffix)
        steps.run(f"fetch {b['source']}", fn=lambda: storage.fetch(b["source"], src))
        outputs = recipe(steps, src, work, b.get("options", {}))
        report["outputs"] = {}
        for name, path in outputs.items():
            rec = {"bytes": path.stat().st_size, "sha256": _sha(path)}
            # Counts come from the artifact itself, so the debug panel can diff
            # geometry without re-reading the scene or the source.
            rec.update({k: v for k, v in glb_stats(path).items() if v is not None})
            if publish:
                uri = layer_uri(scene, layer["id"], name)
                steps.run(f"publish {name}", fn=lambda p=path, u=uri, n=name: storage.put(
                    p, u, CONTENT_TYPES.get(Path(n).suffix), {"sha256": rec["sha256"]}))
                rec["uri"] = uri
            report["outputs"][name] = rec
        report["diff"] = compute_diff(prev, report)
        report["status"] = "ok"
    except Exception as exc:  # noqa: BLE001
        report["status"] = "failed"
        report["error"] = f"{type(exc).__name__}: {exc}"
        raise
    finally:
        report["steps"] = steps.log
        report["finished"] = dt.datetime.now(dt.timezone.utc).isoformat()
        report["seconds"] = round((dt.datetime.now(dt.timezone.utc) - started).total_seconds(), 1)
        if publish:
            try:
                storage.put_bytes(json.dumps(report, indent=2).encode(), layer_uri(scene, layer["id"], "build.json"))
            except Exception as exc:  # noqa: BLE001
                print(f"!! could not publish build report: {exc}", file=sys.stderr)
        if keep:
            keep.mkdir(parents=True, exist_ok=True)
            for f in work.iterdir():
                shutil.copy2(f, keep / f.name)
        shutil.rmtree(work, ignore_errors=True)
        print(json.dumps({k: report.get(k) for k in ("layer", "status", "seconds", "outputs", "error")}, indent=2))
        if report.get("diff"):
            print("diff vs previous build:")
            print(json.dumps(report["diff"], indent=2))
    return report


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="tsp build", description=__doc__.split("\n\n")[0])
    ap.add_argument("scene", help="scene manifest: local path or s3:// uri")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--layer", action="append", help="layer id (repeatable)")
    g.add_argument("--all", action="store_true", help="every layer with a build recipe")
    ap.add_argument("--no-publish", action="store_true")
    ap.add_argument("--keep", type=Path, help="copy work files here (debugging)")
    a = ap.parse_args(argv)
    scene, _ = load_scene(a.scene)
    layers = [lay for lay in scene["layers"] if lay.get("build") and (a.all or lay["id"] in (a.layer or []))]
    if not layers:
        raise SystemExit("no matching layers with a build recipe")
    failed = 0
    for lay in layers:
        try:
            build_layer(scene, lay, publish=not a.no_publish, keep=a.keep)
        except Exception as exc:  # noqa: BLE001
            print(f"!! layer {lay['id']} failed: {exc}", file=sys.stderr)
            failed += 1
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
