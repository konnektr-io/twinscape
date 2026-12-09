"""USD (usda/usdc/usdz, any layer stack) -> binary glTF.

Why this exists: the browser cannot compose USD properly (three.js' USDLoader
ignores subLayers, references, visibility and mis-decodes double vectors in
crate files), and the off-the-shelf ``usd2gltf`` drops every texture. So the
platform composes USD *here*, with real OpenUSD, and ships glTF to the browser.

What is carried over:

* every visible, active Mesh (instance proxies included) with its composed
  world transform baked into its node, converted to glTF's Y-up metres;
* normals and the ``st`` primvar (vertex / faceVarying / uniform / constant,
  indexed or not), triangulated with fan triangulation, ``leftHanded`` meshes
  re-wound;
* GeomSubset material bindings (one glTF primitive per bound subset);
* UsdPreviewSurface -> pbrMetallicRoughness, including UsdUVTexture inputs for
  diffuseColor, roughness, metallic (packed into one metallicRoughness map),
  normal, occlusion, emissiveColor and opacity;
* UsdLux Sphere/Disk/Rect/Distant lights -> KHR_lights_punctual, named by prim
  path so live data (Home Assistant) can drive them;
* the prim path and any ``*:GlobalId`` attribute as node ``extras`` — the join
  key back to the IFC.
"""
from __future__ import annotations

import argparse
import io
import json
import math
import os
import struct
import sys
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from pxr import Gf, Sdf, Usd, UsdGeom, UsdLux, UsdShade

try:  # Pillow is only needed for packing roughness+metallic maps
    from PIL import Image
except Exception:  # pragma: no cover
    Image = None

# --------------------------------------------------------------------------- glTF writer


class GltfBuilder:
    def __init__(self) -> None:
        self.doc: dict = {
            "asset": {"version": "2.0", "generator": "twinscape usd2glb"},
            "scene": 0,
            "scenes": [{"nodes": []}],
            "nodes": [],
            "meshes": [],
            "materials": [],
            "accessors": [],
            "bufferViews": [],
            "buffers": [],
        }
        self.bin = bytearray()
        self.extensions: set[str] = set()

    def _align(self) -> None:
        while len(self.bin) % 4:
            self.bin.append(0)

    def buffer_view(self, data: bytes, target: int | None = None) -> int:
        self._align()
        view = {"buffer": 0, "byteOffset": len(self.bin), "byteLength": len(data)}
        if target:
            view["target"] = target
        self.bin.extend(data)
        self.doc["bufferViews"].append(view)
        return len(self.doc["bufferViews"]) - 1

    def accessor(self, arr: np.ndarray, kind: str, target: int, minmax: bool = False) -> int:
        comp = {np.dtype("float32"): 5126, np.dtype("uint32"): 5125, np.dtype("uint16"): 5123}[arr.dtype]
        bv = self.buffer_view(arr.tobytes(), target)
        acc = {"bufferView": bv, "componentType": comp, "count": int(arr.shape[0]), "type": kind}
        if minmax:
            acc["min"] = [float(v) for v in arr.min(axis=0)]
            acc["max"] = [float(v) for v in arr.max(axis=0)]
        self.doc["accessors"].append(acc)
        return len(self.doc["accessors"]) - 1

    def image(self, data: bytes, mime: str, name: str) -> int:
        bv = self.buffer_view(data)
        self.doc.setdefault("images", []).append({"bufferView": bv, "mimeType": mime, "name": name})
        return len(self.doc["images"]) - 1

    def texture(self, image: int, wrap_s: int = 10497, wrap_t: int = 10497) -> int:
        samplers = self.doc.setdefault("samplers", [])
        key = {"magFilter": 9729, "minFilter": 9987, "wrapS": wrap_s, "wrapT": wrap_t}
        if key in samplers:
            s = samplers.index(key)
        else:
            samplers.append(key)
            s = len(samplers) - 1
        self.doc.setdefault("textures", []).append({"source": image, "sampler": s})
        return len(self.doc["textures"]) - 1

    def write(self, path: Path) -> None:
        doc = {k: v for k, v in self.doc.items() if v != [] or k in ("scenes", "nodes")}
        if self.extensions:
            doc["extensionsUsed"] = sorted(self.extensions)
        self._align()
        doc["buffers"] = [{"byteLength": len(self.bin)}]
        js = json.dumps(doc, separators=(",", ":")).encode()
        js += b" " * ((4 - len(js) % 4) % 4)
        total = 12 + 8 + len(js) + 8 + len(self.bin)
        with open(path, "wb") as fh:
            fh.write(struct.pack("<4sII", b"glTF", 2, total))
            fh.write(struct.pack("<I4s", len(js), b"JSON"))
            fh.write(js)
            fh.write(struct.pack("<I4s", len(self.bin), b"BIN\x00"))
            fh.write(self.bin)


# --------------------------------------------------------------------------- materials

WRAP = {"repeat": 10497, "mirror": 33648, "clamp": 33071, "black": 33071, "useMetadata": 10497}


@dataclass
class TexRef:
    file: str
    channel: str  # "rgb", "r", "g", "b", "a"
    wrap_s: int = 10497
    wrap_t: int = 10497
    scale: tuple = (1, 1, 1, 1)
    bias: tuple = (0, 0, 0, 0)


@dataclass
class Report:
    meshes: int = 0
    triangles: int = 0
    materials: int = 0
    textures: int = 0
    lights: int = 0
    skipped_invisible: int = 0
    warnings: list = field(default_factory=list)


def _input_value_or_texture(shader: UsdShade.Shader, name: str):
    inp = shader.GetInput(name)
    if not inp:
        return None, None
    if inp.HasConnectedSource():
        src, out_name, _ = inp.GetConnectedSource()
        s = UsdShade.Shader(src.GetPrim())
        sid = s.GetIdAttr().Get() if s else None
        if sid == "UsdUVTexture":
            f = s.GetInput("file")
            asset = f.Get() if f else None
            path = asset.resolvedPath or asset.path if asset else None
            if not path:
                return None, None
            ws = s.GetInput("wrapS")
            wt = s.GetInput("wrapT")
            sc = s.GetInput("scale")
            bi = s.GetInput("bias")
            return None, TexRef(
                file=path,
                channel=str(out_name),
                wrap_s=WRAP.get(ws.Get() if ws and ws.Get() else "repeat", 10497),
                wrap_t=WRAP.get(wt.Get() if wt and wt.Get() else "repeat", 10497),
                scale=tuple(sc.Get()) if sc and sc.Get() is not None else (1, 1, 1, 1),
                bias=tuple(bi.Get()) if bi and bi.Get() is not None else (0, 0, 0, 0),
            )
        # primvar reader etc: fall back to the reader's fallback value
        fb = s.GetInput("fallback") if s else None
        return (fb.Get() if fb else None), None
    return inp.Get(), None


class MaterialConverter:
    def __init__(self, gb: GltfBuilder, report: Report, max_tex: int) -> None:
        self.gb = gb
        self.report = report
        self.max_tex = max_tex
        self.cache: dict[str, int] = {}
        self.img_cache: dict[tuple, int] = {}
        self.default: int | None = None

    def _load_bytes(self, path: str) -> bytes | None:
        # usdz-internal paths resolve as "pkg.usdz[inner.png]"
        try:
            if "[" in path and path.endswith("]"):
                from pxr import Ar
                r = Ar.GetResolver()
                asset = r.OpenAsset(Ar.ResolvedPath(path))
                return bytes(asset.GetBuffer()) if asset else None
            return Path(path).read_bytes()
        except Exception as exc:  # noqa: BLE001
            self.report.warnings.append(f"texture unreadable {path}: {exc}")
            return None

    def _encode(self, img: "Image.Image", name: str) -> int:
        if self.max_tex and max(img.size) > self.max_tex:
            f = self.max_tex / max(img.size)
            img = img.resize((max(1, int(img.size[0] * f)), max(1, int(img.size[1] * f))), Image.LANCZOS)
        buf = io.BytesIO()
        if img.mode in ("RGBA", "LA"):
            img.save(buf, "PNG", optimize=True)
            mime = "image/png"
        else:
            img.convert("RGB").save(buf, "JPEG", quality=90)
            mime = "image/jpeg"
        self.report.textures += 1
        return self.gb.image(buf.getvalue(), mime, name)

    def _image(self, ref: TexRef, mode: str) -> int | None:
        """mode: 'color' (rgb/rgba as-is), 'gray' (single channel replicated)."""
        key = (ref.file, ref.channel, mode)
        if key in self.img_cache:
            return self.img_cache[key]
        data = self._load_bytes(ref.file)
        if data is None or Image is None:
            return None
        try:
            img = Image.open(io.BytesIO(data))
            img.load()
        except Exception as exc:  # noqa: BLE001
            self.report.warnings.append(f"texture undecodable {ref.file}: {exc}")
            return None
        name = Path(ref.file.split("[")[-1].rstrip("]")).name
        if mode == "gray" and ref.channel in ("r", "g", "b", "a"):
            img = img.convert("RGBA").getchannel("RGBA".index(ref.channel.upper()))
        if mode == "color" and img.mode not in ("RGB", "RGBA"):
            img = img.convert("RGB")
        idx = self._encode(img, name)
        self.img_cache[key] = idx
        return idx

    def _packed_mr(self, rough: TexRef | None, metal: TexRef | None, r_val: float, m_val: float) -> int | None:
        key = ("mr", rough.file if rough else None, rough.channel if rough else None,
               metal.file if metal else None, metal.channel if metal else None, r_val, m_val)
        if key in self.img_cache:
            return self.img_cache[key]
        if Image is None:
            return None

        def chan(ref: TexRef | None):
            if not ref:
                return None
            data = self._load_bytes(ref.file)
            if data is None:
                return None
            im = Image.open(io.BytesIO(data)).convert("RGBA")
            c = ref.channel if ref.channel in ("r", "g", "b", "a") else "r"
            return im.getchannel("RGBA".index(c.upper()))

        rc, mc = chan(rough), chan(metal)
        size = (rc or mc).size if (rc or mc) else None
        if size is None:
            return None
        if rc and mc and rc.size != mc.size:
            mc = mc.resize(rc.size)
        r = rc or Image.new("L", size, int(r_val * 255))
        m = mc or Image.new("L", size, int(m_val * 255))
        idx = self._encode(Image.merge("RGB", (Image.new("L", size, 255), r, m)), "metallicRoughness")
        self.img_cache[key] = idx
        return idx

    def _tex(self, idx: int | None, ref: TexRef) -> dict | None:
        if idx is None:
            return None
        return {"index": self.gb.texture(idx, ref.wrap_s, ref.wrap_t)}

    def get(self, material: UsdShade.Material | None, display_color=None) -> int:
        if material is None or not material.GetPrim().IsValid():
            return self._fallback(display_color)
        key = str(material.GetPath())
        if key in self.cache:
            return self.cache[key]
        shader = None
        out = material.GetSurfaceOutput()
        if out and out.HasConnectedSource():
            src = out.GetConnectedSource()[0]
            shader = UsdShade.Shader(src.GetPrim())
        if shader is None:
            # MDL-only materials: look for a UsdPreviewSurface under the material
            for p in Usd.PrimRange(material.GetPrim()):
                s = UsdShade.Shader(p)
                if s and s.GetIdAttr().Get() == "UsdPreviewSurface":
                    shader = s
                    break
        mat: dict = {"name": material.GetPrim().GetName(), "pbrMetallicRoughness": {}, "extras": {"usdPath": key}}
        pbr = mat["pbrMetallicRoughness"]
        if shader is None or shader.GetIdAttr().Get() != "UsdPreviewSurface":
            self.report.warnings.append(f"material {key}: no UsdPreviewSurface, using defaults")
            pbr.update({"baseColorFactor": [0.8, 0.8, 0.8, 1], "metallicFactor": 0, "roughnessFactor": 0.6})
        else:
            dc, dct = _input_value_or_texture(shader, "diffuseColor")
            op, opt = _input_value_or_texture(shader, "opacity")
            mt, mtt = _input_value_or_texture(shader, "metallic")
            rg, rgt = _input_value_or_texture(shader, "roughness")
            nm, nmt = _input_value_or_texture(shader, "normal")
            oc, oct_ = _input_value_or_texture(shader, "occlusion")
            em, emt = _input_value_or_texture(shader, "emissiveColor")
            base = list(dc) if dc is not None else [0.18, 0.18, 0.18]
            if dct:
                base = [1.0, 1.0, 1.0]
                sc = dct.scale
                if sc and tuple(sc[:3]) != (1, 1, 1):
                    base = [float(s) for s in sc[:3]]
                t = self._tex(self._image(dct, "color"), dct)
                if t:
                    pbr["baseColorTexture"] = t
            alpha = float(op) if op is not None else 1.0
            pbr["baseColorFactor"] = [float(base[0]), float(base[1]), float(base[2]), alpha]
            if alpha < 0.999 or opt:
                mat["alphaMode"] = "BLEND"
                mat["doubleSided"] = True
            m_val = float(mt) if mt is not None else 0.0
            r_val = float(rg) if rg is not None else 0.5
            pbr["metallicFactor"] = 1.0 if mtt else m_val
            pbr["roughnessFactor"] = 1.0 if rgt else r_val
            if rgt or mtt:
                t = self._tex(self._packed_mr(rgt, mtt, r_val, m_val), rgt or mtt)
                if t:
                    pbr["metallicRoughnessTexture"] = t
            if nmt:
                t = self._tex(self._image(nmt, "color"), nmt)
                if t:
                    mat["normalTexture"] = t
            if oct_:
                t = self._tex(self._image(oct_, "gray"), oct_)
                if t:
                    mat["occlusionTexture"] = t
            if em is not None and any(float(v) > 0 for v in em):
                mat["emissiveFactor"] = [min(1.0, float(v)) for v in em]
            if emt:
                t = self._tex(self._image(emt, "color"), emt)
                if t:
                    mat["emissiveTexture"] = t
                    mat["emissiveFactor"] = [1, 1, 1]
        self.gb.doc["materials"].append(mat)
        self.report.materials += 1
        idx = len(self.gb.doc["materials"]) - 1
        self.cache[key] = idx
        return idx

    def _fallback(self, display_color) -> int:
        col = [0.7, 0.7, 0.7]
        if display_color is not None and len(display_color):
            col = [float(c) for c in display_color[0]]
        key = "displayColor:" + ",".join(f"{c:.3f}" for c in col)
        if key not in self.cache:
            self.gb.doc["materials"].append({
                "name": key,
                "pbrMetallicRoughness": {"baseColorFactor": col + [1.0], "metallicFactor": 0, "roughnessFactor": 0.7},
            })
            self.cache[key] = len(self.gb.doc["materials"]) - 1
        return self.cache[key]


# --------------------------------------------------------------------------- geometry


def _expand(values: np.ndarray, indices, interp: str, counts: np.ndarray, fvi: np.ndarray, n_face_corners: int):
    """Return the primvar expanded to one value per face-corner."""
    if values is None or len(values) == 0:
        return None
    vals = np.asarray(values, dtype=np.float32)
    if indices is not None and len(indices):
        vals = vals[np.asarray(indices)]
    if interp in ("vertex", "varying"):
        if vals.shape[0] <= fvi.max():
            return None
        return vals[fvi]
    if interp == "faceVarying":
        return vals if vals.shape[0] == n_face_corners else None
    if interp == "uniform":
        return np.repeat(vals, counts, axis=0) if vals.shape[0] == len(counts) else None
    if interp == "constant":
        return np.repeat(vals[:1], n_face_corners, axis=0)
    return None


def _primvar(mesh: UsdGeom.Mesh, names):
    api = UsdGeom.PrimvarsAPI(mesh.GetPrim())
    for n in names:
        pv = api.GetPrimvar(n)
        if pv and pv.HasValue():
            return pv.Get(), (pv.GetIndices() if pv.IsIndexed() else None), pv.GetInterpolation()
    return None, None, None


def _fan(counts: np.ndarray) -> np.ndarray:
    """Face-corner indices of a fan triangulation, as (T, 3)."""
    starts = np.concatenate([[0], np.cumsum(counts)[:-1]])
    # vectorised: for each polygon with n corners emit n-2 triangles
    n_tris = np.maximum(counts - 2, 0)
    face_of_tri = np.repeat(np.arange(len(counts)), n_tris)
    local = np.arange(n_tris.sum()) - np.repeat(np.cumsum(n_tris) - n_tris, n_tris)
    s = starts[face_of_tri]
    tris = np.stack([s, s + local + 1, s + local + 2], axis=1)
    return tris, face_of_tri


def _weld(pos, nrm, uv):
    parts = [pos] + ([nrm] if nrm is not None else []) + ([uv] if uv is not None else [])
    key = np.round(np.concatenate(parts, axis=1), 6)
    _, first, inverse = np.unique(key, axis=0, return_index=True, return_inverse=True)
    return first, inverse.reshape(-1)


Y_UP = np.array([[1, 0, 0, 0], [0, 0, -1, 0], [0, 1, 0, 0], [0, 0, 0, 1]], dtype=np.float64)  # row-vector Z-up -> Y-up


def convert(src: str, out: Path, roots: list[str] | None, max_tex: int, include_lights: bool) -> Report:
    report = Report()
    if roots:
        mask = Usd.StagePopulationMask([Sdf.Path(r) for r in roots])
        stage = Usd.Stage.OpenMasked(src, mask)
    else:
        stage = Usd.Stage.Open(src)
    if not stage:
        raise SystemExit(f"cannot open {src}")
    mpu = UsdGeom.GetStageMetersPerUnit(stage)
    up = UsdGeom.GetStageUpAxis(stage)
    scale = np.diag([mpu, mpu, mpu, 1.0])
    conv = scale @ (Y_UP if up == "Z" else np.eye(4))  # applied after world (row vectors)

    gb = GltfBuilder()
    mats = MaterialConverter(gb, report, max_tex)
    xcache = UsdGeom.XformCache(Usd.TimeCode.Default())
    bind_purpose = UsdShade.Tokens.allPurpose

    prims = iter(Usd.PrimRange(stage.GetPseudoRoot(), Usd.TraverseInstanceProxies()))
    for prim in prims:
        if not prim.IsActive():
            prims.PruneChildren()
            continue
        img = UsdGeom.Imageable(prim)
        if img and img.ComputeVisibility() == UsdGeom.Tokens.invisible:
            report.skipped_invisible += 1
            prims.PruneChildren()
            continue
        if img and img.ComputePurpose() in (UsdGeom.Tokens.guide, UsdGeom.Tokens.proxy):
            continue
        world = np.array(xcache.GetLocalToWorldTransform(prim), dtype=np.float64) @ conv
        if include_lights and prim.HasAPI(UsdLux.LightAPI):
            _light(gb, prim, world, report)
        if not prim.IsA(UsdGeom.Mesh):
            continue
        mesh = UsdGeom.Mesh(prim)
        pts = mesh.GetPointsAttr().Get()
        counts = mesh.GetFaceVertexCountsAttr().Get()
        fvi = mesh.GetFaceVertexIndicesAttr().Get()
        if not pts or not counts or not fvi:
            continue
        pts = np.asarray(pts, dtype=np.float64)
        counts = np.asarray(counts, dtype=np.int64)
        fvi = np.asarray(fvi, dtype=np.int64)
        if fvi.max() >= len(pts) or counts.sum() != len(fvi):
            report.warnings.append(f"{prim.GetPath()}: inconsistent topology, skipped")
            continue
        ncorner = len(fvi)
        tris, face_of_tri = _fan(counts)
        if len(tris) == 0:
            continue
        if mesh.GetOrientationAttr().Get() == UsdGeom.Tokens.leftHanded:
            tris = tris[:, [0, 2, 1]]
        # attributes per face corner
        pos_c = pts[fvi]
        nrm_c = None
        nv = mesh.GetNormalsAttr().Get()
        if nv is not None and len(nv):
            nrm_c = _expand(nv, None, mesh.GetNormalsInterpolation(), counts, fvi, ncorner)
        else:
            v, idx, interp = _primvar(mesh, ["normals"])
            if v is not None:
                nrm_c = _expand(v, idx, interp, counts, fvi, ncorner)
        uv_c = None
        v, idx, interp = _primvar(mesh, ["st", "st0", "UVMap", "uv", "map1"])
        if v is not None:
            uv_c = _expand(v, idx, interp, counts, fvi, ncorner)
            if uv_c is not None:
                uv_c = uv_c[:, :2].astype(np.float64).copy()
                uv_c[:, 1] = 1.0 - uv_c[:, 1]
        dcol, _, _ = _primvar(mesh, ["displayColor"])

        # material binding per face (GeomSubsets)
        face_mat = np.full(len(counts), -1, dtype=np.int64)
        base_mat = UsdShade.MaterialBindingAPI(prim).ComputeBoundMaterial(bind_purpose)[0]
        mat_ids = [mats.get(base_mat if base_mat else None, dcol)]
        face_mat[:] = 0
        for sub in UsdShade.MaterialBindingAPI(prim).GetMaterialBindSubsets():
            sm = UsdShade.MaterialBindingAPI(sub.GetPrim()).ComputeBoundMaterial(bind_purpose)[0]
            ids = np.asarray(sub.GetIndicesAttr().Get() or [], dtype=np.int64)
            if sm and len(ids):
                mat_ids.append(mats.get(sm, dcol))
                face_mat[ids[ids < len(counts)]] = len(mat_ids) - 1

        # world transform -> node matrix (column-major for glTF == row-vector numpy flattened)
        primitives = []
        tri_mat = face_mat[face_of_tri]
        for local_mat in np.unique(tri_mat):
            sel = tris[tri_mat == local_mat]
            corners = sel.reshape(-1)
            p = pos_c[corners]
            n = nrm_c[corners] if nrm_c is not None else None
            u = uv_c[corners] if uv_c is not None else None
            first, inv = _weld(p, n, u)
            attrs = {"POSITION": gb.accessor(p[first].astype(np.float32), "VEC3", 34962, minmax=True)}
            if n is not None:
                nn = n[first].astype(np.float32)
                ln = np.linalg.norm(nn, axis=1, keepdims=True)
                ln[ln == 0] = 1
                attrs["NORMAL"] = gb.accessor((nn / ln).astype(np.float32), "VEC3", 34962)
            if u is not None:
                attrs["TEXCOORD_0"] = gb.accessor(u[first].astype(np.float32), "VEC2", 34962)
            ind = inv.astype(np.uint32 if len(first) > 65535 else np.uint16)
            primitives.append({"attributes": attrs, "indices": gb.accessor(ind, "SCALAR", 34963),
                               "material": mat_ids[int(local_mat)]})
            report.triangles += len(sel)
        gb.doc["meshes"].append({"name": prim.GetName(), "primitives": primitives})
        node = {"name": str(prim.GetPath()), "mesh": len(gb.doc["meshes"]) - 1,
                "matrix": [float(x) for x in world.reshape(-1)], "extras": {"usdPath": str(prim.GetPath())}}
        gid = _global_id(prim)
        if gid:
            node["extras"]["globalId"] = gid
        gb.doc["nodes"].append(node)
        gb.doc["scenes"][0]["nodes"].append(len(gb.doc["nodes"]) - 1)
        report.meshes += 1

    gb.write(out)
    return report


def _global_id(prim) -> str | None:
    p = prim
    while p and p.IsValid() and not p.IsPseudoRoot():
        for a in p.GetAttributes():
            n = a.GetName()
            if n.endswith(":GlobalId"):
                v = a.Get()
                if v:
                    return str(v)
        p = p.GetParent()
    return None


def _light(gb: GltfBuilder, prim, world: np.ndarray, report: Report) -> None:
    lux = UsdLux.LightAPI(prim)
    color = list(lux.GetColorAttr().Get() or (1, 1, 1))
    inten = float(lux.GetIntensityAttr().Get() or 1.0) * 2 ** float(lux.GetExposureAttr().Get() or 0.0)
    t = prim.GetTypeName()
    if t == "DistantLight":
        light = {"type": "directional", "intensity": inten / 1000.0}
    elif t in ("RectLight", "DiskLight"):
        light = {"type": "spot", "intensity": inten * 0.01, "spot": {"innerConeAngle": 0.6, "outerConeAngle": 1.2}}
    elif t in ("SphereLight", "CylinderLight"):
        light = {"type": "point", "intensity": inten * 0.01}
    else:
        return  # DomeLight etc: environment, not punctual
    light["color"] = [float(c) for c in color]
    light["name"] = str(prim.GetPath())
    gb.extensions.add("KHR_lights_punctual")
    ext = gb.doc.setdefault("extensions", {}).setdefault("KHR_lights_punctual", {"lights": []})
    ext["lights"].append(light)
    m = world.copy()
    for i in range(3):  # strip scale; lights must be rigid
        nrm = np.linalg.norm(m[i, :3])
        if nrm:
            m[i, :3] /= nrm
    gb.doc["nodes"].append({"name": str(prim.GetPath()), "matrix": [float(x) for x in m.reshape(-1)],
                            "extensions": {"KHR_lights_punctual": {"light": len(ext["lights"]) - 1}},
                            "extras": {"usdPath": str(prim.GetPath()), "usdLightType": t}})
    gb.doc["scenes"][0]["nodes"].append(len(gb.doc["nodes"]) - 1)
    report.lights += 1


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--root", action="append", help="limit to these prim paths (population mask); repeatable")
    ap.add_argument("--max-texture", type=int, default=2048)
    ap.add_argument("--no-lights", action="store_true")
    ap.add_argument("--report", help="write a JSON report here")
    a = ap.parse_args(argv)
    rep = convert(a.input, Path(a.output), a.root, a.max_texture, not a.no_lights)
    d = rep.__dict__ | {"output": a.output, "bytes": os.path.getsize(a.output)}
    print(json.dumps(d, indent=2))
    if a.report:
        Path(a.report).write_text(json.dumps(d, indent=2))
    return 0 if rep.meshes else 2


if __name__ == "__main__":
    sys.exit(main())
