import * as THREE from "three";
import type { HaState, LayerDef, LightBinding, Selection, Vec3 } from "../../types";
import { type LayerContext, type LoadedLayer } from "./types";

/** Kelvin -> linear-ish RGB (Tanner Helland's fit), good enough for a lamp tint. */
export function kelvinToColor(k: number): THREE.Color {
  const t = k / 100;
  const r = t <= 66 ? 255 : 329.698727446 * Math.pow(t - 60, -0.1332047592);
  const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * Math.pow(t - 60, -0.0755148492);
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  const c = (v: number) => Math.min(255, Math.max(0, v)) / 255;
  return new THREE.Color(c(r), c(g), c(b));
}

export function stateColor(s: HaState | undefined): THREE.Color {
  const a = s?.attributes ?? {};
  if (a.rgb_color) return new THREE.Color(a.rgb_color[0] / 255, a.rgb_color[1] / 255, a.rgb_color[2] / 255);
  if (a.color_temp_kelvin) return kelvinToColor(a.color_temp_kelvin);
  return kelvinToColor(2900);
}

export function isOn(s: HaState | undefined): boolean {
  return s?.state === "on";
}

export function brightness01(s: HaState | undefined): number {
  if (!isOn(s)) return 0;
  const b = s?.attributes.brightness;
  return b == null ? 1 : Math.max(0.05, b / 255);
}

interface Lamp {
  binding: LightBinding;
  light: THREE.PointLight;
  bulb: THREE.Mesh;
  halo: THREE.Mesh;
  world: THREE.Vector3;
  room?: string;
}

/**
 * Home Assistant lights rendered INTO the model: each bound entity becomes a
 * point light + a clickable bulb at its IFC fixture (or room centre). State
 * changes stream in from the server; the bulb is the toggle.
 */
export async function loadHaLightsLayer(ctx: LayerContext, def: LayerDef): Promise<LoadedLayer> {
  const root = new THREE.Group();
  root.name = `layer:${def.id}`;
  root.userData.layerId = def.id;
  ctx.three.add(root);
  root.visible = def.visible !== false;

  const bindings = ctx.scene.bindings?.lights ?? [];
  const anchorLayerId = ctx.scene.bindings?.layer ?? "house";
  const anchor = ctx.layer(anchorLayerId);
  const idx = anchor?.index;
  const lamps: Lamp[] = [];
  const bulbGeo = new THREE.SphereGeometry(0.05, 16, 12);
  const haloGeo = new THREE.SphereGeometry(0.16, 16, 12);
  let missing = 0;

  for (const b of bindings) {
    let local: Vec3 | null = null;
    let room: string | undefined;
    if (b.position) local = b.position;
    else if (b.fixture && idx) {
      const f = idx.lightFixtures.find((x) => x.guid === b.fixture);
      if (f?.box) {
        local = [f.box.center[0], f.box.min[1] - 0.05, f.box.center[2]];
        room = f.space ?? undefined;
      }
    } else if (b.space && idx) {
      const s = idx.spaces.find((x) => x.name === b.space);
      if (s?.box) {
        local = [s.box.center[0], s.box.max[1] - 0.35, s.box.center[2]];
        room = s.name;
      }
    }
    if (!local) {
      missing++;
      continue;
    }
    const world = new THREE.Vector3(...local);
    if (anchor) world.applyMatrix4(anchor.root.matrixWorld);
    const light = new THREE.PointLight(0xffe2b0, 0, 14, 2);
    light.visible = false;
    light.position.copy(world);
    const bulb = new THREE.Mesh(bulbGeo, new THREE.MeshBasicMaterial({ color: 0x555a66 }));
    bulb.position.copy(world);
    bulb.userData.entity = b.entity;
    const halo = new THREE.Mesh(
      haloGeo,
      new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }),
    );
    halo.position.copy(world);
    halo.userData.entity = b.entity;
    root.add(light, bulb, halo);
    lamps.push({ binding: b, light, bulb, halo, world, room });
    (lamps[lamps.length - 1] as any)._base = world.clone();
  }
  ctx.report({ phase: "ready", nodes: lamps.length, error: missing ? `${missing} binding(s) could not be placed` : undefined });

  let last: Record<string, HaState> = {};
  return {
    def,
    root,
    pickable: true,
    setVisible(v) {
      root.visible = v;
      ctx.requestRender();
    },
    setTransform() {
      /* positions are anchor-world absolute; offsets re-apply via applyLightOffsets */
    },
    applyLightOffsets(offsets) {
      for (const l of lamps) {
        const o = offsets[l.binding.entity];
        const base = (l as any)._base as THREE.Vector3 | undefined;
        if (!o) { if (base) { l.world.copy(base); } }
        else {
          if (!base) (l as any)._base = l.world.clone();
          l.world.copy((l as any)._base).add(new THREE.Vector3(...o));
        }
        l.light.position.copy(l.world);
        l.bulb.position.copy(l.world);
        l.halo.position.copy(l.world);
      }
      ctx.requestRender();
    },
    onHaStates(states, night) {
      last = states;
      for (const l of lamps) {
        const s = states[l.binding.entity];
        const k = brightness01(s);
        const col = stateColor(s);
        l.light.color.copy(col);
        // night: lamps carry the scene; day: a subtle hint only
        // physical decay (1/d^2): light pools under the fixture instead of
        // lighting the whole room evenly
        l.light.intensity = k * (night ? 16 : 8);
        // an invisible light is not compiled into shaders: only lamps that are on cost anything
        l.light.visible = k > 0;
        (l.bulb.material as THREE.MeshBasicMaterial).color.copy(k > 0 ? col : new THREE.Color(0x2b2f3a));
        const hm = l.halo.material as THREE.MeshBasicMaterial;
        hm.color.copy(col);
        hm.opacity = k > 0 ? (night ? 0.22 : 0.1) * (0.5 + k / 2) : 0;
      }
      ctx.requestRender();
    },
    identify(obj): Selection | null {
      const e = obj.userData.entity as string | undefined;
      if (!e) return null;
      const lamp = lamps.find((l) => l.binding.entity === e);
      const s = last[e];
      return { layerId: def.id, key: e, label: s?.attributes.friendly_name ?? e, kind: "light",
        point: lamp?.world.toArray() as Vec3 | undefined };
    },
    dispose() {
      ctx.three.remove(root);
      bulbGeo.dispose();
      haloGeo.dispose();
    },
  };
}

export function lampRooms(scene: { bindings?: { lights?: LightBinding[] } }): string[] {
  return (scene.bindings?.lights ?? []).map((b) => b.entity);
}
