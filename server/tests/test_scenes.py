"""Scene manifest validation + the seed manifest itself."""
from __future__ import annotations

from pathlib import Path

import pytest
import yaml

from twinscape_server.scenes import SceneError, validate

SEEDS = sorted((Path(__file__).resolve().parents[2] / "scenes").glob("*.yaml"))


@pytest.mark.parametrize("path", SEEDS, ids=lambda p: p.name)
def test_seed_scenes_validate(path: Path):
    sc = yaml.safe_load(path.read_text())
    validate(sc)
    ids = {lay["id"] for lay in sc["layers"]}
    for name, view in (sc.get("views") or {}).items():
        for lid in view.get("layers") or []:
            assert lid in ids, f"view {name} references unknown layer {lid}"
    anchor = (sc.get("bindings") or {}).get("layer")
    if anchor:
        assert anchor in ids


def base() -> dict:
    return {"id": "s", "title": "S", "storage": {"bucket": "b", "prefix": "p"},
            "layers": [{"id": "a", "kind": "gltf", "asset": "a.glb"}]}


@pytest.mark.parametrize("mutate,msg", [
    (lambda s: s["layers"].append({"id": "a", "kind": "gltf", "asset": "x"}), "duplicate"),
    (lambda s: s["layers"][0].update(kind="fbx"), "kind"),
    (lambda s: s["layers"][0].pop("asset"), "asset"),
    (lambda s: s["layers"][0].update(transform={"translation": [1, 2]}), "translation"),
    (lambda s: s.update(bindings={"lights": [{"entity": "lock.front_door"}]}), "light"),
    (lambda s: s.pop("storage"), "storage"),
])
def test_validate_rejects(mutate, msg):
    s = base()
    mutate(s)
    with pytest.raises(SceneError, match=msg):
        validate(s)


def test_validate_accepts_minimal():
    validate(base())
