// Shapes shared by the API, the store and the engine. They mirror the YAML
// scene manifest (scenes/*.yaml) one-to-one, so the manifest IS the contract.

export type Vec3 = [number, number, number];

export interface LayerTransform {
  translation?: Vec3;
  /** Euler degrees, applied in YXZ order (yaw, then pitch, then roll). */
  rotation?: Vec3;
  scale?: Vec3;
}

export interface LayerDef {
  id: string;
  title?: string;
  group?: string;
  kind: "gltf" | "splat" | "ha-lights" | string;
  asset?: string;
  index?: string;
  visible?: boolean;
  pickable?: boolean;
  /** keep the asset's own punctual lights (default: dropped) */
  lights?: boolean;
  transform?: LayerTransform;
  style?: { opacity?: number; color?: string; depthWrite?: boolean };
  hide?: { storeys?: string[]; types?: string[] };
  build?: { recipe: string; source: string; options?: Record<string, unknown> };
}

export interface LightBinding {
  entity: string;
  fixture?: string;
  space?: string;
  position?: Vec3;
  confidence?: "suggested" | "confirmed";
}

export interface ViewDef {
  title?: string;
  panels?: string[];
  layers?: string[];
  lighting?: "day" | "night" | "auto";
  chrome?: "full" | "minimal";
}

export interface SceneDef {
  format?: string;
  id: string;
  title: string;
  storage: { bucket: string; prefix: string };
  camera?: { position: Vec3; target: Vec3 };
  layers: LayerDef[];
  bindings?: { layer?: string; lights?: LightBinding[] };
  views?: Record<string, ViewDef>;
}

export interface IfcSpace {
  guid: string;
  name: string;
  number?: string;
  storey: string | null;
  area?: number | null;
  box?: { min: Vec3; max: Vec3; center: Vec3 } | null;
}

export interface IfcElement {
  type: string;
  name: string | null;
  storey: string | null;
  space: string | null;
  predefinedType?: string;
  psets?: Record<string, Record<string, unknown>>;
}

export interface IfcIndex {
  format: string;
  schema: string;
  storeys: { guid: string; name: string; elevation: number }[];
  spaces: IfcSpace[];
  lightFixtures: { guid: string; name: string; storey: string | null; space: string | null; circuit?: string;
    board?: string; box?: { min: Vec3; max: Vec3; center: Vec3 } | null }[];
  counts: { elements: number; byType: Record<string, number> };
  elements: Record<string, IfcElement>;
}

export interface HaState {
  entity_id: string;
  state: string;
  last_changed?: string;
  attributes: {
    friendly_name?: string;
    brightness?: number | null;
    color_mode?: string | null;
    rgb_color?: [number, number, number] | null;
    color_temp_kelvin?: number | null;
    supported_color_modes?: string[];
  };
}

export interface LayerStatus {
  state?: "ok" | "stale" | "failed" | "never-built" | "static" | string;
  buildLayer?: string;
  finished?: string;
  seconds?: number;
  recipe?: string;
  source?: string;
  error?: string | null;
  outputs?: Record<string, { bytes: number; sha256: string }>;
  sourceNow?: { etag: string; lastModified: string };
}

export interface PipelineRun {
  name: string;
  layer: string;
  scene: string;
  state: "running" | "succeeded" | "failed" | "pending";
  started: string | null;
  finished: string | null;
}

/** What the engine knows about a layer at runtime (for the Layers + Debug panels). */
export interface LayerRuntime {
  phase: "idle" | "loading" | "ready" | "error";
  error?: string;
  bytes?: number;
  loadMs?: number;
  meshes?: number;
  triangles?: number;
  splats?: number;
  nodes?: number;
}

export interface Selection {
  layerId: string;
  /** IFC GlobalId, USD prim path, or HA entity id */
  key: string;
  label: string;
  kind: "ifc" | "usd" | "light" | "node";
  point?: Vec3;
}
