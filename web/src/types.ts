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

/** Manual splat alignment (live, runtime): a delta applied ON TOP of the baked
 * registration, about the HE200B column anchor in site frame. The user dials
 * this to ~95% in the browser; the remaining tweaks get folded into the
 * manifest register block server-side (see AlignPanel "copy JSON"). */
export interface SplatAlign {
  /** metres, site frame (x east, y up, z north-negative convention as in scene) */
  translation: Vec3;
  /** degrees about Y at the anchor */
  yawDeg: number;
  /** additional scale factors (multiplied onto the baked asset) */
  scaleX: number;
  scaleY: number;
  scaleZ: number;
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
  /** clip to this storey/level's height band on load */
  level?: string;
  section?: SectionBox | null;
}

export interface SectionBox {
  /** world-space (site frame) min/max corners; a null side = unbounded */
  min?: Vec3 | null;
  max?: Vec3 | null;
}

export interface SceneLevel {
  storey?: string;
  title?: string;
  /** site-frame Y range to keep, e.g. [-2.8, -0.3] for the ground floor */
  y: [number, number];
}

export interface SceneDef {
  format?: string;
  id: string;
  title: string;
  storage: { bucket: string; prefix: string };
  camera?: { position: Vec3; target: Vec3 };
  /** predefined height bands (one per floor), kept in the manifest */
  levels?: SceneLevel[];
  /** default clip box for a view (per-view override lives on ViewDef) */
  section?: SectionBox | null;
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

export interface HaOrganisation {
  areas: Record<string, { name: string; floor_id?: string | null }>;
  floors: Record<string, { name: string }>;
  entityArea: Record<string, string | null>;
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

export interface BuildOutputs {
  bytes: number;
  sha256: string;
  meshes?: number | null;
  primitives?: number | null;
  triangles?: number | null;
  textures?: number | null;
  images?: number | null;
}

export interface DiffStat { before: number | null; after: number | null; delta: number | null }

export interface BuildDiffRow { output: string; bytes: DiffStat; meshes: DiffStat; primitives: DiffStat; triangles: DiffStat; textures: DiffStat; images: DiffStat }

export interface BuildDiff { previous_finished: string | null; outputs: BuildDiffRow[] }

export interface LayerDebug {
  id: string;
  buildLayer: string;
  kind: string;
  state?: "never-built" | "static" | string;
  build: {
    status: string; finished: string | null; seconds: number | null; recipe: string;
    source: string; error: string | null;
    sourceHead: { etag: string; size: number; lastModified: string } | null;
    outputs: Record<string, BuildOutputs>;
    diff: BuildDiff | null;
  } | null;
  sourceNow?: { etag: string; lastModified: string; size: number };
  stale?: boolean;
  sourceError?: string;
  lastRun: PipelineRun | null;
}

export interface SceneDebug {
  pipelines: { enabled: boolean; error?: string; namespace?: string };
  layers: Record<string, LayerDebug>;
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
