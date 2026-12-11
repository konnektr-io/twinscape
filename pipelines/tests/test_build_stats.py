"""Build-manifest stats and the previous-build diff.

Synthetic GLBs only: no network, no cluster, no converters. The point is that the
numbers the debug panel diffs come from the artifact itself and that a missing
count never reads as zero.
"""
from __future__ import annotations

import json
import struct
from pathlib import Path

from twinscape_pipelines.build import compute_diff, glb_stats


def write_glb(path: Path, doc: dict) -> Path:
    js = json.dumps(doc).encode()
    js += b" " * ((4 - len(js) % 4) % 4)
    bin_chunk = struct.pack("<I4s", 0, b"BIN\x00")
    total = 12 + 8 + len(js) + 8 + len(bin_chunk)
    path.write_bytes(
        b"glTF" + struct.pack("<II", 2, total)
        + struct.pack("<I4s", len(js), b"JSON") + js
        + bin_chunk
    )
    return path


def sample_doc() -> dict:
    return {
        "accessors": [
            {"bufferView": 0, "componentType": 5125, "count": 6, "type": "SCALAR"},  # 2 triangles
            {"bufferView": 1, "componentType": 5126, "count": 4, "type": "VEC3"},
        ],
        "meshes": [{"primitives": [
            {"attributes": {"POSITION": 1}, "indices": 0},
            {"attributes": {"POSITION": 1}, "indices": 0},
        ]}],
        "textures": [{"source": 0}],
        "images": [{"mimeType": "image/png"}],
    }


def test_glb_stats_counts_meshes_primitives_triangles_textures(tmp_path: Path):
    path = write_glb(tmp_path / "model.glb", sample_doc())
    stats = glb_stats(path)
    assert stats["meshes"] == 1
    assert stats["primitives"] == 2
    assert stats["triangles"] == 4  # 6 indices per primitive / 3
    assert stats["textures"] == 1
    assert stats["images"] == 1


def test_glb_stats_non_gltf_has_no_counts(tmp_path: Path):
    path = tmp_path / "splat.spz"
    path.write_bytes(b"SPZ" + b"\x00" * 32)
    assert all(v is None for v in glb_stats(path).values())


def test_glb_stats_truncated_file_does_not_raise(tmp_path: Path):
    path = tmp_path / "broken.glb"
    path.write_bytes(b"glTF" + b"\x00\x01\x02")
    assert all(v is None for v in glb_stats(path).values())


def test_compute_diff_reports_size_and_geometry_deltas():
    prev = {"finished": "2026-12-09T10:00:00+00:00", "outputs": {
        "model.glb": {"bytes": 1000, "sha256": "a", "meshes": 1, "triangles": 100, "textures": 2},
        "index.json": {"bytes": 50, "sha256": "b"},
    }}
    new = {"finished": "2026-12-09T11:00:00+00:00", "outputs": {
        "model.glb": {"bytes": 1200, "sha256": "c", "meshes": 1, "triangles": 140, "textures": 2},
        "index.json": {"bytes": 50, "sha256": "b"},
        "extra.glb": {"bytes": 10, "sha256": "d", "meshes": 0, "triangles": 0, "textures": 0},
    }}
    diff = compute_diff(prev, new)
    assert diff is not None
    assert diff["previous_finished"] == "2026-12-09T10:00:00+00:00"
    rows = {r["output"]: r for r in diff["outputs"]}
    assert rows["model.glb"]["bytes"]["delta"] == 200
    assert rows["model.glb"]["triangles"]["delta"] == 40
    assert rows["model.glb"]["textures"]["delta"] == 0
    # a manifest without stats must not look like it lost geometry
    assert rows["index.json"]["triangles"]["delta"] is None
    # an output that appears only in the new build has no before-side
    assert rows["extra.glb"]["bytes"]["before"] is None
    assert [r["output"] for r in diff["outputs"]] == ["extra.glb", "index.json", "model.glb"]


def test_compute_diff_first_build_is_none():
    assert compute_diff(None, {"outputs": {"model.glb": {"bytes": 1}}}) is None


class FakeStorage:
    """In-memory S3 stand-in: enough for build_layer to publish and read back."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}

    def get_bytes(self, uri: str) -> bytes:
        if uri not in self.objects:
            raise FileNotFoundError(uri)
        return self.objects[uri]

    def head(self, uri: str) -> dict:
        data = self.objects.get(uri, b"")
        return {"etag": f"etag-{len(data)}", "size": len(data), "lastModified": "2026-01-01T00:00:00+00:00"}

    def put(self, path, uri: str, content_type: str | None = None, metadata: dict | None = None) -> None:
        self.objects[uri] = Path(path).read_bytes()

    def put_bytes(self, data: bytes, uri: str, content_type: str = "application/json") -> None:
        self.objects[uri] = data


def test_build_records_stats_then_diff(tmp_path, monkeypatch):
    """A real build_layer run: manifest 1 has stats and no diff; manifest 2 diffs it."""
    from twinscape_pipelines import build as build_mod
    from twinscape_pipelines import storage

    src = tmp_path / "source.glb"
    write_glb(src, sample_doc())  # 4 triangles

    def copy_recipe(steps, src_path, work, opts):
        steps.run("copy", fn=lambda: (work / "model.glb").write_bytes(src_path.read_bytes()))
        return {"model.glb": work / "model.glb"}

    monkeypatch.setitem(build_mod.RECIPES, "gltf", copy_recipe)
    fake = FakeStorage()
    monkeypatch.setattr(storage, "get_bytes", fake.get_bytes)
    monkeypatch.setattr(storage, "head", fake.head)
    monkeypatch.setattr(storage, "put", fake.put)
    monkeypatch.setattr(storage, "put_bytes", fake.put_bytes)

    scene = {"id": "s", "storage": {"bucket": "b", "prefix": "p"},
             "layers": [{"id": "house", "build": {"recipe": "gltf", "source": str(src)}}]}
    layer = scene["layers"][0]

    first = build_mod.build_layer(scene, layer, publish=True)
    assert first["status"] == "ok"
    assert first["outputs"]["model.glb"]["triangles"] == 4
    assert first["diff"] is None  # first build has nothing to diff against

    # source gains triangles: same 2 primitives, index accessor now 12 (4 tris each)
    doc = sample_doc()
    doc["accessors"][0]["count"] = 12
    write_glb(src, doc)
    second = build_mod.build_layer(scene, layer, publish=True)
    assert second["status"] == "ok"
    assert second["outputs"]["model.glb"]["triangles"] == 8  # 4 per primitive x 2 primitives
    diff = second["diff"]
    assert diff is not None and diff["previous_finished"] == first["finished"]
    row = {r["output"]: r for r in diff["outputs"]}["model.glb"]
    assert row["triangles"]["before"] == 4
    assert row["triangles"]["after"] == 8
    assert row["triangles"]["delta"] == 4
    assert row["bytes"]["delta"] == second["outputs"]["model.glb"]["bytes"] - first["outputs"]["model.glb"]["bytes"]

# --------------------------------------------------------------------- register

def test_register_steps_identity_is_empty():
    from twinscape_pipelines.build import _register_steps
    assert _register_steps({"scale": 1.0, "yawDeg": 0.0, "translation": [0.0, 0.0]}) == []


def test_register_steps_sign_convention():
    """splat-transform 3.13.1: -r "0,g,0" applies XZ block [[c,-s],[s,c]] (g=yaw),
    and -t (tx,ty,tz) maps to offset (-tx,-ty,+tz). One invocation must
    therefore be -s s -r "0,yaw,0" -t "-tx,0,tz" with t = a+d-s*R*a."""
    import math
    from twinscape_pipelines.build import _register_steps
    reg = {"anchor": [-1.02, 0.34], "scale": 0.97, "yawDeg": 5.0, "translation": [0.35, -2.75]}
    steps = _register_steps(reg)
    th = math.radians(5.0); c, sn = math.cos(th), math.sin(th)
    ax, az = -1.02, 0.34
    rax = ax * c - az * sn; raz = ax * sn + az * c
    tx = ax + 0.35 - 0.97 * rax; tz = az - 2.75 - 0.97 * raz
    assert steps[0:2] == ["-s", "0.97"]
    assert steps[2:4] == ["-r", "0,5,0"]
    assert steps[4] == "-t"
    parts = steps[5].split(",")
    assert abs(float(parts[0]) - (-tx)) < 1e-5
    assert parts[1] == "0"
    assert abs(float(parts[2]) - tz) < 1e-5


def test_register_steps_no_yaw_or_scale():
    from twinscape_pipelines.build import _register_steps
    assert _register_steps({"scale": 1.0, "yawDeg": 0.0, "translation": [1.0, 2.0]}) == ["-t", "-1,0,2"]
