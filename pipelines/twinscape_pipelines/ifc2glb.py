"""IFC -> binary glTF, one node per IFC element, named by its GlobalId.

The GLB is written in the IFC's own world coordinates, converted to glTF's
Y-up convention (IFC X -> x, IFC Z -> y, IFC Y -> -z), in metres. Placing it in
a scene's site frame is the scene manifest's job (``layer.transform``), not the
converter's — so the converter stays project-agnostic and the placement stays
visible and editable in one place.

Node names are GlobalIds, so the browser can join every picked mesh back to
the semantic index written by :mod:`twinscape_pipelines.ifc_index`.
"""
from __future__ import annotations

import argparse
import json
import multiprocessing
import os
import sys
import time

import ifcopenshell
import ifcopenshell.geom as G

DEFAULT_EXCLUDE = ("IfcOpeningElement", "IfcSpace", "IfcAnnotation")


def convert(src: str, out: str, include: tuple[str, ...] | None = None,
            exclude: tuple[str, ...] = DEFAULT_EXCLUDE, threads: int | None = None) -> dict:
    t0 = time.time()
    f = ifcopenshell.open(src)
    s = G.settings()
    s.set("use-world-coords", True)
    s.set("apply-default-materials", True)
    s.set("use-element-guids", True)
    s.set("y-up", True)
    ser = G.serializers.gltf(out, s)
    ser.setFile(f)
    ser.setUnitNameAndMagnitude("METER", 1.0)
    ser.writeHeader()
    kw = {"include": include} if include else {"exclude": exclude}
    it = G.iterator(s, f, threads or multiprocessing.cpu_count(), **kw)
    n = 0
    if it.initialize():
        while True:
            ser.write(it.get())
            n += 1
            if not it.next():
                break
    ser.finalize()
    return {"schema": f.schema, "elements": n, "seconds": round(time.time() - t0, 1),
            "bytes": os.path.getsize(out) if n else 0, "include": list(include or []),
            "exclude": [] if include else list(exclude)}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--include", help="comma-separated IFC classes to include (default: all but exclusions)")
    ap.add_argument("--exclude", default=",".join(DEFAULT_EXCLUDE))
    ap.add_argument("--threads", type=int)
    a = ap.parse_args(argv)
    rep = convert(a.input, a.output,
                  tuple(a.include.split(",")) if a.include else None,
                  tuple(x for x in a.exclude.split(",") if x), a.threads)
    print(json.dumps(rep, indent=2))
    return 0 if rep["elements"] else 2


if __name__ == "__main__":
    sys.exit(main())
