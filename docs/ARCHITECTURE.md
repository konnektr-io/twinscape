# Architecture — and the lessons it is built on

This document consolidates what months of separate experiments on one house
(IFC master, USD stack, bathroom design, 360° splat capture, Home Assistant)
taught, and how Twinscape turns each lesson into structure. Most of these were
learned the hard way; the measurements are kept so the rules can be re-checked.

## 1. Formats: who owns what

| concern | owner | why |
|---|---|---|
| rooms, storeys, systems, MEP topology, psets | **IFC** | carries `IfcSpace` names/areas, `IfcRelContainedInSpatialStructure`, distribution systems; the Revit→USD route lost all of it |
| appearance: materials, designed rooms, props | **OpenUSD** | composition (layers, references, overrides) is the right tool for "designs on top of a building" |
| reality capture | **Gaussian splats** (3DGS) | photo-real context; no semantics, used to model from and to verify |
| live state | **Home Assistant** | lights, sensors, climate — bound to IFC identities |
| browser runtime | **glTF 2.0** (+ meshopt, webp) and **SPZ** | the only formats browsers render fast and faithfully |

**Rule: author in the owner's format, convert server-side, ship glTF.**

Why not render USD in the browser: three.js' `USDLoader` (a) ignores
`subLayers` and only resolves references inside a USDZ, (b) mis-decodes inlined
`double3` values in crate files, (c) has no `visibility`/`active` handling — so
pruned or muted prims (the "two tubs" bug) draw anyway, and (d) composes
synchronously (~15 s freeze on the house). Real OpenUSD composes the same stack
in 6 s on a CPU and the GLB loads in under a second.

Why not render IFC in the browser: web-ifc works, but it re-tessellates 17.8 MB
on every load, its JS/wasm pairing breaks across patch versions (0.0.78), and
the Fragments renderer ignores stock three.js clipping/material conventions.
IfcOpenShell server-side gives the same geometry once.

## 2. Identity survives conversion

- `ifc2glb` names every node by the element's **GlobalId**. `ifc-index` is the
  meaning of those ids: class, name, storey, **room** (fixtures are contained in
  `IfcSpace`), and all property sets (e.g. `Pset_ElectricalCircuit.Circuit`).
- `usd2glb` stores the **prim path** in `extras.usdPath`, and any
  `*:GlobalId` attribute found on the prim or its ancestors.
- Pipelines optimise with `gltf-transform` but **never join, flatten or
  instance** — those passes erase the per-element nodes identity hangs on.

Two IFC facts the index relies on (both measured): Revit puts elements in
storeys via `IfcRelContainedInSpatialStructure` but spaces via
`IfcRelAggregates` — read both. And IfcOpenShell's geometry iterator ignores
`y-up` (only the glTF serializer honours it), so the index converts
`(X, Y, Z) → (X, Z, −Y)` itself to stay in the GLB's frame.

## 3. One frame, declared in one place

The scene's **site frame** is glTF's: Y-up, metres. For Achterhekers 57 it is
the USD house stack's frame (IFC millimetres × 0.001, translated by
`(107.275, 44.26, −2.8)` Z-up so the first floor sits at 0), rotated to Y-up.

- Converters stay project-agnostic: IFC → IFC world coordinates, USD → its own
  composed world, splat → its own frame.
- **Placement lives in the manifest** (`layer.transform`), visible and editable
  from the Studio with live preview, saved back with history.
- Splats are rotated to Y-up and cropped *in the build*, so the runtime
  transform stays an alignment knob, not a coordinate-system fix. (A Z-up cloud
  in a Y-up viewer lies on its side, and no yaw slider can fix a tilt.)

Verified: the bathroom GLB (from USD) lands inside the IFC house GLB's bounds
with no runtime correction — the two conversions agree on the frame.

## 4. Derived artifacts carry provenance

Every layer build writes `layers/<id>/build.json`: recipe, options, source URI
and **source ETag/LastModified**, per-step timings and tool output, output sizes
and sha256. The server compares the source's current ETag on every status call
and the UI shows **stale** when they differ.

Lesson behind it: the old viewer was healthy (HTTP 200, valid manifest, 1429
meshes) while the composed stage had 1477 — the IFC had changed and nothing
noticed. Checking an artifact against itself can never catch "consistent but
old".

Assets are served with `cache-control: no-cache` + ETag → 304: keys are stable
across rebuilds, so age-based caching shows the previous build for the TTL.
Large objects are read from S3 in bounded 8 MiB ranges, because Garage drops
slow readers mid-stream.

## 5. Pipelines run as Jobs, from the browser

`POST /api/scenes/<id>/layers/<layer>/build` creates a Kubernetes Job from the
same image (`tsp build <scene-uri> --layer <id>`) with its own CPU/memory
limits; the Studio lists runs and tails their logs. The web pod never converts
anything (an IFC build is ~70 s of CPU and > 1 GB RAM).

Recipes today: `ifc`, `usd`, `gltf`, `splat`. A recipe is a function
`(source, workdir, options) -> {name: file}` in `pipelines/.../build.py` — new
converters (Blender, Kit, photogrammetry) plug in the same way and can run on a
GPU node or a remote worker later.

## 6. Live data: an allow-list, not a proxy

The server holds one HA token and exposes only entities **bound in the scene**,
only `light.*`, only `turn_on/turn_off/toggle`. One upstream WebSocket fans out
`state_changed` to browsers. So the kiosk view can be embedded in an HA
dashboard (or opened on any LAN device) without becoming a remote control for
the whole house.

Bindings target an **IFC fixture** (`fixture: <GlobalId>`), a **room**
(`space: <name>`) or a raw `position`. A lamp is a point light + a clickable bulb;
only lamps that are on are compiled into shaders (each extra light costs in
every material's shader). At night the scene goes dark and splats are dimmed
(their lighting is baked), so the house reads by its real lamps.

## 7. Views

`views:` in the manifest decide panels, default layers, lighting and chrome:

- `/s/<scene>/studio` — layers + transforms, storeys/categories, inspector
  (class, GlobalId, room, psets, binding), lights, pipelines, debug (fps, draws,
  triangles, per-layer bytes/load time, server status, error log), manifest.
- `/s/<scene>/home` — model + lights, storey chips, tap a bulb to toggle.
  `?night=1`, `?panels=lights` override per embed.

## 8. Verification

- `pytest`: converters on synthetic inputs (unit conversion cm→m, Z→Y-up,
  textures, invisibility pruning, GlobalId node names, rooms/fixtures/psets).
- `tools/verify_e2e.py`: drives a real browser and asserts from the page —
  layers ready, triangles drawn, bathroom inside house, every binding placed,
  HA live, picking returns a GlobalId, storey isolation changes the triangle
  count, home view shows only its layers, zero page errors / failed requests.
  Screenshots are a second opinion only: swiftshader captures can hang or come
  back blank while the scene draws.

## Measured snapshot (2026-12-09)

| layer | source | artifact | build |
|---|---|---|---|
| house | 17.8 MB IFC4X3 | 1.60 MB GLB (791 elements) + 612 KB index + 14 KB rooms | 74 s |
| bathroom | 72.7 MB USDZ `/Bathroom` | 526 KB GLB (40 meshes, 12 mats, 9 textures) | 3 s |
| usd-stack | 72.7 MB USDZ | 4.1 MB GLB (1451 meshes) | 9 s |
| splat | 94.4 MB PLY | 10.1 MB SPZ (399 k splats) | 4 s |

Headless (swiftshader, CPU): house ready 0.4–0.7 s after page load.

The splat placement reproduces the hand alignment of 2026-11-12 exactly, and
that alignment is ~1.15 m low: the capture's floor plane is at y = −3.95 against
the IFC ground floor at −2.8 (counter peak 0.9 m above it). It is left as-is in
the manifest with the measured correction noted.
