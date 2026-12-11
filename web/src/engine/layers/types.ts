import * as THREE from "three";
import type { HaState, IfcIndex, LayerDef, LayerRuntime, SceneDef, SectionBox, Selection, SplatAlign, Vec3 } from "../../types";

/** Everything a layer plugin may touch. Plugins never reach into React. */
export interface LayerContext {
  scene: SceneDef;
  three: THREE.Scene;
  renderer: THREE.WebGLRenderer;
  camera: THREE.PerspectiveCamera;
  assetUrl: (path: string) => string;
  requestRender: () => void;
  /** Report progress / stats to the UI. */
  report: (patch: Partial<LayerRuntime>) => void;
  /** IFC indexes already loaded, by layer id (a layer may borrow another's). */
  indexes: Map<string, IfcIndex>;
  /** Resolve a layer by id (for bindings that target another layer's index). */
  layer: (id: string) => LoadedLayer | undefined;
}

export interface Filter {
  /** visible storeys (IFC storey names); null = all */
  storeys: Set<string> | null;
  /** hidden IFC classes */
  hiddenTypes: Set<string>;
  /** individually hidden element keys (IFC GlobalId / USD prim path / light entity) */
  hiddenKeys?: Set<string>;
  /** if set, only these keys stay visible (isolation) */
  isolate: Set<string> | null;
  /** world-space clip box (site frame); null/missing side = unbounded */
  section?: SectionBox | null;
  /** manual splat alignment deltas by layer id (splat layers only); __default__ applies to any splat without its own */
  align?: Record<string, SplatAlign>;
  /** per-entity light offset in site frame (ha-lights layer) */
  lightOffsets?: Record<string, Vec3>;
}

export interface LoadedLayer {
  def: LayerDef;
  root: THREE.Object3D;
  index?: IfcIndex;
  setVisible(v: boolean): void;
  /** Re-apply manifest transform (live editing). */
  setTransform(def: LayerDef): void;
  applyFilter?(f: Filter): void;
  /** Live manual-alignment delta for splat layers (applied about `anchor`). */
  applyAlign?(a: SplatAlign, anchor: THREE.Vector3): void;
  /** Live light position offsets (site frame) for the ha-lights layer. */
  applyLightOffsets?(offsets: Record<string, Vec3>): void;
  /** Map a picked object to a selection, or null if the hit is not meaningful. */
  identify?(obj: THREE.Object3D, point: THREE.Vector3): Selection | null;
  /** Live data (HA) for layers that render it. */
  onHaStates?(states: Record<string, HaState>, night: boolean): void;
  highlight?(key: string | null): void;
  /** World-space bounds worth framing (robust: ignores floaters). */
  bounds?(): THREE.Box3 | null;
  pickable: boolean;
  dispose(): void;
}

export type LayerFactory = (ctx: LayerContext, def: LayerDef) => Promise<LoadedLayer>;

export function applyTransform(obj: THREE.Object3D, def: LayerDef): void {
  const t = def.transform ?? {};
  obj.position.set(...(t.translation ?? [0, 0, 0]));
  const r = t.rotation ?? [0, 0, 0];
  obj.rotation.order = "YXZ";
  obj.rotation.set(THREE.MathUtils.degToRad(r[0]), THREE.MathUtils.degToRad(r[1]), THREE.MathUtils.degToRad(r[2]));
  obj.scale.set(...(t.scale ?? [1, 1, 1]));
  obj.updateMatrixWorld(true);
}

/** Fetch with progress so the Layers panel can show bytes as they arrive. */
export async function fetchWithProgress(url: string, onBytes: (n: number, total: number) => void): Promise<ArrayBuffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  const total = Number(res.headers.get("content-length") ?? 0);
  if (!res.body) return res.arrayBuffer();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onBytes(got, total);
  }
  const out = new Uint8Array(got);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out.buffer;
}
