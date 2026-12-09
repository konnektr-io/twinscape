"""`tsp` — one entry point for every converter and the layer build orchestrator."""
from __future__ import annotations

import sys

COMMANDS = {
    "build": "twinscape_pipelines.build",
    "ifc2glb": "twinscape_pipelines.ifc2glb",
    "ifc-index": "twinscape_pipelines.ifc_index",
    "usd2glb": "twinscape_pipelines.usd2glb",
}


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv or argv[0] in ("-h", "--help") or argv[0] not in COMMANDS:
        print("usage: tsp {" + ",".join(COMMANDS) + "} ...")
        for k, mod in COMMANDS.items():
            doc = (__import__(mod, fromlist=["__doc__"]).__doc__ or "").strip().splitlines()[0]
            print(f"  {k:10s} {doc}")
        return 0 if argv and argv[0] in ("-h", "--help") else 2
    import importlib
    return importlib.import_module(COMMANDS[argv[0]]).main(argv[1:]) or 0


if __name__ == "__main__":
    sys.exit(main())
