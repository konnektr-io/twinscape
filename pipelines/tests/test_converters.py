"""Converter tests on synthetic inputs (no network, no credentials)."""
from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np
import pytest


def read_glb(path: Path) -> tuple[dict, bytes]:
    data = path.read_bytes()
    magic, version, _ = struct.unpack_from("<4sII", data, 0)
    assert magic == b"glTF" and version == 2
    jlen, jtype = struct.unpack_from("<I4s", data, 12)
    assert jtype == b"JSON"
    doc = json.loads(data[20:20 + jlen])
    blen, btype = struct.unpack_from("<I4s", data, 20 + jlen)
    assert btype == b"BIN\x00"
    return doc, data[28 + jlen:28 + jlen + blen]


def accessor(doc: dict, binary: bytes, i: int) -> np.ndarray:
    acc = doc["accessors"][i]
    bv = doc["bufferViews"][acc["bufferView"]]
    dt = {5126: np.float32, 5125: np.uint32, 5123: np.uint16}[acc["componentType"]]
    n = {"SCALAR": 1, "VEC2": 2, "VEC3": 3}[acc["type"]]
    arr = np.frombuffer(binary, dtype=dt, count=acc["count"] * n, offset=bv["byteOffset"])
    return arr.reshape(-1, n) if n > 1 else arr


# --------------------------------------------------------------------------- USD


@pytest.fixture()
def usd_stage(tmp_path: Path) -> Path:
    from PIL import Image
    from pxr import Gf, Sdf, Usd, UsdGeom, UsdLux, UsdShade

    Image.new("RGB", (8, 8), (200, 30, 30)).save(tmp_path / "red.png")
    st = Usd.Stage.CreateNew(str(tmp_path / "scene.usda"))
    UsdGeom.SetStageUpAxis(st, UsdGeom.Tokens.z)
    UsdGeom.SetStageMetersPerUnit(st, 0.01)  # centimetres: must come out in metres
    root = UsdGeom.Xform.Define(st, "/Room")
    root.AddTranslateOp().Set(Gf.Vec3d(100, 200, 300))  # cm
    quad = UsdGeom.Mesh.Define(st, "/Room/Floor")
    quad.CreatePointsAttr([(0, 0, 0), (100, 0, 0), (100, 100, 0), (0, 100, 0)])
    quad.CreateFaceVertexCountsAttr([4])
    quad.CreateFaceVertexIndicesAttr([0, 1, 2, 3])
    pv = UsdGeom.PrimvarsAPI(quad).CreatePrimvar("st", Sdf.ValueTypeNames.TexCoord2fArray, UsdGeom.Tokens.faceVarying)
    pv.Set([(0, 0), (1, 0), (1, 1), (0, 1)])
    hidden = UsdGeom.Mesh.Define(st, "/Room/Hidden")
    hidden.CreatePointsAttr([(0, 0, 0), (1, 0, 0), (0, 1, 0)])
    hidden.CreateFaceVertexCountsAttr([3])
    hidden.CreateFaceVertexIndicesAttr([0, 1, 2])
    hidden.MakeInvisible()
    mat = UsdShade.Material.Define(st, "/Room/Mat")
    sh = UsdShade.Shader.Define(st, "/Room/Mat/PBR")
    sh.CreateIdAttr("UsdPreviewSurface")
    sh.CreateInput("roughness", Sdf.ValueTypeNames.Float).Set(0.3)
    tex = UsdShade.Shader.Define(st, "/Room/Mat/Tex")
    tex.CreateIdAttr("UsdUVTexture")
    tex.CreateInput("file", Sdf.ValueTypeNames.Asset).Set("red.png")
    sh.CreateInput("diffuseColor", Sdf.ValueTypeNames.Color3f).ConnectToSource(tex.ConnectableAPI(), "rgb")
    mat.CreateSurfaceOutput().ConnectToSource(sh.ConnectableAPI(), "surface")
    UsdShade.MaterialBindingAPI.Apply(quad.GetPrim()).Bind(mat)
    UsdLux.SphereLight.Define(st, "/Room/Lamp")
    st.GetRootLayer().Save()
    return tmp_path / "scene.usda"


def test_usd2glb_units_axes_textures_visibility(usd_stage: Path, tmp_path: Path):
    from twinscape_pipelines import usd2glb

    out = tmp_path / "out.glb"
    rep = usd2glb.convert(str(usd_stage), out, None, 1024, True)
    assert rep.meshes == 1, "the invisible mesh must be skipped"
    assert rep.skipped_invisible == 1
    assert rep.textures == 1 and rep.lights == 1
    doc, binary = read_glb(out)
    node = next(n for n in doc["nodes"] if n["name"] == "/Room/Floor")
    assert node["extras"]["usdPath"] == "/Room/Floor"
    m = np.array(node["matrix"]).reshape(4, 4)  # glTF column-major == row-vector rows
    pos = accessor(doc, binary, doc["meshes"][node["mesh"]]["primitives"][0]["attributes"]["POSITION"])
    world = np.c_[pos, np.ones(len(pos))] @ m
    # cm -> m and Z-up -> Y-up: USD (x, y, z) == glTF (x, z, -y); translate (1, 2, 3) m
    assert np.allclose(world[:, :3].min(0), [1.0, 3.0, -3.0], atol=1e-5)
    assert np.allclose(world[:, :3].max(0), [2.0, 3.0, -2.0], atol=1e-5)
    mat = doc["materials"][doc["meshes"][node["mesh"]]["primitives"][0]["material"]]
    assert "baseColorTexture" in mat["pbrMetallicRoughness"]
    assert abs(mat["pbrMetallicRoughness"]["roughnessFactor"] - 0.3) < 1e-6
    assert doc["extensionsUsed"] == ["KHR_lights_punctual"]


# --------------------------------------------------------------------------- IFC


@pytest.fixture()
def tiny_ifc(tmp_path: Path) -> Path:
    import ifcopenshell.api as api
    f = api.run("project.create_file", version="IFC4")
    proj = api.run("root.create_entity", f, ifc_class="IfcProject", name="P")
    api.run("unit.assign_unit", f)
    ctx = api.run("context.add_context", f, context_type="Model")
    body = api.run("context.add_context", f, context_type="Model", context_identifier="Body",
                   target_view="MODEL_VIEW", parent=ctx)
    site = api.run("root.create_entity", f, ifc_class="IfcSite", name="S")
    bld = api.run("root.create_entity", f, ifc_class="IfcBuilding", name="B")
    storey = api.run("root.create_entity", f, ifc_class="IfcBuildingStorey", name="Ground")
    api.run("aggregate.assign_object", f, relating_object=proj, products=[site])
    api.run("aggregate.assign_object", f, relating_object=site, products=[bld])
    api.run("aggregate.assign_object", f, relating_object=bld, products=[storey])
    space = api.run("root.create_entity", f, ifc_class="IfcSpace", name="1")
    space.LongName = "Kitchen"
    api.run("aggregate.assign_object", f, relating_object=storey, products=[space])
    wall = api.run("root.create_entity", f, ifc_class="IfcWall", name="W1")
    rep = api.run("geometry.add_wall_representation", f, context=body, length=4, height=2.5, thickness=0.2)
    api.run("geometry.assign_representation", f, product=wall, representation=rep)
    api.run("spatial.assign_container", f, relating_structure=storey, products=[wall])
    lamp = api.run("root.create_entity", f, ifc_class="IfcLightFixture", name="L1")
    api.run("spatial.assign_container", f, relating_structure=space, products=[lamp])
    pset = api.run("pset.add_pset", f, product=lamp, name="Pset_ElectricalCircuit")
    api.run("pset.edit_pset", f, pset=pset, properties={"Circuit": "0.E1"})
    p = tmp_path / "tiny.ifc"
    f.write(str(p))
    return p


def test_ifc2glb_names_nodes_by_globalid(tiny_ifc: Path, tmp_path: Path):
    import ifcopenshell
    from twinscape_pipelines import ifc2glb

    out = tmp_path / "m.glb"
    rep = ifc2glb.convert(str(tiny_ifc), str(out))
    assert rep["elements"] == 1
    doc, _ = read_glb(out)
    wall = ifcopenshell.open(str(tiny_ifc)).by_type("IfcWall")[0]
    assert any(n.get("name") == wall.GlobalId for n in doc["nodes"])


def test_ifc_index_rooms_fixtures_psets(tiny_ifc: Path):
    from twinscape_pipelines import ifc_index

    idx = ifc_index.build(str(tiny_ifc))
    assert [s["name"] for s in idx["storeys"]] == ["Ground"]
    assert idx["spaces"][0]["name"] == "Kitchen" and idx["spaces"][0]["storey"] == "Ground"
    lf = idx["lightFixtures"][0]
    assert lf["space"] == "Kitchen" and lf["storey"] == "Ground" and lf["circuit"] == "0.E1"
    wall = next(v for v in idx["elements"].values() if v["type"] == "IfcWall")
    assert wall["storey"] == "Ground" and wall["space"] is None
