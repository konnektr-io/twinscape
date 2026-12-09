# Twinscape

**One scene, many sources, any browser.** Twinscape is a self-hosted digital-twin
workbench: it turns authoring formats (IFC, OpenUSD, Gaussian-splat captures)
into fast web layers, places them in one shared frame, binds live data (Home
Assistant) to the geometry, and lets you rebuild any layer from the browser.

It replaces a set of separate tools that each worked on their own (a BIM viewer,
a USD tab, a splat overlay, laptop-only GPU renders) with one pipeline and one
viewer that agree on a single scene description.

```
            authoring (stays where it is best)                 runtime (what the browser loads)
  IFC  ─┐   semantics: rooms, storeys, MEP, psets   ─ ifc2glb ─┬─> model.glb   (GlobalId per node, meshopt)
        │                                          ─ ifc-index ┘─> index.json (rooms, fixtures, psets)
  USD  ─┼─  appearance: designs, materials, props   ─ usd2glb ───> model.glb   (prim path per node, webp)
 splat ─┘   captures: 360 video -> 3DGS             ─ splat ────> splat.spz   (10x smaller, Y-up, cropped)
                                    │
                         scene.yaml (one manifest: layers, transforms, bindings, views)
                                    │
                      Twinscape server ── assets (S3, ETag) · builds (k8s Jobs) · HA bridge (allow-list)
                                    │
                  /s/<scene>/studio   everything: layers, inspector, pipelines, debug
                  /s/<scene>/home     kiosk: model + lights only (embed in Home Assistant)
```

## Why it is built this way

Measured on the Achterhekers 57 house (Dec 2026), the same content:

| | before (bim-viewer) | Twinscape |
|---|---|---|
| USD scene in the browser | 72.7 MB USDZ, composed in the browser by three.js' experimental USDLoader (ignores `visibility`, mis-decodes doubles in crate files, no sublayers) | **4.1 MB** GLB composed server-side by real OpenUSD |
| IFC | 17.8 MB IFC parsed + tessellated in the browser on every load | **1.6 MB** GLB + 0.6 MB index; house ready in **0.4–0.7 s** (headless, CPU GL) |
| Gaussian splat | 94 MB PLY streamed through the app, placed with URL sliders | **9.7 MB** SPZ, placement baked by the pipeline, editable in the manifest |
| Lights | not connected | 12 HA lights bound to IFC fixtures, live over one WebSocket |

The principles behind that (the long version is in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)):

1. **Author in the format that is good at it; ship glTF.** IFC owns semantics,
   USD owns appearance, splats own reality capture. None of them is a good
   *runtime* format for a browser — glTF is. Conversions run server-side with the
   reference libraries (IfcOpenShell, OpenUSD), never in the browser.
2. **Identity survives conversion.** IFC elements become glTF nodes named by
   `GlobalId`; USD meshes carry their prim path. Picking, filtering, room
   lookup and HA bindings all join on that key.
3. **One frame, declared once.** Every layer is placed in the scene's site frame
   by an explicit, editable `transform` in the manifest — no hidden offsets.
4. **Derived artifacts carry their provenance.** Every build writes `build.json`
   with the source object's ETag; the UI flags a layer **stale** when its source
   changes. A stale artifact verifies perfectly against itself; only a source
   check catches it.
5. **Views, not apps.** The studio and the Home Assistant kiosk are two views of
   the same scene, defined in the manifest.

## Layout

| path | what |
|---|---|
| `pipelines/` | `tsp` CLI + Python package: `ifc2glb`, `ifc-index`, `usd2glb`, `build` (recipes, S3, reports). Reusable on its own. |
| `server/` | FastAPI: scenes API, asset streaming (ranged S3 reads, ETag/304), build Jobs, Home Assistant bridge, SPA. |
| `web/` | React + three.js + Spark viewer. Layer plugins in `web/src/engine/layers/`. |
| `scenes/` | Seed scene manifests (the live copy lives in object storage). |
| `tools/` | Headless verification (`verify_e2e.py`) and probes. |

## Run it

```bash
# pipelines (Python 3.11/3.12 + Node 22)
cd pipelines && pip install -e . && npm ci
tsp ifc2glb house.ifc house.glb                # any IFC -> GLB (GlobalId node names)
tsp ifc-index house.ifc index.json             # rooms, storeys, fixtures, psets
tsp usd2glb stack.usdz design.glb --root /Bathroom
tsp build ../scenes/achterhekers57.yaml --all  # fetch sources, convert, publish to S3

# server + web
cd web && npm ci && npm run build
cd .. && TWINSCAPE_SCENES=s3://bim/twinscape/achterhekers57/scene.yaml \
  S3_ENDPOINT=... S3_BIM_ACCESS_KEY=... S3_BIM_SECRET_KEY=... HA_URL=... HA_TOKEN=... \
  PYTHONPATH=server:pipelines uvicorn twinscape_server.main:app --port 8080
```

Configuration (all env):

| var | meaning |
|---|---|
| `TWINSCAPE_SCENES` | comma-separated `s3://…/scene.yaml`; seeded from `scenes/*.yaml` if missing |
| `S3_ENDPOINT`, `S3_REGION` | object storage (path-style, SigV4) |
| `S3_<BUCKET>_ACCESS_KEY/SECRET_KEY` | per-bucket credentials (Garage keys are bucket-scoped); `S3_ACCESS_KEY` is the fallback |
| `HA_URL`, `HA_TOKEN` | Home Assistant; only entities bound in a scene are exposed |
| `TWINSCAPE_IMAGE`, `TWINSCAPE_JOB_SECRETS` | enables in-cluster build Jobs (same image, `tsp build …`) |
| `TWINSCAPE_EDIT_TOKEN` | optional: require `x-twinscape-token` for scene saves and builds |

## Verify

```bash
pytest pipelines/tests server/tests              # converters on synthetic IFC/USD, manifest validation
python tools/verify_e2e.py https://twinscape.local.raes.konnektr.io --splat
```

`verify_e2e.py` asserts from inside the page (render counters, engine state),
because a headless WebGL screenshot can be blank while the scene draws.

## Licence

Apache-2.0 — use, modify and sell; keep the notice.

## Status

`v0.1` — working end to end on one house. Roadmap: GitHub issues labelled
`backlog`. Licence: Apache-2.0.
