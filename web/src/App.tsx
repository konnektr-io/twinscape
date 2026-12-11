import { useEffect, useState } from "react";
import { Home, LayoutDashboard, Moon, Sun } from "lucide-react";
import { api, subscribeHa } from "./api";
import { AlignPanel, DebugPanel, InspectorPanel, LayersPanel, LightsPanel, PipelinesPanel, ScenePanel, SectionPanel, StoreysPanel } from "./components/Panels";
import { Viewport } from "./components/Viewport";
import { Badge, Btn, cx } from "./lib/ui";
import { panelsOf, useStore } from "./store";

/** Routes: /                -> scene list
 *          /s/:scene         -> studio view
 *          /s/:scene/:view   -> a named view from the manifest (e.g. "home" for an HA iframe)
 *  ?panels=a,b  overrides the view's panel list; ?night=1 forces night lighting. */
function parseRoute(): { sceneId: string | null; viewId: string } {
  const m = location.pathname.match(/^\/s\/([^/]+)(?:\/([^/]+))?/);
  return { sceneId: m?.[1] ?? null, viewId: m?.[2] ?? "studio" };
}

export default function App() {
  const { sceneId, viewId } = parseRoute();
  if (!sceneId) return <SceneList />;
  return <SceneView sceneId={sceneId} viewId={viewId} />;
}

function SceneList() {
  const [scenes, setScenes] = useState<{ id: string; title: string; views: string[] }[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api.scenes().then(setScenes).catch((e) => setErr(String(e)));
  }, []);
  return (
    <div className="mx-auto max-w-2xl p-8">
      <h1 className="mb-1 text-2xl font-semibold text-slate-100">Twinscape</h1>
      <p className="mb-6 text-sm text-slate-400">Digital twins from IFC, USD, Gaussian splats and live Home Assistant data — in one scene.</p>
      {err && <p className="text-rose-400">{err}</p>}
      {scenes?.map((s) => (
        <div key={s.id} className="mb-3 rounded-lg border border-slate-800 bg-slate-900/60 p-4">
          <div className="text-lg text-slate-100">{s.title}</div>
          <div className="mt-2 flex gap-2">
            {(s.views.length ? s.views : ["studio"]).map((v) => (
              <a key={v} href={`/s/${s.id}/${v}`} className="rounded-md border border-slate-700 px-3 py-1 text-sm text-sky-300 hover:bg-slate-800">{v}</a>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function SceneView({ sceneId, viewId }: { sceneId: string; viewId: string }) {
  const scene = useStore((s) => s.scene);
  const view = useStore((s) => s.view);
  const night = useStore((s) => s.night);
  const dirty = useStore((s) => s.sceneDirty);
  const haLink = useStore((s) => s.haLink);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api.scene(sceneId).then((sc) => {
      const st = useStore.getState();
      st.setScene(sc, viewId);
      const q = new URLSearchParams(location.search);
      if (q.get("panels")) st.set({ view: { ...st.view, panels: q.get("panels")!.split(",") } });
      if (q.get("night")) st.set({ night: q.get("night") === "1" });
    }).catch((e) => setErr(String(e)));
  }, [sceneId, viewId]);

  // build status (freshness) — refreshed every 30 s
  useEffect(() => {
    if (!scene) return;
    const tick = () => api.layerStatus(sceneId).then((status) => useStore.getState().set({ status })).catch(() => undefined);
    tick();
    const t = setInterval(tick, 30000);
    return () => clearInterval(t);
  }, [scene?.id]);

  // live Home Assistant states
  useEffect(() => {
    if (!scene?.bindings?.lights?.length) return;
    return subscribeHa(
      sceneId,
      (states, _conn, org) => useStore.getState().set({ haStates: states, haOrg: org ?? useStore.getState().haOrg }),
      (s) => useStore.getState().set({ haStates: { ...useStore.getState().haStates, [s.entity_id]: s } }),
      (up) => useStore.getState().set({ haLink: up }),
    );
  }, [scene?.id]);

  useEffect(() => {
    const onErr = (e: ErrorEvent) => useStore.getState().logError(e.message);
    window.addEventListener("error", onErr);
    return () => window.removeEventListener("error", onErr);
  }, []);

  if (err) return <div className="p-8 text-rose-400">{err}</div>;
  if (!scene) return <div className="p-8 text-slate-400">loading scene…</div>;
  const panels = panelsOf(view);
  const minimal = view.chrome === "minimal";

  return (
    <div className="fixed inset-0 overflow-hidden bg-[#0b111d] text-slate-200">
      <div className="absolute inset-0"><Viewport /></div>

      {/* top bar */}
      <div className={cx("pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-2 p-2", minimal && "justify-end")}>
        {!minimal && (
          <div className="pointer-events-auto flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/80 px-3 py-1.5 backdrop-blur">
            <a href="/" className="text-sm font-semibold text-slate-100">Twinscape</a>
            <span className="text-sm text-slate-400">/ {scene.title}</span>
            {dirty && <Badge state="stale">unsaved</Badge>}
          </div>
        )}
        <div className="pointer-events-auto flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950/80 p-1 backdrop-blur">
          {minimal && scene.views?.studio && (
            <a href={`/s/${sceneId}/studio`} title="Open Studio"><Btn><LayoutDashboard size={12} /> Studio</Btn></a>
          )}
          {!minimal && Object.keys(scene.views ?? {}).map((v) => (
            <a key={v} href={`/s/${sceneId}/${v}`}>
              <Btn active={v === viewId}>{v === "home" ? <Home size={12} /> : <LayoutDashboard size={12} />} {scene.views![v].title ?? v}</Btn>
            </a>
          ))}
          <Btn active={night} onClick={() => useStore.getState().set({ night: !night })} title="day / night lighting" testid="night-toggle">
            {night ? <Moon size={13} /> : <Sun size={13} />}
          </Btn>
          {scene.bindings?.lights?.length ? <span className={cx("mx-1 h-2 w-2 rounded-full", haLink ? "bg-emerald-400" : "bg-rose-500")} title={haLink ? "Home Assistant live" : "Home Assistant offline"} /> : null}
        </div>
      </div>

      {minimal ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col gap-2 p-2 sm:flex-row sm:items-end">
          {panels.has("storeys") && (
            <div className="pointer-events-auto rounded-lg border border-slate-800 bg-slate-950/80 p-2 backdrop-blur"><StoreysPanel compact /></div>
          )}
          {panels.has("section") && (
            <div className="pointer-events-auto rounded-lg border border-slate-800 bg-slate-950/80 p-2 backdrop-blur"><SectionPanel compact /></div>
          )}
          {panels.has("lights") && (
            <div className="pointer-events-auto max-h-[45vh] w-full overflow-auto rounded-lg border border-slate-800 bg-slate-950/80 p-2 backdrop-blur sm:ml-auto sm:w-72">
              <LightsPanel compact />
            </div>
          )}
        </div>
      ) : (
        <>
          <aside className="absolute bottom-2 left-2 top-14 w-72 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950/85 backdrop-blur">
            {panels.has("layers") && <LayersPanel />}
            <StoreysPanel />
            {panels.has("section") && <SectionPanel />}
            <AlignPanel />
            {panels.has("scene") && <ScenePanel />}
          </aside>
          <aside className="absolute bottom-2 right-2 top-14 w-80 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950/85 backdrop-blur">
            {panels.has("inspector") && <InspectorPanel />}
            {panels.has("lights") && <LightsPanel />}
            {panels.has("pipelines") && <PipelinesPanel />}
            {panels.has("debug") && <DebugPanel />}
          </aside>
        </>
      )}
    </div>
  );
}
