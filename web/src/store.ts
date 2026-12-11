import { create } from "zustand";
import type { FrameStats } from "./engine/Engine";
import type { HaOrganisation, HaState, LayerRuntime, LayerStatus, SceneDef, SectionBox, Selection, SplatAlign, Vec3, ViewDef } from "./types";

export const ALL_PANELS = ["layers", "inspector", "lights", "pipelines", "debug", "storeys", "section", "scene"];

interface State {
  sceneId: string | null;
  viewId: string;
  scene: SceneDef | null;
  view: ViewDef;
  sceneDirty: boolean;
  runtime: Record<string, LayerRuntime>;
  visible: Record<string, boolean>;
  status: Record<string, LayerStatus>;
  selection: Selection | null;
  haStates: Record<string, HaState>;
  haLink: boolean;
  /** HA area/floor organisation for the bound entities (from the server) */
  haOrg: HaOrganisation | null;
  night: boolean;
  storeys: string[] | null; // null = all
  /** active section/clip box (world/site frame); null = no clipping */
  section: SectionBox | null;
  hiddenTypes: string[];
  /** individually hidden elements: "layerId:key" (store-owned; survives reloads via the engine filter) */
  hiddenKeys: string[];
  /** manual splat alignment delta (live runtime tweak on top of the baked registration) */
  align: SplatAlign;
  /** per-entity light position offsets in SITE frame (live; saved via patchScene on "pin") */
  lightOffsets: Record<string, Vec3>;
  frame: FrameStats | null;
  errors: string[];
  setScene(scene: SceneDef, viewId: string): void;
  patchScene(fn: (s: SceneDef) => void): void;
  markSaved(scene: SceneDef): void;
  setRuntime(id: string, patch: Partial<LayerRuntime>): void;
  setVisible(id: string, v: boolean): void;
  set(p: Partial<State>): void;
  logError(e: string): void;
}

export const useStore = create<State>((set, get) => ({
  sceneId: null,
  viewId: "studio",
  scene: null,
  view: { panels: ALL_PANELS },
  sceneDirty: false,
  runtime: {},
  visible: {},
  status: {},
  selection: null,
  haStates: {},
  haLink: false,
  haOrg: null,
  night: false,
  storeys: null,
  section: null,
  hiddenTypes: [],
  hiddenKeys: [],
  align: { translation: [0, 0, 0], yawDeg: 0, scaleX: 1, scaleZ: 1 },
  lightOffsets: {},
  frame: null,
  errors: [],
  setScene(scene, viewId) {
    const view: ViewDef = scene.views?.[viewId] ?? { panels: ALL_PANELS };
    const only = view.layers ? new Set(view.layers) : null;
    const visible: Record<string, boolean> = {};
    for (const l of scene.layers) visible[l.id] = only ? only.has(l.id) : l.visible !== false;
    set({ scene, sceneId: scene.id, viewId, view, visible, sceneDirty: false,
      night: view.lighting === "night" || (view.lighting === "auto" && isDark()),
      section: initialSection(scene, view), hiddenKeys: [],
      align: { translation: [0, 0, 0], yawDeg: 0, scaleX: 1, scaleZ: 1 }, lightOffsets: {} });
  },
  patchScene(fn) {
    const s = structuredClone(get().scene);
    if (!s) return;
    fn(s);
    set({ scene: s, sceneDirty: true });
  },
  markSaved(scene) {
    set({ scene, sceneDirty: false });
  },
  setRuntime(id, patch) {
    set((st) => ({ runtime: { ...st.runtime, [id]: { ...(st.runtime[id] ?? { phase: "idle" }), ...patch } } }));
  },
  setVisible(id, v) {
    set((st) => ({ visible: { ...st.visible, [id]: v } }));
  },
  set(p) {
    set(p);
  },
  logError(e) {
    set((st) => ({ errors: [...st.errors.slice(-49), `${new Date().toLocaleTimeString()} ${e}`] }));
  },
}));

function isDark(): boolean {
  const h = new Date().getHours();
  return h < 8 || h >= 17;
}

export function panelsOf(view: ViewDef): Set<string> {
  return new Set(view.panels ?? ALL_PANELS);
}

/** Resolve the initial clip box for a scene+view: view.section > view.level
 * (matched against manifest levels by storey or title) > scene.section. */
export function initialSection(scene: SceneDef, view: ViewDef): SectionBox | null {
  if (view.section !== undefined) return view.section;
  if (view.level) {
    const lvl = (scene.levels ?? []).find((l) => l.storey === view.level || l.title === view.level);
    if (lvl) return { min: [null, lvl.y[0], null] as any, max: [null, lvl.y[1], null] as any };
  }
  return scene.section ?? null;
}
