import { useEffect, useRef } from "react";
import * as THREE from "three";
import { api } from "../api";
import { Engine } from "../engine/Engine";
import { useStore } from "../store";

/** The one engine instance for the page; panels talk to it through here. */
export const engineRef: { current: Engine | null } = { current: null };

declare global {
  interface Window {
    __twinscape?: { engine: Engine; store: typeof useStore; THREE: typeof THREE };
  }
}

export function Viewport() {
  const host = useRef<HTMLDivElement>(null);
  const scene = useStore((s) => s.scene);
  const sceneId = scene?.id;

  // engine lifecycle: one per scene
  useEffect(() => {
    if (!host.current || !sceneId) return;
    const st = useStore.getState();
    const engine = new Engine(host.current, {
      onLayer: (id, patch) => {
        useStore.getState().setRuntime(id, patch);
        if (patch.error) useStore.getState().logError(`layer ${id}: ${patch.error}`);
      },
      onSelect: (sel) => useStore.getState().set({ selection: sel }),
      onFrame: (f) => {
        const prev = useStore.getState().frame;
        if (!prev || Math.abs(prev.fps - f.fps) > 1 || prev.calls !== f.calls || prev.triangles !== f.triangles)
          useStore.getState().set({ frame: f });
      },
      onLightClick: (entity) => {
        if (useStore.getState().view.chrome === "minimal" || useStore.getState().viewId === "home")
          api.haCall(sceneId, entity, "toggle").catch((e) => useStore.getState().logError(String(e)));
      },
    });
    engineRef.current = engine;
    window.__twinscape = { engine, store: useStore, THREE };
    const visible = new Set(Object.entries(st.visible).filter(([, v]) => v).map(([k]) => k));
    engine.setNight(st.night);
    engine.loadScene(st.scene!, visible).then(() => {
      engine.setHaStates(useStore.getState().haStates);
      engine.setNight(useStore.getState().night);
    });
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, [sceneId]);

  // store -> engine sync
  useEffect(
    () =>
      useStore.subscribe((s, prev) => {
        const e = engineRef.current;
        if (!e) return;
        if (s.visible !== prev.visible)
          for (const [id, v] of Object.entries(s.visible)) if (prev.visible[id] !== v) void e.setLayerVisible(id, v);
        if (s.night !== prev.night) e.setNight(s.night);
        if (s.haStates !== prev.haStates) e.setHaStates(s.haStates);
        if (s.selection !== prev.selection) e.highlight(s.selection);
        if (s.storeys !== prev.storeys || s.hiddenTypes !== prev.hiddenTypes || s.hiddenKeys !== prev.hiddenKeys)
          e.setFilter({ storeys: s.storeys ? new Set(s.storeys) : null, hiddenTypes: new Set(s.hiddenTypes),
            hiddenKeys: new Set(s.hiddenKeys.map((k) => k.split(":").slice(1).join(":"))) });
        if (s.section !== prev.section) e.setSection(s.section);
        if (s.alignByLayer !== prev.alignByLayer) e.setAlign(s.alignByLayer);
        if (s.lightOffsets !== prev.lightOffsets) e.setLightOffsets(s.lightOffsets);
        if (s.scene !== prev.scene && s.scene && prev.scene)
          for (const l of s.scene.layers) {
            const old = prev.scene.layers.find((x) => x.id === l.id);
            // transform edits AND register bakes must re-apply live; the
            // register lives in build.options, so compare both.
            if (old && (JSON.stringify(old.transform) !== JSON.stringify(l.transform) ||
                        JSON.stringify(old.build?.options?.register) !== JSON.stringify(l.build?.options?.register)))
              e.setLayerTransform(l);
          }
      }),
    [],
  );

  return <div ref={host} data-testid="viewport" className="absolute inset-0" />;
}
