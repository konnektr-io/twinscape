import { create } from "zustand";
import type { FrameStats } from "./engine/Engine";
import type { HaState, LayerRuntime, LayerStatus, SceneDef, Selection, ViewDef } from "./types";

export const ALL_PANELS = ["layers", "inspector", "lights", "pipelines", "debug", "storeys", "scene"];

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
  night: boolean;
  storeys: string[] | null; // null = all
  hiddenTypes: string[];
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
  night: false,
  storeys: null,
  hiddenTypes: [],
  frame: null,
  errors: [],
  setScene(scene, viewId) {
    const view: ViewDef = scene.views?.[viewId] ?? { panels: ALL_PANELS };
    const only = view.layers ? new Set(view.layers) : null;
    const visible: Record<string, boolean> = {};
    for (const l of scene.layers) visible[l.id] = only ? only.has(l.id) : l.visible !== false;
    set({ scene, sceneId: scene.id, viewId, view, visible, sceneDirty: false,
      night: view.lighting === "night" || (view.lighting === "auto" && isDark()) });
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
