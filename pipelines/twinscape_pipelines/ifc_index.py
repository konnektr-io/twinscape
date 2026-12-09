"""IFC -> semantic index (JSON) for the browser.

The geometry layer (``ifc2glb``) carries GlobalIds as node names; this index is
what those ids mean: storeys, rooms (IfcSpace) with their boxes and centres,
light fixtures with positions and circuits, and for every element its class,
name, storey, room and property sets.

Coordinates are in the SAME frame as the GLB from ``ifc2glb`` (IFC world,
glTF Y-up metres), so a layer transform places both identically.

Two facts about Revit IFC exports this relies on (measured on a real house):

* elements are contained in storeys via ``IfcRelContainedInSpatialStructure``
  but spaces hang off storeys via ``IfcRelAggregates`` — walk both;
* MEP and fixtures are often contained in an ``IfcSpace``, so "which room is
  this light in" is data, not a geometric guess.
"""
from __future__ import annotations

import argparse
import json
import multiprocessing
import sys
import time

import ifcopenshell
import ifcopenshell.geom as G
import ifcopenshell.util.element as E
import numpy as np


def _clean(v):
    if isinstance(v, float):
        return round(v, 6)
    if isinstance(v, (list, tuple)):
        return [_clean(x) for x in v]
    if isinstance(v, dict):
        return {k: _clean(x) for k, x in v.items() if k != "id"}
    return v


def _storey_and_space(el):
    container = E.get_container(el)
    space = None
    if container is not None and container.is_a("IfcSpace"):
        space = container
        container = E.get_aggregate(container)
    if el.is_a("IfcSpace"):
        space = None
        container = E.get_aggregate(el)
    storey = container if container is not None and container.is_a("IfcBuildingStorey") else None
    return storey, space


def _geometry_boxes(f, classes: tuple[str, ...]) -> dict[str, dict]:
    s = G.settings()
    s.set("use-world-coords", True)
    out: dict[str, dict] = {}
    it = G.iterator(s, f, multiprocessing.cpu_count(), include=classes)
    if not it.initialize():
        return out
    while True:
        shape = it.get()
        v = np.asarray(shape.geometry.verts, dtype=np.float64).reshape(-1, 3)
        # IFC is Z-up; the iterator ignores "y-up" (only the glTF serializer
        # honours it), so convert here exactly as the serializer does:
        # (X, Y, Z) -> (X, Z, -Y)
        v = np.stack([v[:, 0], v[:, 2], -v[:, 1]], axis=1)
        if len(v):
            mn, mx = v.min(0), v.max(0)
            out[shape.guid] = {"min": _clean(mn.tolist()), "max": _clean(mx.tolist()),
                               "center": _clean(((mn + mx) / 2).tolist())}
        if not it.next():
            break
    return out


def build(src: str, with_psets: bool = True) -> dict:
    t0 = time.time()
    f = ifcopenshell.open(src)
    unit = 1.0
    try:
        import ifcopenshell.util.unit as U
        unit = U.calculate_unit_scale(f)
    except Exception:  # noqa: BLE001
        pass

    storeys = []
    for st in f.by_type("IfcBuildingStorey"):
        storeys.append({"guid": st.GlobalId, "name": st.Name, "elevation": round((st.Elevation or 0) * unit, 4)})
    storeys.sort(key=lambda s: s["elevation"])

    boxes = _geometry_boxes(f, ("IfcSpace", "IfcLightFixture"))

    spaces = []
    for sp in f.by_type("IfcSpace"):
        storey, _ = _storey_and_space(sp)
        b = boxes.get(sp.GlobalId)
        area = None
        for qto in E.get_psets(sp, qtos_only=True).values():
            area = area or qto.get("NetFloorArea") or qto.get("GrossFloorArea")
        spaces.append({"guid": sp.GlobalId, "name": sp.LongName or sp.Name, "number": sp.Name,
                       "storey": storey.Name if storey else None,
                       "area": round(area, 2) if isinstance(area, float) else area,
                       "box": b})

    elements = {}
    fixtures = []
    for el in f.by_type("IfcProduct"):
        if el.is_a("IfcOpeningElement") or el.is_a("IfcSpatialStructureElement") and not el.is_a("IfcSpace"):
            continue
        if not getattr(el, "GlobalId", None):
            continue
        storey, space = _storey_and_space(el)
        rec = {"type": el.is_a(), "name": el.Name, "storey": storey.Name if storey else None,
               "space": (space.LongName or space.Name) if space else None}
        ptype = getattr(el, "PredefinedType", None)
        if ptype and ptype not in ("NOTDEFINED", "USERDEFINED"):
            rec["predefinedType"] = ptype
        if with_psets:
            ps = E.get_psets(el)
            if ps:
                rec["psets"] = _clean(ps)
        elements[el.GlobalId] = rec
        if el.is_a("IfcLightFixture"):
            circ = (rec.get("psets") or {}).get("Pset_ElectricalCircuit", {})
            fixtures.append({"guid": el.GlobalId, "name": el.Name, "storey": rec["storey"], "space": rec["space"],
                             "circuit": circ.get("Circuit"), "board": circ.get("Board"),
                             "box": boxes.get(el.GlobalId)})

    by_type: dict[str, int] = {}
    for r in elements.values():
        by_type[r["type"]] = by_type.get(r["type"], 0) + 1
    return {
        "format": "twinscape.ifc-index/1",
        "schema": f.schema,
        "frame": "ifc-world, glTF Y-up metres (same as ifc2glb output)",
        "storeys": storeys,
        "spaces": spaces,
        "lightFixtures": fixtures,
        "counts": {"elements": len(elements), "spaces": len(spaces), "storeys": len(storeys),
                   "lightFixtures": len(fixtures), "byType": dict(sorted(by_type.items(), key=lambda x: -x[1]))},
        "elements": elements,
        "seconds": round(time.time() - t0, 1),
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--no-psets", action="store_true")
    a = ap.parse_args(argv)
    idx = build(a.input, not a.no_psets)
    with open(a.output, "w") as fh:
        json.dump(idx, fh, separators=(",", ":"), ensure_ascii=False)
    print(json.dumps({k: idx[k] for k in ("schema", "counts", "seconds")}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
