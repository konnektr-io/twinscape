import { useEffect, useMemo, useState } from "react";
import * as THREE from "three";
import { Bug, Eye, EyeOff, Hammer, Lightbulb, LightbulbOff, Locate, RefreshCw, Save, ScrollText } from "lucide-react";
import { api } from "../api";
import { brightness01, isOn, stateColor } from "../engine/layers/haLights";
import { Badge, Btn, cx, fmtBytes, NumInput, Section } from "../lib/ui";
import { useStore } from "../store";
import type { BuildDiff, BuildDiffRow, IfcIndex, LayerDebug, LayerDef, PipelineRun, SceneDebug, SplatAlign, Vec3 } from "../types";
import { engineRef } from "./Viewport";

function useIndex(): IfcIndex | undefined {
  const scene = useStore((s) => s.scene);
  const runtime = useStore((s) => s.runtime);
  return useMemo(() => {
    const e = engineRef.current;
    if (!e || !scene) return undefined;
    for (const l of scene.layers) if (l.index && e.indexes.get(l.index)) return e.indexes.get(l.index);
    return undefined;
  }, [scene, runtime]);
}

// ----------------------------------------------------------------------------- Layers

export function LayersPanel() {
  const scene = useStore((s) => s.scene)!;
  const visible = useStore((s) => s.visible);
  const runtime = useStore((s) => s.runtime);
  const status = useStore((s) => s.status);
  const [open, setOpen] = useState<string | null>(null);
  const groups = useMemo(() => {
    const g = new Map<string, LayerDef[]>();
    for (const l of scene.layers) g.set(l.group ?? "Layers", [...(g.get(l.group ?? "Layers") ?? []), l]);
    return [...g];
  }, [scene]);

  return (
    <Section title="Layers" right={<Btn title="Frame visible layers" onClick={() => engineRef.current?.frameAll()}><Locate size={12} /> frame</Btn>}>
      {groups.map(([group, layers]) => (
        <div key={group} className="mb-2">
          <div className="mb-1 text-[10px] uppercase tracking-wider text-slate-500">{group}</div>
          {layers.map((l) => {
            const rt = runtime[l.id];
            const st = status[l.id];
            const on = !!visible[l.id];
            return (
              <div key={l.id} className="mb-1 rounded-md border border-slate-800 bg-slate-900/40" data-testid={`layer-${l.id}`}>
                <div className="flex items-center gap-2 px-2 py-1.5">
                  <button
                    type="button"
                    data-testid={`toggle-${l.id}`}
                    onClick={() => useStore.getState().setVisible(l.id, !on)}
                    className={cx("shrink-0", on ? "text-sky-300" : "text-slate-600")}
                    title={on ? "hide" : "show"}
                  >
                    {on ? <Eye size={15} /> : <EyeOff size={15} />}
                  </button>
                  <button type="button" className="min-w-0 flex-1 truncate text-left text-xs text-slate-200" onClick={() => setOpen(open === l.id ? null : l.id)}>
                    {l.title ?? l.id}
                  </button>
                  {rt?.phase === "ready" && on && l.kind !== "ha-lights" && (
                    <button type="button" title="frame this layer" className="text-slate-500 hover:text-sky-300" onClick={() => engineRef.current?.frameLayer(l.id)}><Locate size={13} /></button>
                  )}
                  {rt?.phase === "loading" && <Badge state="loading">{fmtBytes(rt.bytes)}</Badge>}
                  {rt?.phase === "error" && <Badge state="error">error</Badge>}
                  {st?.state && st.state !== "ok" && st.state !== "static" && <Badge state={st.state} />}
                </div>
                {open === l.id && <LayerDetail layer={l} />}
              </div>
            );
          })}
        </div>
      ))}
    </Section>
  );
}

function LayerDetail({ layer }: { layer: LayerDef }) {
  const rt = useStore((s) => s.runtime[layer.id]);
  const st = useStore((s) => s.status[layer.id]);
  const sceneId = useStore((s) => s.sceneId)!;
  const t = layer.transform ?? {};
  const patch = (k: "translation" | "rotation" | "scale", i: number, v: number) =>
    useStore.getState().patchScene((s) => {
      const L = s.layers.find((x) => x.id === layer.id)!;
      L.transform = L.transform ?? {};
      const cur = [...(L.transform[k] ?? (k === "scale" ? [1, 1, 1] : [0, 0, 0]))] as Vec3;
      cur[i] = v;
      L.transform[k] = cur;
    });
  const isSplat = layer.kind === "splat";
  const splatVisible = useStore.getState().visible[layer.id] !== false;
  const rebuild = async () => {
    try {
      const r = await api.triggerBuild(sceneId, st?.buildLayer ?? layer.id);
      useStore.getState().logError(`started ${r.job}`);
    } catch (e) {
      useStore.getState().logError(`rebuild ${layer.id}: ${e}`);
    }
  };
  return (
    <div className="space-y-2 border-t border-slate-800 px-2 py-2 text-[11px] text-slate-400">
      <div className="grid grid-cols-2 gap-x-2 gap-y-0.5">
        <span>kind</span><span className="text-slate-200">{layer.kind}</span>
        {layer.asset && <><span>asset</span><span className="truncate text-slate-200" title={layer.asset}>{layer.asset}</span></>}
        {rt?.bytes ? <><span>downloaded</span><span className="text-slate-200">{fmtBytes(rt.bytes)}</span></> : null}
        {rt?.loadMs ? <><span>load</span><span className="text-slate-200">{(rt.loadMs / 1000).toFixed(2)} s</span></> : null}
        {rt?.meshes ? <><span>meshes / tris</span><span className="text-slate-200">{rt.meshes} / {rt.triangles?.toLocaleString()}</span></> : null}
        {rt?.nodes ? <><span>identified</span><span className="text-slate-200">{rt.nodes}</span></> : null}
        {rt?.splats ? <><span>splats</span><span className="text-slate-200">{rt.splats.toLocaleString()}</span></> : null}
        {st?.state && <><span>build</span><span><Badge state={st.state} /> {st.finished?.slice(0, 16).replace("T", " ")}</span></>}
        {st?.source && <><span>source</span><span className="truncate text-slate-200" title={st.source}>{st.source}</span></>}
      </div>
      {rt?.error && <div className="rounded bg-rose-950/50 p-1.5 text-rose-300">{rt.error}</div>}
      {layer.kind !== "ha-lights" && layer.kind !== "splat" && (
        <div className="space-y-1">
          {(["translation", "rotation", "scale"] as const).map((k) => (
            <div key={k} className="flex items-center gap-1">
              <span className="w-16">{k === "rotation" ? "rot °" : k === "translation" ? "move m" : "scale"}</span>
              {[0, 1, 2].map((i) => (
                <NumInput key={i} step={k === "rotation" ? 0.5 : 0.01}
                  value={(t[k] ?? (k === "scale" ? [1, 1, 1] : [0, 0, 0]))[i]} onChange={(v) => patch(k, i, v)} />
              ))}
            </div>
          ))}
        </div>
      )}
      {isSplat && splatVisible && <AlignControls layer={layer} />}
      {(layer.build || st?.buildLayer !== layer.id) && st?.state !== "static" && (
        <Btn onClick={rebuild} title="Run this layer's pipeline as a cluster job"><Hammer size={12} /> rebuild {st?.buildLayer !== layer.id ? `(${st?.buildLayer})` : ""}</Btn>
      )}
    </div>
  );
}

// ----------------------------------------------------------------------------- Align (manual splat alignment)

/**
 * Compose the user's live delta with this layer's runtime register into one
 * register block. The engine renders root = Mdelta * BASE (scene-frame
 * delta, v0.1.18), so in XZ:  At = Au . Ab,  dt = Au . db + du
 * (Ab = manifest register, bake convention R(yaw)*diag; Au = three.js
 * rotationY(yaw_u)*diag(scale_u) in (x,z) basis [[c, s], [-s, c]]*diag.)
 * Scene-frame means each slider acts in site axes only: scale x stretches
 * site X, scale y height, yaw spins about site Y. (v0.1.14-17 rendered
 * BASE * Mdelta and the panel composed the other order -- both the
 * coupling complaints and the "bake comes out different" were that.)
 */
function composedRegister(layer: LayerDef, a: SplatAlign): any {
  const reg = (layer.build?.options?.register ?? {}) as any;
  const sxb = Number(reg.scaleX ?? reg.scale ?? 1), szb = Number(reg.scaleZ ?? reg.scale ?? 1);
  const [dx0, dz0] = (reg.translation ?? [0, 0]) as [number, number];
  const anchor = (reg.anchor ?? [-1.02, 0.34]) as [number, number];
  let Ab: readonly (readonly number[])[];
  if (Array.isArray(reg.matrix)) {
    Ab = reg.matrix.map((r: number[]) => [Number(r[0]), Number(r[1])] as const);
  } else {
    const yaw0 = Number(reg.yawDeg ?? 0), r0 = (yaw0 * Math.PI) / 180, c0 = Math.cos(r0), s0 = Math.sin(r0);
    Ab = [[c0 * sxb, -s0 * szb], [s0 * sxb, c0 * szb]] as const;
  }
  const syb = Number(reg.scaleY ?? 1);
  const sau = (a.yawDeg * Math.PI) / 180, cau = Math.cos(sau), sau_s = Math.sin(sau);
  const Au = [[cau * a.scaleX, sau_s * a.scaleZ], [-sau_s * a.scaleX, cau * a.scaleZ]] as const;
  const At = [
    [Au[0][0] * Ab[0][0] + Au[0][1] * Ab[1][0], Au[0][0] * Ab[0][1] + Au[0][1] * Ab[1][1]],
    [Au[1][0] * Ab[0][0] + Au[1][1] * Ab[1][0], Au[1][0] * Ab[0][1] + Au[1][1] * Ab[1][1]],
  ] as const;
  const d = [
    Au[0][0] * dx0 + Au[0][1] * dz0 + a.translation[0],
    Au[1][0] * dx0 + Au[1][1] * dz0 + a.translation[2],
  ];
  const sy = +((a.scaleY ?? 1) * syb).toFixed(4);
  const out: any = {
    anchor,
    matrix: At.map((row) => row.map((v) => +v.toFixed(4))),
    translation: [+d[0].toFixed(4), +d[1].toFixed(4)],
  };
  if (sy !== 1) out.scaleY = sy;
  // Y fold must match the render: live = Mdelta * Lift * Reg_b, and the
  // saved register renders as Lift * Reg_total -- the manifest lift L
  // (layer.transform.translation[1], the +1.15) sits BETWEEN them, so it
  // must be folded too: ty_total = sy_u*ty_b + ay*(1-sy_u) + dy + (sy_u-1)*L.
  const tyb = Number(reg.translationY ?? 0);
  const liftY = Number((layer.transform as any)?.translation?.[1] ?? 0);
  const ty = +(((a.scaleY ?? 1) * tyb) + (-1.7) * (1 - (a.scaleY ?? 1)) + a.translation[1]
    + ((a.scaleY ?? 1) - 1) * liftY).toFixed(4);
  if (ty !== 0) out.translationY = ty;
  return out;
}

const DEFAULT_ALIGN: SplatAlign = { translation: [0, 0, 0], yawDeg: 0, scaleX: 1, scaleY: 1, scaleZ: 1 };

/** Per-splat-layer manual alignment controls, shown inside the layer's
 * expandable detail (only while that splat is visible). Live delta on top of
 * the baked registration; "copy register JSON" hands the composed block back
 * for server-side re-baking. */
export function AlignControls({ layer }: { layer: LayerDef }) {
  const alignAll = useStore((s) => s.alignByLayer);
  const [bakeMsg, setBakeMsg] = useState<string | null>(null);
  const [baking, setBaking] = useState(false);
  const align = alignAll[layer.id] ?? DEFAULT_ALIGN;
  const set = (patch: Partial<SplatAlign>) =>
    useStore.getState().set({ alignByLayer: { ...useStore.getState().alignByLayer, [layer.id]: { ...align, ...patch } } });
  const setT = (i: number, v: number) => {
    const tr = [...align.translation] as Vec3;
    tr[i] = v;
    set({ translation: tr });
  };
  const reset = () => {
    const rest = { ...useStore.getState().alignByLayer }; delete rest[layer.id];
    useStore.getState().set({ alignByLayer: rest });
  };
  const composed = composedRegister(layer, align);
  const bake = async () => {
    setBaking(true); setBakeMsg(null);
    try {
      useStore.getState().patchScene((sc) => {
        const L = sc.layers.find((x) => x.id === layer.id)!;
        if (!L.build) (L as any).build = { recipe: "splat", source: "" };
        L.build!.options = { ...(L.build!.options ?? {}), register: composed };
      });
      const s = await api.saveScene(useStore.getState().scene!);
      useStore.getState().markSaved(s);
      const rest = { ...useStore.getState().alignByLayer }; delete rest[layer.id];
      useStore.getState().set({ alignByLayer: rest });
      setBakeMsg("baked ✓ — register saved and applied live");
    } catch (e) {
      setBakeMsg(`bake failed: ${e}`);
    } finally { setBaking(false); }
  };
  const dirty = align.translation.some((v) => v !== 0) || align.yawDeg !== 0 || align.scaleX !== 1 || (align.scaleY ?? 1) !== 1 || align.scaleZ !== 1;
  const slider = (label: string, value: number, min: number, max: number, step: number, fmt: (v: number) => string,
                  onChange: (v: number) => void, testid: string) => (
    <div className="flex items-center gap-1" data-testid={testid}>
      <span className="w-20 shrink-0">{label}</span>
      <input type="range" className="min-w-0 flex-1" min={min} max={max} step={step} value={value}
        onChange={(e) => onChange(Number(e.target.value))} />
      <span className="w-14 text-right tabular-nums text-slate-300">{fmt(value)}</span>
    </div>
  );
  return (
    <div className="space-y-1.5 border-t border-slate-800 pt-2 text-[11px] text-slate-400" data-testid={`align-${layer.id}`}>
      <div className="text-slate-500">align this splat (live, about the column anchor, in site axes: scale x = east-west, scale z = north-south, scale y = height) — dial it in, then “bake register” saves it permanently and re-registers live.</div>
      {slider("move x (m)", align.translation[0], -5, 5, 0.05, (v) => v.toFixed(2), (v) => setT(0, v), `align-${layer.id}-x`)}
      {slider("move z (m)", align.translation[2], -5, 5, 0.05, (v) => v.toFixed(2), (v) => setT(2, v), `align-${layer.id}-z`)}
      {slider("height y (m)", align.translation[1], -1.5, 1.5, 0.05, (v) => v.toFixed(2), (v) => setT(1, v), `align-${layer.id}-y`)}
      {slider("yaw (°)", align.yawDeg, -25, 25, 0.25, (v) => `${v > 0 ? "+" : ""}${v.toFixed(2)}`, (v) => set({ yawDeg: v }), `align-${layer.id}-yaw`)}
      {slider("scale x", align.scaleX, 0.5, 2.2, 0.005, (v) => v.toFixed(3), (v) => set({ scaleX: v }), `align-${layer.id}-sx`)}
      {slider("scale y (vert)", align.scaleY ?? 1, 0.5, 2.2, 0.005, (v) => v.toFixed(3), (v) => set({ scaleY: v }), `align-${layer.id}-sy`)}
      {slider("scale z", align.scaleZ, 0.4, 1.8, 0.005, (v) => v.toFixed(3), (v) => set({ scaleZ: v }), `align-${layer.id}-sz`)}
      <div className="flex flex-wrap gap-1 pt-0.5">
        <Btn onClick={reset} disabled={!dirty} testid={`align-${layer.id}-reset`}><RefreshCw size={12} /> reset</Btn>
        <Btn onClick={bake} disabled={!dirty || baking} testid={`align-${layer.id}-bake`} title="Save the composed register into the scene manifest (no copy-paste)">
          <Save size={12} /> {baking ? "baking…" : "bake register"}
        </Btn>
      </div>
      <pre className="max-h-28 overflow-auto rounded bg-black/50 p-1.5 text-[10px] leading-snug text-slate-300" data-testid={`align-${layer.id}-composed`}>{JSON.stringify(composed, null, 1)}</pre>
      {bakeMsg && <div className="text-[11px] text-slate-300" data-testid={`align-${layer.id}-bake-msg`}>{bakeMsg}</div>}
    </div>
  );
}

// ----------------------------------------------------------------------------- Storeys

export function StoreysPanel({ compact }: { compact?: boolean }) {
  const idx = useIndex();
  const storeys = useStore((s) => s.storeys);
  const scene = useStore((s) => s.scene);
  const hidden = new Set(scene?.layers.flatMap((l) => l.hide?.storeys ?? []));
  const list = (idx?.storeys ?? []).filter((s) => !hidden.has(s.name));
  if (!list.length) return null;
  const pick = (name: string | null) => useStore.getState().set({ storeys: name ? [name] : null });
  const body = (
    <div className="flex flex-wrap gap-1">
      <Btn active={!storeys} onClick={() => pick(null)} testid="storey-all">All</Btn>
      {list.map((s) => (
        <Btn key={s.guid} active={storeys?.[0] === s.name} onClick={() => pick(s.name)} testid={`storey-${s.name}`}>
          {s.name.replace(/^[AS]_/, "")}
        </Btn>
      ))}
    </div>
  );
  return compact ? body : <Section title="Storeys">{body}<CategoryFilter /></Section>;
}

/** Section/clip views: predefined per-floor height bands from the manifest
 * plus a free-form box. Distinct from the storey filter above (which hides
 * whole IFC elements by anchor storey): a clip CUTS geometry at the box,
 * including columns/beams anchored elsewhere, and it works on splats too. */
export function SectionPanel({ compact }: { compact?: boolean }) {
  const scene = useStore((s) => s.scene);
  const section = useStore((s) => s.section);
  const set = (box: any) => useStore.getState().set({ section: box });
  if (!scene) return null;
  const levels = scene.levels ?? [];
  const isLevel = (y: [number, number]) =>
    section?.min?.[1] === y[0] && section?.max?.[1] === y[1] &&
    section?.min?.[0] == null && section?.max?.[0] == null &&
    section?.min?.[2] == null && section?.max?.[2] == null;
  const num = (v: any, d: number) => (v == null || v === "Infinity" || v === "-Infinity" ? d : Number(v));
  const curMin = [num(section?.min?.[0], -999), num(section?.min?.[1], -999), num(section?.min?.[2], -999)];
  const curMax = [num(section?.max?.[0], 999), num(section?.max?.[1], 999), num(section?.max?.[2], 999)];
  const setAxis = (side: "min" | "max", axis: number, val: number) => {
    const next: any = { min: section?.min ? [...section.min] : [null, null, null],
                        max: section?.max ? [...section.max] : [null, null, null] };
    next[side][axis] = (val <= -900 || val >= 900) ? null : val;
    set(next);
  };
  const clear = () => set(null);
  const body = (
    <div className="space-y-2" data-testid="section-panel">
      <div className="flex flex-wrap gap-1">
        <Btn active={!section} onClick={clear} testid="section-off">Off</Btn>
        {levels.map((l) => (
          <Btn key={l.storey ?? l.title} active={isLevel(l.y)}
            onClick={() => set({ min: [null, l.y[0], null], max: [null, l.y[1], null] })}
            testid={`section-level-${(l.storey ?? l.title ?? "").replace(/[^A-Za-z0-9]+/g, "-")}`}>
            {l.title ?? (l.storey ?? "").replace(/^[AS]_/, "")}
          </Btn>
        ))}
      </div>
      <div className="text-[10px] text-slate-500">free box (site frame, m) — empty = unbounded</div>
      {(["x", "y", "z"] as const).map((axis, i) => (
        <div key={axis} className="flex items-center gap-1 text-[11px]">
          <span className="w-3 uppercase text-slate-500">{axis}</span>
          <span className="text-slate-500">≥</span>
          <input type="number" step="0.1" placeholder="−∞" defaultValue={curMin[i] <= -900 ? "" : curMin[i]}
            onChange={(e) => setAxis("min", i, e.target.value === "" ? -999 : Number(e.target.value))}
            className="w-16 rounded border border-slate-700 bg-slate-950 px-1 py-0.5 text-right tabular-nums" data-testid={`section-min-${axis}`} />
          <span className="text-slate-500">≤</span>
          <input type="number" step="0.1" placeholder="+∞" defaultValue={curMax[i] >= 900 ? "" : curMax[i]}
            onChange={(e) => setAxis("max", i, e.target.value === "" ? 999 : Number(e.target.value))}
            className="w-16 rounded border border-slate-700 bg-slate-950 px-1 py-0.5 text-right tabular-nums" data-testid={`section-max-${axis}`} />
        </div>
      ))}
      {section && <Btn onClick={clear} testid="section-clear">clear section</Btn>}
    </div>
  );
  return compact ? body : <Section title="Section">{body}</Section>;
}

/** IFC classes with counts; click to hide/show a whole category (roofs, ducts, ...). */
function CategoryFilter() {
  const idx = useIndex();
  const hidden = useStore((s) => s.hiddenTypes);
  const [open, setOpen] = useState(false);
  if (!idx) return null;
  const types = Object.entries(idx.counts.byType).filter(([t]) => !["IfcDistributionPort", "IfcSpace", "IfcAnnotation"].includes(t));
  const flip = (t: string) =>
    useStore.getState().set({ hiddenTypes: hidden.includes(t) ? hidden.filter((x) => x !== t) : [...hidden, t] });
  return (
    <div className="mt-2">
      <button type="button" className="text-[11px] text-slate-400 hover:text-slate-200" onClick={() => setOpen(!open)}>
        {open ? "▾" : "▸"} categories {hidden.length ? `(${hidden.length} hidden)` : ""}
      </button>
      {open && (
        <div className="mt-1 flex flex-wrap gap-1">
          {types.map(([t, n]) => (
            <Btn key={t} active={!hidden.includes(t)} onClick={() => flip(t)} testid={`type-${t}`}>
              {t.replace(/^Ifc/, "")} <span className="text-slate-500">{n}</span>
            </Btn>
          ))}
        </div>
      )}
    </div>
  );
}

// ----------------------------------------------------------------------------- Inspector

export function InspectorPanel() {
  const sel = useStore((s) => s.selection);
  const idx = useIndex();
  const scene = useStore((s) => s.scene)!;
  const haStates = useStore((s) => s.haStates);
  // Hooks must run before the early return, or the panel crashes (#310) when
  // the first object is selected in a fresh session.
  const hiddenKeys = useStore((s) => s.hiddenKeys);
  if (!sel) return <Section title="Inspector"><p className="text-xs text-slate-500">Click something in the model.</p></Section>;
  const el = sel.kind === "ifc" ? idx?.elements[sel.key] : undefined;
  const space = sel.kind === "ifc" && !el ? idx?.spaces.find((s) => s.guid === sel.key) : undefined;
  const binding = scene.bindings?.lights?.find((b) => b.entity === sel.key || b.fixture === sel.key);
  const hideId = `${sel.layerId}:${sel.key}`;
  const isHidden = hiddenKeys.includes(hideId);
  const toggleHide = () => {
    const st = useStore.getState();
    st.set({ hiddenKeys: isHidden ? hiddenKeys.filter((k) => k !== hideId) : [...hiddenKeys, hideId] });
  };
  return (
    <Section title="Inspector" right={<Btn onClick={() => useStore.getState().set({ selection: null })}>clear</Btn>}>
      <div className="space-y-1 text-xs" data-testid="inspector">
        <div className="text-sm font-medium text-slate-100">{sel.label}</div>
        <Row k="layer" v={sel.layerId} />
        <Row k={sel.kind === "usd" ? "prim" : sel.kind === "light" ? "entity" : "GlobalId"} v={sel.key} mono />
        {el && <><Row k="class" v={el.type + (el.predefinedType ? ` · ${el.predefinedType}` : "")} /><Row k="storey" v={el.storey} /><Row k="room" v={el.space} /></>}
        {space && <><Row k="class" v="IfcSpace" /><Row k="storey" v={space.storey} /><Row k="area" v={space.area ? `${space.area} m²` : null} /></>}
        {binding && (
          <div className="mt-2 rounded border border-amber-700/40 bg-amber-950/20 p-1.5">
            <div className="text-[11px] text-amber-200">bound to {binding.entity} {binding.confidence === "suggested" && "(suggested)"}</div>
            <LightRow entity={binding.entity} state={haStates[binding.entity]} />
          </div>
        )}
        <div className="mt-1 flex gap-1">
          {sel.point && (
            <Btn onClick={() => engineRef.current?.focusPoint(new THREE.Vector3(...sel.point!), 2.5)}><Locate size={12} /> focus</Btn>
          )}
          <Btn active={isHidden} onClick={toggleHide} testid="inspector-hide">{isHidden ? "show object" : "hide object"}</Btn>
        </div>
        {!!hiddenKeys.length && (
          <div className="mt-1 text-[11px] text-slate-500">{hiddenKeys.length} object(s) hidden
            <Btn className="ml-1" onClick={() => useStore.getState().set({ hiddenKeys: [] })} testid="inspector-unhide-all">show all</Btn>
          </div>
        )}
        {el?.psets && <Psets psets={el.psets} />}
      </div>
    </Section>
  );
}

function Row({ k, v, mono }: { k: string; v: string | null | undefined; mono?: boolean }) {
  if (v == null || v === "") return null;
  return (
    <div className="flex gap-2">
      <span className="w-16 shrink-0 text-slate-500">{k}</span>
      <span className={cx("min-w-0 break-all text-slate-200", mono && "font-mono text-[11px]")}>{v}</span>
    </div>
  );
}

function Psets({ psets }: { psets: Record<string, Record<string, unknown>> }) {
  const [open, setOpen] = useState<string | null>(Object.keys(psets).find((k) => k.includes("Electrical")) ?? null);
  return (
    <div className="mt-2 space-y-1">
      {Object.entries(psets).map(([name, props]) => (
        <div key={name} className="rounded border border-slate-800">
          <button type="button" className="w-full px-1.5 py-1 text-left text-[11px] text-slate-300" onClick={() => setOpen(open === name ? null : name)}>
            {name} <span className="text-slate-600">({Object.keys(props).length})</span>
          </button>
          {open === name && (
            <div className="border-t border-slate-800 px-1.5 py-1">
              {Object.entries(props).map(([k, v]) => <Row key={k} k={k} v={typeof v === "object" ? JSON.stringify(v) : String(v)} />)}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

// ----------------------------------------------------------------------------- Lights (Home Assistant)

export function LightRow({ entity, state, room }: { entity: string; state?: { state: string; attributes: any } ; room?: string }) {
  const sceneId = useStore((s) => s.sceneId)!;
  const offsets = useStore((s) => s.lightOffsets);
  const [open, setOpen] = useState(false);
  const on = isOn(state as any);
  const col = stateColor(state as any);
  const call = (service: "toggle") => api.haCall(sceneId, entity, service).catch((e) => useStore.getState().logError(String(e)));
  const off = (offsets[entity] ?? [0, 0, 0]) as Vec3;
  const dirty = off.some((v) => v !== 0);
  const setOff = (i: number, v: number) => {
    const next = [...off] as Vec3; next[i] = v;
    useStore.getState().set({ lightOffsets: { ...useStore.getState().lightOffsets, [entity]: next } });
  };
  const pin = () => {
    // Fold the live offset into the binding position in the manifest.
    // Positioned bindings: offset applies directly. Fixture/space bindings:
    // pinning materialises an explicit position (current world point converted
    // back through the anchor layer transform by the engine's world point).
    useStore.getState().patchScene((s) => {
      const b = s.bindings?.lights?.find((x) => x.entity === entity);
      if (!b) return;
      if (b.position) {
        b.position = [b.position[0] + off[0], b.position[1] + off[1], b.position[2] + off[2]];
      } else {
        // Resolve world point via the engine's rendered lamp, then invert the
        // anchor: binding positions live in the anchor layer's local frame.
        const e: any = engineRef.current;
        let world: any = null;
        e?.scene?.traverse?.((o: any) => { if (o?.userData?.entity === entity && o.isMesh) world = o.position; });
        const anchorId = s.bindings?.layer ?? "house";
        const anchorLayer: any = e?.layers?.get?.(anchorId);
        if (world && anchorLayer) {
          const inv = anchorLayer.root.matrixWorld.clone().invert();
          const local = world.clone().applyMatrix4(inv);
          b.position = [+local.x.toFixed(3), +local.y.toFixed(3), +local.z.toFixed(3)];
          delete b.fixture; delete b.space;
        } else return;
      }
    });
    const rest = { ...useStore.getState().lightOffsets }; delete rest[entity];
    useStore.getState().set({ lightOffsets: rest });
  };
  return (
    <div className="rounded-md border border-slate-800 bg-slate-900/50" data-testid={`light-wrap-${entity}`}>
      <button
        type="button"
        data-testid={`light-${entity}`}
        onClick={() => call("toggle")}
        className={cx("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
          on ? "border-amber-500/50 bg-amber-500/10 text-amber-100 border" : "text-slate-300 hover:bg-slate-800")}
      >
        {on ? <Lightbulb size={14} style={{ color: `#${col.getHexString()}` }} /> : <LightbulbOff size={14} className="text-slate-600" />}
        <span className="min-w-0 flex-1 truncate">{state?.attributes?.friendly_name ?? entity}</span>
        {dirty && <span className="text-[10px] text-amber-300" title="position nudged (not yet pinned)">moved</span>}
        {room && <span className="truncate text-[10px] text-slate-500">{room}</span>}
        {on && state?.attributes?.brightness != null && <span className="text-[10px] tabular-nums text-amber-300/80">{Math.round(brightness01(state as any) * 100)}%</span>}
        {!state && <span className="text-[10px] text-rose-400">?</span>}
        <span role="button" title="nudge position" data-testid={`light-nudge-toggle-${entity}`}
          onClick={(e) => { e.stopPropagation(); setOpen(!open); }}
          className="shrink-0 rounded px-1 text-slate-500 hover:text-slate-200">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="space-y-1 px-2 pb-2 text-[11px] text-slate-400" data-testid={`light-nudge-${entity}`}>
          <p className="text-slate-500">Offset in site frame (m). Live preview; “pin” writes it into the binding.</p>
          {([["x", 0], ["y", 1], ["z", 2]] as const).map(([label, i]) => (
            <div key={label} className="flex items-center gap-1">
              <span className="w-3 uppercase text-slate-500">{label}</span>
              <input type="range" className="min-w-0 flex-1" min={-3} max={3} step={0.05} value={off[i]}
                onChange={(e) => setOff(i, Number(e.target.value))} />
              <input type="number" step="0.05" value={off[i]}
                onChange={(e) => setOff(i, parseFloat(e.target.value) || 0)}
                className="w-16 rounded border border-slate-700 bg-slate-950 px-1 py-0.5 text-right tabular-nums" />
            </div>
          ))}
          <div className="flex gap-1">
            <Btn active={dirty} disabled={!dirty} onClick={pin} testid={`light-pin-${entity}`}>pin position</Btn>
            <Btn disabled={!dirty} onClick={() => { const r = { ...useStore.getState().lightOffsets }; delete r[entity]; useStore.getState().set({ lightOffsets: r }); }} testid={`light-unpin-${entity}`}>reset</Btn>
          </div>
        </div>
      )}
    </div>
  );
}

export function LightsPanel({ compact }: { compact?: boolean }) {
  const scene = useStore((s) => s.scene)!;
  const haStates = useStore((s) => s.haStates);
  const haLink = useStore((s) => s.haLink);
  const haOrg = useStore((s) => s.haOrg);
  const night = useStore((s) => s.night);
  const idx = useIndex();

  // Grouping mirrors the HA dashboard: areas (in HA order), under floors
  // (in HA order) when known. The IFC room is only a fallback label for the
  // row itself; entities HA does not place go to "Unassigned" rather than
  // being silently filed under a guessed room.
  const groups = useMemo(() => {
    const rows = (scene.bindings?.lights ?? []).map((b) => {
      const areaId = haOrg?.entityArea?.[b.entity] ?? null;
      const area = areaId ? haOrg?.areas[areaId] : undefined;
      const floorId = area?.floor_id ?? null;
      const ifcRoom = b.space ?? idx?.lightFixtures.find((f) => f.guid === b.fixture)?.space ?? undefined;
      return {
        b,
        areaId,
        areaName: area?.name ?? null,
        floorId,
        floorName: floorId ? haOrg?.floors[floorId]?.name ?? floorId : null,
        room: ifcRoom ?? area?.name ?? "",
      };
    });
    const floorOrder = new Map<string, number>();
    [...(haOrg?.floors ? Object.entries(haOrg.floors) : [])].forEach(([id], i) => floorOrder.set(id, i));
    const areaOrder = new Map<string, number>();
    [...(haOrg?.areas ? Object.keys(haOrg.areas) : [])].forEach((id, i) => areaOrder.set(id, i));
    const by = new Map<string, typeof rows>();
    for (const r of rows) {
      const key = r.areaId ?? "__unassigned__";
      by.set(key, [...(by.get(key) ?? []), r]);
    }
    const sorted = [...by.entries()].map(([key, items]) => {
      const first = items[0];
      return {
        key,
        title: first.areaName ?? "Unassigned",
        floorId: first.floorId,
        floorName: first.floorName,
        items: items.sort((a, z) => (haStates[a.b.entity] ? 0 : 1) - (haStates[z.b.entity] ? 0 : 1) ||
                                      a.b.entity.localeCompare(z.b.entity)),
      };
    }).sort((a, z) => {
      if (a.key === "__unassigned__") return 1;
      if (z.key === "__unassigned__") return -1;
      const fa = floorOrder.get(a.floorId ?? "") ?? 99, fz = floorOrder.get(z.floorId ?? "") ?? 99;
      if (fa !== fz) return fa - fz;
      return (areaOrder.get(a.key) ?? 99) - (areaOrder.get(z.key) ?? 99);
    });
    return sorted;
  }, [scene, haOrg, idx]);

  const onCount = (scene.bindings?.lights ?? []).filter((b) => isOn(haStates[b.entity])).length;
  const body = (
    <div className="space-y-2" data-testid="lights-panel">
      {groups.map((g) => (
        <div key={g.key} data-testid={`light-group-${g.key}`}>
          <div className="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
            {g.floorName ? `${g.floorName} · ` : ""}{g.title}
            <span className="ml-1 text-slate-600">({g.items.filter((r) => isOn(haStates[r.b.entity])).length}/{g.items.length} on)</span>
          </div>
          <div className="space-y-1">
            {g.items.map(({ b, room }) => <LightRow key={b.entity} entity={b.entity} state={haStates[b.entity]} room={room} />)}
          </div>
        </div>
      ))}
      {!groups.length && <p className="text-xs text-slate-500">No lights bound in this scene.</p>}
    </div>
  );
  if (compact) return body;
  return (
    <Section
      title={<span className="flex items-center gap-2">Lights <Badge state={haLink ? "ok" : "error"}>{haLink ? `${onCount} on` : "offline"}</Badge></span>}
      right={<Btn active={night} onClick={() => useStore.getState().set({ night: !night })} testid="night">{night ? "night" : "day"}</Btn>}
    >
      {body}
    </Section>
  );
}

// ----------------------------------------------------------------------------- Pipelines

export function PipelinesPanel() {
  const sceneId = useStore((s) => s.sceneId)!;
  const status = useStore((s) => s.status);
  const scene = useStore((s) => s.scene)!;
  const [runs, setRuns] = useState<{ enabled: boolean; error?: string; runs: PipelineRun[] } | null>(null);
  const [logs, setLogs] = useState<{ name: string; text: string } | null>(null);
  useEffect(() => {
    let alive = true;
    const tick = () => api.runs(sceneId).then((r) => alive && setRuns(r)).catch(() => undefined);
    tick();
    const t = setInterval(tick, 4000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [sceneId]);
  useEffect(() => {
    if (!logs) return;
    const t = setInterval(() => api.runLogs(logs.name).then((text) => setLogs((l) => (l && l.name === logs.name ? { ...l, text } : l))), 3000);
    return () => clearInterval(t);
  }, [logs?.name]);
  const buildable = scene.layers.filter((l) => l.build);
  return (
    <Section title="Pipelines" right={runs && !runs.enabled ? <Badge state="idle">jobs off</Badge> : undefined}>
      <div className="space-y-1">
        {buildable.map((l) => {
          const st = status[l.id];
          return (
            <div key={l.id} className="flex items-center gap-2 text-xs">
              <span className="min-w-0 flex-1 truncate text-slate-300" title={l.build!.source}>{l.title ?? l.id}</span>
              <span className="text-[10px] text-slate-500">{l.build!.recipe}</span>
              {st?.state && <Badge state={st.state} />}
              <Btn disabled={!runs?.enabled} title={runs?.enabled ? "rebuild" : runs?.error ?? "pipelines disabled"}
                onClick={() => api.triggerBuild(sceneId, l.id).then(() => api.runs(sceneId).then(setRuns)).catch((e) => useStore.getState().logError(String(e)))}>
                <Hammer size={12} />
              </Btn>
            </div>
          );
        })}
      </div>
      {runs?.error && <p className="mt-2 text-[11px] text-slate-500">{runs.error}</p>}
      {!!runs?.runs.length && (
        <div className="mt-3 space-y-1">
          <div className="text-[10px] uppercase tracking-wider text-slate-500">recent runs</div>
          {runs.runs.slice(0, 8).map((r) => (
            <div key={r.name} className="flex items-center gap-2 text-[11px]">
              <Badge state={r.state} />
              <span className="min-w-0 flex-1 truncate text-slate-300">{r.layer}</span>
              <span className="text-slate-500">{r.started?.slice(11, 16)}</span>
              <Btn onClick={() => api.runLogs(r.name).then((text) => setLogs({ name: r.name, text }))}><ScrollText size={12} /></Btn>
            </div>
          ))}
        </div>
      )}
      {logs && (
        <pre className="mt-2 max-h-64 overflow-auto rounded bg-black/60 p-2 text-[10px] leading-snug text-slate-300" data-testid="job-logs">
          {logs.text || "(empty)"}
        </pre>
      )}
    </Section>
  );
}

// ----------------------------------------------------------------------------- Debug

export function DebugPanel() {
  const frame = useStore((s) => s.frame);
  const runtime = useStore((s) => s.runtime);
  const errors = useStore((s) => s.errors);
  const sceneId = useStore((s) => s.sceneId)!;
  const [opts, setOpts] = useState({ boxes: false, axes: false, wireframe: false });
  const [srv, setSrv] = useState<Record<string, any> | null>(null);
  const [dbg, setDbg] = useState<SceneDebug | null>(null);
  useEffect(() => {
    api.status().then(setSrv).catch(() => undefined);
  }, []);
  useEffect(() => {
    let alive = true;
    const tick = () => api.debugScene(sceneId).then((d) => alive && setDbg(d)).catch(() => undefined);
    tick();
    const t = setInterval(tick, 5000);
    return () => { alive = false; clearInterval(t); };
  }, [sceneId]);
  const toggle = (k: keyof typeof opts) => {
    const n = { ...opts, [k]: !opts[k] };
    setOpts(n);
    engineRef.current?.setDebug(n);
  };
  return (
    <Section title={<span className="flex items-center gap-1"><Bug size={12} /> Debug</span>}>
      <div className="grid grid-cols-3 gap-1 text-[11px] tabular-nums" data-testid="debug-stats">
        <Stat k="fps" v={frame?.fps} /><Stat k="draws" v={frame?.calls} /><Stat k="tris" v={frame?.triangles?.toLocaleString()} />
        <Stat k="geoms" v={frame?.geometries} /><Stat k="textures" v={frame?.textures} /><Stat k="frame ms" v={frame?.frameMs?.toFixed(1)} />
      </div>
      <div className="mt-2 flex flex-wrap gap-1">
        <Btn active={opts.boxes} onClick={() => toggle("boxes")}>bounds</Btn>
        <Btn active={opts.axes} onClick={() => toggle("axes")}>axes + grid</Btn>
        <Btn active={opts.wireframe} onClick={() => toggle("wireframe")}>wireframe</Btn>
        <Btn onClick={() => console.log(engineRef.current?.inspect())} title="dump engine state to the console">dump</Btn>
      </div>
      <table className="mt-2 w-full text-[11px]">
        <thead><tr className="text-left text-slate-500"><th>layer</th><th>state</th><th className="text-right">size</th><th className="text-right">load</th></tr></thead>
        <tbody>
          {Object.entries(runtime).map(([id, r]) => (
            <tr key={id} className="text-slate-300">
              <td className="truncate pr-1">{id}</td><td><Badge state={r.phase} /></td>
              <td className="text-right">{fmtBytes(r.bytes)}</td><td className="text-right">{r.loadMs ? `${(r.loadMs / 1000).toFixed(1)}s` : "–"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {srv && (
        <div className="mt-2 space-y-0.5 text-[11px] text-slate-400">
          <div>server v{srv.version} · HA {srv.homeAssistant?.connected ? "connected" : `down ${srv.homeAssistant?.error ?? ""}`} ({srv.homeAssistant?.entities} entities)</div>
          <div>pipelines {srv.pipelines?.enabled ? `on (${srv.pipelines.namespace})` : `off — ${srv.pipelines?.error ?? "no image"}`}</div>
        </div>
      )}
      <BuildProvenance dbg={dbg} />
      {!!errors.length && (
        <pre className="mt-2 max-h-40 overflow-auto rounded bg-black/50 p-1.5 text-[10px] text-rose-300" data-testid="error-log">{errors.join("\n")}</pre>
      )}
    </Section>
  );
}

function deltaText(d: number | null): string {
  if (d == null) return "";
  return `${d > 0 ? "+" : ""}${d.toLocaleString()}`;
}

function deltaClass(d: number | null): string {
  if (d == null) return "text-slate-500";
  return d > 0 ? "text-rose-300" : d < 0 ? "text-sky-300" : "text-slate-500";
}

function pair(s: { before: number | null; after: number | null; delta: number | null }): string {
  const f = (v: number | null) => (v == null ? "—" : v.toLocaleString());
  return `${f(s.before)}→${f(s.after)}`;
}

function DiffTable({ diff }: { diff: BuildDiff }) {
  return (
    <table className="mt-1 w-full text-[10px]">
      <thead className="text-left text-slate-500">
        <tr>
          <th className="py-0.5 pr-1 font-normal">output</th>
          <th className="py-0.5 pr-1 text-right font-normal">size before→after</th>
          <th className="py-0.5 pr-1 text-right font-normal">tris</th>
          <th className="py-0.5 pr-1 text-right font-normal">tex</th>
          <th className="py-0.5 text-right font-normal">meshes</th>
        </tr>
      </thead>
      <tbody>
        {diff.outputs.map((r: BuildDiffRow) => (
          <tr key={r.output} className="text-slate-300">
            <td className="truncate py-0.5 pr-1">{r.output}</td>
            <td className="py-0.5 pr-1 text-right">
              {pair(r.bytes)} <span className={deltaClass(r.bytes.delta)}>{deltaText(r.bytes.delta)}</span>
            </td>
            <td className="py-0.5 pr-1 text-right">
              {pair(r.triangles)} <span className={deltaClass(r.triangles.delta)}>{deltaText(r.triangles.delta)}</span>
            </td>
            <td className="py-0.5 pr-1 text-right">
              {pair(r.textures)} <span className={deltaClass(r.textures.delta)}>{deltaText(r.textures.delta)}</span>
            </td>
            <td className="py-0.5 text-right">
              {pair(r.meshes)} <span className={deltaClass(r.meshes.delta)}>{deltaText(r.meshes.delta)}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function BuildLayer({ l }: { l: LayerDebug }) {
  const b = l.build;
  const last = l.lastRun;
  const when = (iso: string | null) => (iso ? iso.slice(0, 19).replace("T", " ") : "—");
  return (
    <div className="rounded border border-slate-800 bg-slate-900/40 p-2" data-testid={`debug-build-${l.id}`}>
      <div className="flex items-center gap-2">
        <span className="text-xs text-slate-200">{l.id}</span>
        {b ? <Badge state={b.status} /> : <Badge state="idle">never built</Badge>}
        {l.stale && <Badge state="stale">source changed</Badge>}
        {b?.seconds != null && <span className="text-[10px] text-slate-500">{b.seconds}s · {b.recipe}</span>}
      </div>
      {b?.error && <div className="mt-1 text-[10px] text-rose-300">{b.error}</div>}
      {l.sourceError && <div className="mt-1 text-[10px] text-amber-300">{l.sourceError}</div>}
      <div className="mt-1 grid grid-cols-2 gap-x-2 gap-y-0.5 text-[10px] text-slate-400">
        <span>built source <span className="text-slate-300">{(b?.sourceHead?.etag ?? "—").slice(0, 12)}</span></span>
        <span>current source <span className="text-slate-300">{(l.sourceNow?.etag ?? "—").slice(0, 12)}</span></span>
        <span>last run <span className="text-slate-300">{last ? `${last.state} · ${when(last.finished ?? last.started)}` : "—"}</span></span>
        <span>finished <span className="text-slate-300">{when(b?.finished ?? null)}</span></span>
      </div>
      {b?.diff ? (
        <DiffTable diff={b.diff} />
      ) : b ? (
        <div className="mt-1 text-[10px] text-slate-500">first build — no previous manifest to diff against</div>
      ) : null}
    </div>
  );
}

function BuildProvenance({ dbg }: { dbg: SceneDebug | null }) {
  if (!dbg) return <div className="mt-2 text-[11px] text-slate-500">loading build provenance…</div>;
  const layers = Object.values(dbg.layers);
  if (!dbg.pipelines.enabled) {
    return (
      <div className="mt-2 rounded border border-amber-700/40 bg-amber-950/20 p-2 text-[11px] text-amber-200" data-testid="debug-empty">
        <div className="font-medium">Pipelines off — nothing has built</div>
        <div className="mt-1 text-amber-100/70">{dbg.pipelines.error ?? "no cluster access, job image or secrets configured"}</div>
        <div className="mt-1 text-amber-100/50">A build runs as a Kubernetes Job (same image, `tsp build`); the web pod only triggers it. Set TWINSCAPE_IMAGE and the job secrets to enable builds.</div>
      </div>
    );
  }
  if (!layers.some((l) => l.build)) {
    return (
      <div className="mt-2 rounded border border-slate-800 bg-slate-900/40 p-2 text-[11px] text-slate-400" data-testid="debug-empty">
        Nothing has run yet — no layer build manifest. Rebuild a layer (Layers → rebuild, or Pipelines → hammer) to produce one.
      </div>
    );
  }
  return (
    <div className="mt-2 space-y-2">
      <div className="text-[10px] uppercase tracking-wider text-slate-500">build provenance · diff vs previous build</div>
      {layers.map((l) => <BuildLayer key={l.id} l={l} />)}
    </div>
  );
}

function Stat({ k, v }: { k: string; v: unknown }) {
  return (
    <div className="rounded border border-slate-800 px-1.5 py-1">
      <div className="text-[9px] uppercase text-slate-500">{k}</div>
      <div className="text-slate-200">{v == null ? "–" : String(v)}</div>
    </div>
  );
}

// ----------------------------------------------------------------------------- Scene (manifest)

export function ScenePanel() {
  const scene = useStore((s) => s.scene)!;
  const dirty = useStore((s) => s.sceneDirty);
  const [msg, setMsg] = useState<string | null>(null);
  const save = async () => {
    try {
      const s = await api.saveScene(scene);
      useStore.getState().markSaved(s);
      setMsg("saved ✓ (previous version kept in history/)");
    } catch (e) {
      setMsg(String(e));
    }
  };
  const reload = async () => {
    const s = await api.scene(scene.id);
    useStore.getState().markSaved(s);
    location.reload();
  };
  return (
    <Section title="Scene manifest" right={
      <span className="flex gap-1">
        <Btn onClick={reload} title="discard local edits"><RefreshCw size={12} /></Btn>
        <Btn active={dirty} disabled={!dirty} onClick={save} testid="save-scene"><Save size={12} /> save</Btn>
      </span>}>
      {msg && <p className="mb-1 text-[11px] text-slate-400">{msg}</p>}
      <p className="mb-1 text-[11px] text-slate-500">The scene is one YAML file in object storage. Layer transforms edited above land here; save writes it back.</p>
      <pre className="max-h-72 overflow-auto rounded bg-black/50 p-2 text-[10px] leading-snug text-slate-300">{JSON.stringify(scene, null, 1)}</pre>
    </Section>
  );
}
