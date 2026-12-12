import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import type { HaState, IfcIndex, LayerDef, LayerRuntime, SceneDef, Selection } from "../types";
import { loadGltfLayer } from "./layers/gltf";
import { loadHaLightsLayer } from "./layers/haLights";
import type { Filter, LayerContext, LayerFactory, LoadedLayer } from "./layers/types";
import { sectionToPlanes } from "./section";

/** Layer kinds -> loaders. New formats plug in here (and only here). */
export const LAYER_KINDS: Record<string, LayerFactory> = {
  gltf: loadGltfLayer,
  // Spark is ~1 MB gzipped: only fetch it when a scene actually shows a splat
  splat: (ctx, def) => import("./layers/splat").then((m) => m.loadSplatLayer(ctx, def)),
  "ha-lights": loadHaLightsLayer,
};

export interface EngineEvents {
  onLayer: (id: string, patch: Partial<LayerRuntime>) => void;
  onSelect: (sel: Selection | null) => void;
  onFrame?: (stats: FrameStats) => void;
  onLightClick?: (entity: string) => void;
}

export interface FrameStats {
  fps: number;
  calls: number;
  triangles: number;
  points: number;
  geometries: number;
  textures: number;
  frameMs: number;
}

export class Engine {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(50, 1, 0.05, 2000);
  readonly controls: OrbitControls;
  readonly layers = new Map<string, LoadedLayer>();
  readonly indexes = new Map<string, IfcIndex>();
  private pending = new Map<string, Promise<LoadedLayer | undefined>>();
  /** last requested visibility, so a layer hidden while still loading stays hidden */
  private wantVisible = new Map<string, boolean>();
  private dirty = true;
  private raf = 0;
  private frames: number[] = [];
  private night = false;
  private haStates: Record<string, HaState> = {};
  private hemi = new THREE.HemisphereLight(0xdfe8ff, 0x3a3227, 0.3);
  private sun = new THREE.DirectionalLight(0xffffff, 1.6);
  private envTex: THREE.Texture;
  private helpers = new THREE.Group();
  private filter: Filter = { storeys: null, hiddenTypes: new Set(), isolate: null, section: null };
  private sceneDef: SceneDef | null = null;
  private resizeObs: ResizeObserver;
  private down = { x: 0, y: 0, t: 0 };
  continuous = false;

  constructor(private readonly canvasHost: HTMLElement, private readonly ev: EngineEvents) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance",
      preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.localClippingEnabled = true;
    canvasHost.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.display = "block";
    this.renderer.domElement.style.touchAction = "none";

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environment = this.envTex;
    this.scene.background = new THREE.Color(0x0b111d);
    this.sun.position.set(-20, 30, 15);
    this.scene.add(this.hemi, this.sun, this.helpers);

    this.camera.position.set(-14, 14, 22);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = true;
    this.controls.addEventListener("change", () => this.requestRender());

    const el = this.renderer.domElement;
    el.addEventListener("pointerdown", (e) => (this.down = { x: e.clientX, y: e.clientY, t: performance.now() }));
    el.addEventListener("pointerup", (e) => {
      const moved = Math.hypot(e.clientX - this.down.x, e.clientY - this.down.y);
      if (moved < 5 && performance.now() - this.down.t < 500) this.pick(e.clientX, e.clientY);
    });

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(canvasHost);
    this.resize();
    this.loop();
  }

  // ------------------------------------------------------------------ scene/layers

  async loadScene(def: SceneDef, visibleOverride?: Set<string>): Promise<void> {
    this.sceneDef = def;
    if (def.camera) {
      this.camera.position.set(...def.camera.position);
      this.controls.target.set(...def.camera.target);
      this.controls.update();
    }
    // Load visible layers now; hidden ones lazily on first show (a 10 MB splat
    // nobody looks at should cost nothing).
    const isVisible = (l: LayerDef) => (visibleOverride ? visibleOverride.has(l.id) : l.visible !== false);
    for (const l of def.layers) this.wantVisible.set(l.id, isVisible(l));
    const deps = def.layers.filter((l) => l.kind !== "ha-lights");
    await Promise.allSettled(deps.filter(isVisible).map((l) => this.ensureLayer(l.id)));
    // live layers anchor on the bound geometry layer, so they come last
    for (const l of def.layers.filter((x) => x.kind === "ha-lights" && isVisible(x))) await this.ensureLayer(l.id);
    this.frameAll(false);
  }

  ensureLayer(id: string): Promise<LoadedLayer | undefined> {
    const existing = this.layers.get(id);
    if (existing) return Promise.resolve(existing);
    const p = this.pending.get(id);
    if (p) return p;
    const def = this.sceneDef?.layers.find((l) => l.id === id);
    if (!def) return Promise.resolve(undefined);
    const factory = LAYER_KINDS[def.kind];
    if (!factory) {
      this.ev.onLayer(id, { phase: "error", error: `no loader for kind '${def.kind}'` });
      return Promise.resolve(undefined);
    }
    const ctx = this.context(def);
    const job = (async () => {
      try {
        if (def.kind === "ha-lights") await this.ensureLayer(this.sceneDef?.bindings?.layer ?? "house");
        const layer = await factory(ctx, { ...def, visible: true });
        this.layers.set(id, layer);
        layer.setVisible(this.wantVisible.get(id) ?? true);
        layer.applyFilter?.(this.filter);
        this.applyClipToNew(layer);
        layer.onHaStates?.(this.haStates, this.night);
        const _al = this.filter.align?.[layer.def.id] ?? this.filter.align?.__default__;
        if (_al && layer.def.kind === "splat") layer.applyAlign?.(_al, this.alignAnchor);
        if (this.filter.lightOffsets) layer.applyLightOffsets?.(this.filter.lightOffsets);
        return layer;
      } catch (e) {
        this.ev.onLayer(id, { phase: "error", error: String((e as Error).message ?? e) });
        console.error(`layer ${id}`, e);
        return undefined;
      } finally {
        this.pending.delete(id);
      }
    })();
    this.pending.set(id, job);
    return job;
  }

  async setLayerVisible(id: string, visible: boolean): Promise<void> {
    this.wantVisible.set(id, visible);
    if (visible) {
      const l = await this.ensureLayer(id);
      l?.setVisible(true);
    } else this.layers.get(id)?.setVisible(false);
    this.requestRender();
  }

  setLayerTransform(def: LayerDef): void {
    // Hand the current live delta to setTransform so a bake (register
    // change) re-applies it on the new base -- no visual snap.
    const l: any = this.layers.get(def.id);
    if (l) { l._pendingAlign = this.filter.align?.[def.id]; l._alignAnchor = this.alignAnchor; }
    l?.setTransform(def);
    this.requestRender();
  }

  private context(def: LayerDef): LayerContext {
    const sceneId = this.sceneDef!.id;
    return {
      scene: this.sceneDef!,
      three: this.scene,
      renderer: this.renderer,
      camera: this.camera,
      assetUrl: (p) => `/api/scenes/${sceneId}/assets/${p.replace(/^\//, "")}`,
      requestRender: () => this.requestRender(),
      report: (patch) => this.ev.onLayer(def.id, patch),
      indexes: this.indexes,
      layer: (id) => this.layers.get(id),
    };
  }

  // ------------------------------------------------------------------ filters, lighting, live data

  setFilter(f: Partial<Filter>): void {
    this.filter = { ...this.filter, ...f };
    for (const l of this.layers.values()) l.applyFilter?.(this.filter);
    this.requestRender();
  }

  /** Apply (or clear) the section box. Meshes respect material.clippingPlanes;
   * splats are clipped by rebuilding their visible set -- see the splat
   * layer's applyFilter, which reads the same Filter.section. */
  setSection(box: import("../types").SectionBox | null): void {
    this.filter = { ...this.filter, section: box };
    const planes = sectionToPlanes(box);
    this.renderer.localClippingEnabled = true;
    this.scene.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || (o as any).isSplatMesh) return;
      for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
        if (mat && "clippingPlanes" in mat) {
          (mat as THREE.Material).clippingPlanes = planes.length ? planes : null;
          (mat as THREE.Material).clipShadows = true;
          mat.needsUpdate = false;
        }
      }
    });
    for (const l of this.layers.values()) l.applyFilter?.(this.filter);
    this.requestRender();
  }

  setNight(night: boolean): void {
    this.night = night;
    // a dim moonlit fill so night reads as evening, not as a cut-out
    this.hemi.intensity = night ? 0.16 : 0.3;
    this.hemi.color.setHex(night ? 0x1b2740 : 0xffffff);
    this.hemi.groundColor.setHex(night ? 0x070a10 : 0x3a2f2a);
    this.sun.intensity = night ? 0 : 1.6;
    // Day: the RoomEnvironment IBL at intensity 1 floods interiors (measured
    // interior mean luminance 233, washed out); 0.25 keeps the exterior
    // pleasant while interiors keep contrast. Sun/hemi alone were not the
    // culprit (probe: env0 interior mean 180 vs default 233).
    this.scene.environmentIntensity = night ? 0.06 : 0.25;
    this.scene.background = new THREE.Color(night ? 0x03050a : 0x0b111d);
    for (const l of this.layers.values()) l.onHaStates?.(this.haStates, night);
    this.requestRender();
  }

  setHaStates(states: Record<string, HaState>): void {
    this.haStates = states;
    for (const l of this.layers.values()) l.onHaStates?.(states, this.night);
  }

  /** Manual alignment delta for splat layers, applied about `anchor` (site frame). */
  // Anchor at the column, at the capture's mid-height (~y -1.7 after lift):
  // scaleY then stretches the cloud about its own middle instead of ALSO
  // translating it vertically (about y=0, scaleY moved the floor by
  // (sy-1)*1.7m -- "y also scales horizontally/vertically" coupling).
  private alignAnchor = new THREE.Vector3(-1.02, -1.7, 0.34);
  setAlign(a: Record<string, import("../types").SplatAlign>): void {
    this.filter = { ...this.filter, align: a };
    const IDENTITY: import("../types").SplatAlign = { translation: [0, 0, 0], yawDeg: 0, scaleX: 1, scaleY: 1, scaleZ: 1 };
    for (const l of this.layers.values()) {
      // A layer missing from the record (cleared/reset) must fall back to
      // identity so its delta un-applies -- previously it was skipped and
      // the last delta stuck forever.
      const one = a[l.def.id] ?? a.__default__ ?? IDENTITY;
      (l as any)._pendingAlign = one;
      l.applyAlign?.(one, this.alignAnchor);
    }
    this.requestRender();
  }

  /** Per-light nudges (site frame offsets by HA entity). */
  setLightOffsets(offsets: Record<string, import("../types").Vec3>): void {
    this.filter = { ...this.filter, lightOffsets: offsets };
    for (const l of this.layers.values()) l.applyLightOffsets?.(offsets);
    this.requestRender();
  }

  /** Give a freshly loaded layer the current section planes (meshes only;
   * splats read Filter.section in their own applyFilter). */
  private applyClipToNew(layer: LoadedLayer): void {
    const planes = sectionToPlanes(this.filter.section ?? null);
    layer.root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || (o as any).isSplatMesh) return;
      for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
        if (mat && "clippingPlanes" in mat) {
          (mat as THREE.Material).clippingPlanes = planes.length ? planes : null;
          (mat as THREE.Material).clipShadows = true;
        }
      }
    });
  }

  highlight(sel: Selection | null): void {
    for (const l of this.layers.values()) l.highlight?.(sel && sel.layerId === l.def.id ? sel.key : null);
  }

  // ------------------------------------------------------------------ camera

  frameAll(animate = true): void {
    const box = new THREE.Box3();
    for (const l of this.layers.values()) {
      if (!l.root.visible || l.def.kind === "ha-lights") continue;
      const b = l.bounds?.();
      if (b) box.union(b);
    }
    if (box.isEmpty()) return;
    this.frameBox(box, animate);
  }

  frameLayer(id: string): void {
    const b = this.layers.get(id)?.bounds?.();
    if (b) this.frameBox(b);
  }

  frameBox(box: THREE.Box3, animate = true): void {
    const c = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3()).length();
    const dist = size / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2)) * 0.9;
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    if (!isFinite(dir.x) || dir.lengthSq() === 0) dir.set(-0.5, 0.6, 0.8).normalize();
    this.flyTo(c.clone().add(dir.multiplyScalar(dist)), c, animate);
  }

  flyTo(pos: THREE.Vector3, target: THREE.Vector3, animate = true): void {
    if (!animate) {
      this.camera.position.copy(pos);
      this.controls.target.copy(target);
      this.controls.update();
      this.requestRender();
      return;
    }
    const p0 = this.camera.position.clone();
    const t0 = this.controls.target.clone();
    const start = performance.now();
    const step = () => {
      const k = Math.min(1, (performance.now() - start) / 600);
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      this.camera.position.lerpVectors(p0, pos, e);
      this.controls.target.lerpVectors(t0, target, e);
      this.controls.update();
      this.requestRender();
      if (k < 1) requestAnimationFrame(step);
    };
    step();
  }

  focusPoint(p: THREE.Vector3, radius = 4): void {
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    this.flyTo(p.clone().add(dir.multiplyScalar(radius * 2)), p);
  }

  // ------------------------------------------------------------------ picking

  pick(clientX: number, clientY: number): Selection | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    const roots = [...this.layers.values()].filter((l) => l.pickable && l.root.visible).map((l) => l.root);
    const hits = ray.intersectObjects(roots, true).filter((h) => isVisibleChain(h.object));
    for (const h of hits) {
      const layerId = findLayerId(h.object);
      const layer = layerId ? this.layers.get(layerId) : undefined;
      const sel = layer?.identify?.(h.object, h.point);
      if (sel) {
        if (sel.kind === "light") this.ev.onLightClick?.(sel.key);
        this.ev.onSelect(sel);
        return sel;
      }
    }
    this.ev.onSelect(null);
    return null;
  }

  // ------------------------------------------------------------------ debug helpers

  setDebug(opts: { boxes?: boolean; axes?: boolean; wireframe?: boolean }): void {
    this.helpers.clear();
    if (opts.axes) this.helpers.add(new THREE.AxesHelper(5), new THREE.GridHelper(60, 60, 0x334155, 0x1e293b));
    if (opts.boxes)
      for (const l of this.layers.values()) if (l.root.visible) this.helpers.add(new THREE.BoxHelper(l.root, 0x22d3ee));
    for (const l of this.layers.values())
      l.root.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh && !(o as any).isSplatMesh)
          for (const mat of Array.isArray(m.material) ? m.material : [m.material])
            if ("wireframe" in mat) (mat as THREE.MeshStandardMaterial).wireframe = !!opts.wireframe;
      });
    this.requestRender();
  }

  /** Read-only facts for the debug panel and headless verification. */
  inspect() {
    const info = this.renderer.info;
    return {
      camera: { position: this.camera.position.toArray(), target: this.controls.target.toArray() },
      render: { ...info.render },
      memory: { ...info.memory },
      night: this.night,
      layers: Object.fromEntries([...this.layers].map(([id, l]) => {
        const box = new THREE.Box3().setFromObject(l.root);
        return [id, { visible: l.root.visible, kind: l.def.kind, children: l.root.children.length,
          box: box.isEmpty() ? null : [box.min.toArray(), box.max.toArray()] }];
      })),
    };
  }

  // ------------------------------------------------------------------ render loop

  requestRender(): void {
    this.dirty = true;
  }

  private resize(): void {
    const w = this.canvasHost.clientWidth || 1;
    const h = this.canvasHost.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = "100%";
    this.renderer.domElement.style.height = "100%";
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.requestRender();
  }

  private loop = (): void => {
    this.raf = requestAnimationFrame(this.loop);
    const damping = this.controls.update();
    if (!this.dirty && !damping && !this.continuous) return;
    this.dirty = false;
    const t = performance.now();
    this.renderer.render(this.scene, this.camera);
    const dt = performance.now() - t;
    this.frames.push(t);
    while (this.frames.length && t - this.frames[0] > 1000) this.frames.shift();
    const info = this.renderer.info;
    this.ev.onFrame?.({ fps: this.frames.length, calls: info.render.calls, triangles: info.render.triangles,
      points: info.render.points, geometries: info.memory.geometries, textures: info.memory.textures, frameMs: dt });
  };

  dispose(): void {
    cancelAnimationFrame(this.raf);
    this.resizeObs.disconnect();
    for (const l of this.layers.values()) l.dispose();
    this.layers.clear();
    this.controls.dispose();
    this.envTex.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}

function findLayerId(o: THREE.Object3D): string | undefined {
  for (let p: THREE.Object3D | null = o; p; p = p.parent) if (p.userData.layerId) return p.userData.layerId as string;
  return undefined;
}

function isVisibleChain(o: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p; p = p.parent) if (!p.visible) return false;
  return true;
}
