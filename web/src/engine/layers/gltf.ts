import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import type { IfcIndex, LayerDef, Selection } from "../../types";
import { applyTransform, fetchWithProgress, type Filter, type LayerContext, type LoadedLayer } from "./types";

const HIGHLIGHT = new THREE.Color("#ffb020");

/**
 * glTF/GLB layer. Node names carry identity: an IFC GlobalId (from ifc2glb) or
 * a USD prim path in `extras.usdPath` (from usd2glb). Never join/flatten these
 * files in a pipeline, or picking and filtering lose their handle.
 */
export async function loadGltfLayer(ctx: LayerContext, def: LayerDef): Promise<LoadedLayer> {
  const t0 = performance.now();
  ctx.report({ phase: "loading" });
  let index: IfcIndex | undefined;
  const indexPromise = def.index
    ? (async () => {
        const cached = ctx.indexes.get(def.index!);
        if (cached) return cached;
        const res = await fetch(ctx.assetUrl(def.index!));
        if (!res.ok) throw new Error(`index ${res.status}`);
        const idx = (await res.json()) as IfcIndex;
        ctx.indexes.set(def.index!, idx);
        return idx;
      })()
    : Promise.resolve(undefined);

  const buf = await fetchWithProgress(ctx.assetUrl(def.asset!), (n) => ctx.report({ bytes: n }));
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const gltf = await loader.parseAsync(buf, "");
  index = await indexPromise.catch(() => undefined);

  // Authored punctual lights (e.g. the bathroom design's 10 USD lights) are off
  // unless the layer opts in: every extra light is in every shader of the scene.
  if (!def.lights) {
    const drop: THREE.Object3D[] = [];
    gltf.scene.traverse((o) => (o as THREE.Light).isLight && drop.push(o));
    for (const o of drop) o.removeFromParent();
  }
  const root = new THREE.Group();
  root.name = `layer:${def.id}`;
  root.userData.layerId = def.id;
  root.add(gltf.scene);
  applyTransform(root, def);

  // key -> objects (an element can be several meshes)
  const byKey = new Map<string, THREE.Object3D[]>();
  const keyOf = (o: THREE.Object3D): string | null => {
    for (let p: THREE.Object3D | null = o; p && p !== root; p = p.parent) {
      if (p.userData.usdPath) return p.userData.usdPath as string;
      if (index && p.name && index.elements[p.name]) return p.name;
      if (index && p.name && index.spaces.some((s) => s.guid === p.name)) return p.name;
    }
    return null;
  };
  let meshes = 0;
  let triangles = 0;
  const elementRoots = new Map<string, THREE.Object3D>();
  gltf.scene.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    meshes++;
    const g = m.geometry;
    triangles += (g.index ? g.index.count : g.attributes.position.count) / 3;
    const k = keyOf(m);
    if (k) {
      const list = byKey.get(k) ?? [];
      list.push(m);
      byKey.set(k, list);
      m.userData.key = k;
    }
    if (def.style) {
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      const styled = mats.map((mat) => {
        const c = (mat as THREE.MeshStandardMaterial).clone();
        if (def.style!.color) c.color = new THREE.Color(def.style!.color);
        if (def.style!.opacity !== undefined) {
          c.transparent = true;
          c.opacity = def.style!.opacity;
        }
        if (def.style!.depthWrite === false) c.depthWrite = false;
        c.side = THREE.DoubleSide;
        return c;
      });
      m.material = Array.isArray(m.material) ? styled : styled[0];
    }
  });
  for (const [k, objs] of byKey) elementRoots.set(k, objs[0]);

  ctx.three.add(root);
  root.visible = def.visible !== false;
  ctx.report({ phase: "ready", loadMs: Math.round(performance.now() - t0), meshes, triangles: Math.round(triangles),
    nodes: byKey.size, bytes: buf.byteLength });
  ctx.requestRender();

  const originals = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  let highlighted: string | null = null;

  const layer: LoadedLayer = {
    def,
    root,
    index,
    pickable: def.pickable !== false,
    setVisible(v) {
      root.visible = v;
      ctx.requestRender();
    },
    setTransform(d) {
      applyTransform(root, d);
      ctx.requestRender();
    },
    applyFilter(f: Filter) {
      const hideStoreys = new Set(def.hide?.storeys ?? []);
      const hideTypes = new Set(def.hide?.types ?? []);
      for (const [k, objs] of byKey) {
        let vis = true;
        const el = index?.elements[k];
        const sp = el ? undefined : index?.spaces.find((s) => s.guid === k);
        const storey = el?.storey ?? sp?.storey ?? null;
        const type = el?.type ?? (sp ? "IfcSpace" : null);
        if (storey && hideStoreys.has(storey)) vis = false;
        if (type && (hideTypes.has(type) || f.hiddenTypes.has(type))) vis = false;
        if (f.storeys && storey && !f.storeys.has(storey)) vis = false;
        if (f.isolate && !f.isolate.has(k)) vis = false;
        if (f.hiddenKeys && f.hiddenKeys.has(k)) vis = false;
        for (const o of objs) o.visible = vis;
      }
      ctx.requestRender();
    },
    bounds() {
      const box = new THREE.Box3();
      root.updateMatrixWorld(true);
      root.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh || !m.visible) return;
        m.geometry.computeBoundingBox();
        box.union(m.geometry.boundingBox!.clone().applyMatrix4(m.matrixWorld));
      });
      return box.isEmpty() ? null : box;
    },
    identify(obj, point): Selection | null {
      const k = (obj.userData.key as string) ?? keyOf(obj);
      if (!k) return { layerId: def.id, key: obj.name || obj.uuid, label: obj.name || "(unnamed)", kind: "node", point: point.toArray() as any };
      const el = index?.elements[k];
      if (el) return { layerId: def.id, key: k, label: el.name ?? el.type, kind: "ifc", point: point.toArray() as any };
      const sp = index?.spaces.find((s) => s.guid === k);
      if (sp) return { layerId: def.id, key: k, label: sp.name, kind: "ifc", point: point.toArray() as any };
      return { layerId: def.id, key: k, label: k.split("/").pop() ?? k, kind: "usd", point: point.toArray() as any };
    },
    highlight(key) {
      for (const [m, mat] of originals) m.material = mat;
      originals.clear();
      highlighted = key;
      if (!key) return ctx.requestRender();
      for (const o of byKey.get(key) ?? []) {
        const m = o as THREE.Mesh;
        originals.set(m, m.material);
        const mats = (Array.isArray(m.material) ? m.material : [m.material]).map((mat) => {
          const c = (mat as THREE.MeshStandardMaterial).clone();
          if ("emissive" in c) {
            c.emissive = HIGHLIGHT.clone();
            c.emissiveIntensity = 0.6;
          }
          return c;
        });
        m.material = Array.isArray(m.material) ? mats : mats[0];
      }
      void highlighted;
      ctx.requestRender();
    },
    dispose() {
      ctx.three.remove(root);
      root.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh) {
          m.geometry.dispose();
          for (const mat of Array.isArray(m.material) ? m.material : [m.material]) mat.dispose();
        }
      });
    },
  };
  return layer;
}
