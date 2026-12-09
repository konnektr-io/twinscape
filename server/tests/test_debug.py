"""The debug panel's per-layer assembly: empty, stale, last-run and derived layers."""
from __future__ import annotations

from twinscape_server.scenes import debug_layer

SCENE = {
    "layers": [
        {"id": "house", "kind": "gltf", "asset": "layers/house/model.glb",
         "build": {"recipe": "ifc", "source": "s3://bim/model/Achterhekers57.ifc"}},
        {"id": "rooms", "kind": "gltf", "asset": "layers/house/spaces.glb"},  # derived from house
        {"id": "lights", "kind": "ha-lights"},
    ]
}

RUN = {"name": "build-house-20261209T100000", "layer": "house", "scene": "s",
       "state": "succeeded", "started": "2026-12-09T10:00:00+00:00",
       "finished": "2026-12-09T10:01:00+00:00"}


def test_never_built_layer_and_static_derived_layer():
    out = debug_layer(SCENE, {"house": None}, {"house": None}, [RUN])
    assert out["house"]["build"] is None
    assert out["house"]["state"] == "never-built"
    assert out["house"]["lastRun"]["name"] == RUN["name"]  # last run is per layer, not global
    # a layer with no recipe and no manifest of its own is static, not "never built"
    assert out["rooms"]["state"] == "static"
    assert out["rooms"]["build"] is None
    assert "lights" not in out  # HA lights are not build layers


def test_stale_when_source_etag_moved():
    report = {
        "status": "ok", "finished": "2026-12-09T10:01:00+00:00", "seconds": 61.2,
        "recipe": "ifc", "source": "s3://bim/model/Achterhekers57.ifc",
        "sourceHead": {"etag": "OLD", "size": 10, "lastModified": "2026-12-09T09:00:00+00:00"},
        "outputs": {"model.glb": {"bytes": 100, "sha256": "x", "meshes": 3, "triangles": 900}},
        "diff": None,
    }
    out = debug_layer(SCENE, {"house": report}, {"house": {"etag": "NEW", "size": 12,
                                                            "lastModified": "2026-12-09T12:00:00+00:00"}}, [])
    entry = out["house"]
    assert entry["stale"] is True
    assert entry["sourceNow"]["etag"] == "NEW"
    assert entry["build"]["sourceHead"]["etag"] == "OLD"
    assert entry["build"]["outputs"]["model.glb"]["triangles"] == 900


def test_fresh_when_source_etag_unchanged():
    report = {"status": "ok", "source": "s3://bim/model/Achterhekers57.ifc",
              "sourceHead": {"etag": "SAME", "size": 10, "lastModified": "2026-12-09T09:00:00+00:00"},
              "outputs": {}, "diff": None}
    out = debug_layer(SCENE, {"house": report}, {"house": {"etag": "SAME", "size": 10,
                                                          "lastModified": "2026-12-09T09:00:00+00:00"}}, [])
    assert out["house"]["stale"] is False
    assert "sourceNow" in out["house"]


def test_source_unavailable_is_reported_not_fatal():
    report = {"status": "ok", "source": "s3://bim/model/Achterhekers57.ifc",
              "sourceHead": {"etag": "OLD", "size": 1, "lastModified": "x"},
              "outputs": {}, "diff": None}
    out = debug_layer(SCENE, {"house": report}, {"house": None}, [])
    assert out["house"]["sourceError"] == "source unavailable"
    assert "stale" not in out["house"]


def test_diff_survives_into_the_debug_entry():
    diff = {"previous_finished": "2026-12-09T10:00:00+00:00",
            "outputs": [{"output": "model.glb",
                         "bytes": {"before": 100, "after": 120, "delta": 20},
                         "meshes": {"before": 1, "after": 1, "delta": 0},
                         "primitives": {"before": None, "after": None, "delta": None},
                         "triangles": {"before": 100, "after": 140, "delta": 40},
                         "textures": {"before": 2, "after": 2, "delta": 0},
                         "images": {"before": None, "after": None, "delta": None}}]}
    report = {"status": "ok", "source": "s3://bim/model/Achterhekers57.ifc",
              "sourceHead": {"etag": "SAME", "size": 1, "lastModified": "x"},
              "outputs": {}, "diff": diff}
    out = debug_layer(SCENE, {"house": report}, {"house": {"etag": "SAME", "size": 1, "lastModified": "x"}}, [])
    assert out["house"]["build"]["diff"] == diff