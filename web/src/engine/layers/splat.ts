import * as THREE from "three";
import { SparkRenderer, SplatMesh } from "@sparkjsdev/spark";
import type { LayerDef } from "../../types";
import { applyTransform, fetchWithProgress, type LayerContext, type LoadedLayer } from "./types";

let spark: SparkRenderer | null = null;

/**
 * Gaussian-splat layer (Spark). Splats are pre-converted to .spz by the
 * pipeline (94 MB PLY -> ~10 MB) and baked into the site frame, so the
 * manifest transform is normally identity — it stays editable for alignment.
 */
export async function loadSplatLayer(ctx: LayerContext, def: LayerDef): Promise<LoadedLayer> {
  const t0 = performance.now();
  ctx.report({ phase: "loading" });
  if (!spark) {
    // Sharpness: Spark's defaults (blurAmount 0.3, LOD on) wash this capture
    // out -- at studio zoom the softened LOD instances read as directional
    // smear. 399k splats render fine unfiltered on desktop GPUs.
    spark = new SparkRenderer({ renderer: ctx.renderer, onDirty: () => ctx.requestRender(),
      blurAmount: 0, preBlurAmount: 0, enableLod: false, lodInflate: false, focalAdjustment: 1 } as any);
    // Spark draws through this object: if it is culled, every splat vanishes.
    spark.frustumCulled = false;
    ctx.three.add(spark);
  }
  const buf = await fetchWithProgress(ctx.assetUrl(def.asset!), (n) => ctx.report({ bytes: n }));
  const mesh = new SplatMesh({ fileBytes: new Uint8Array(buf), fileName: def.asset } as any);
  mesh.frustumCulled = false;
  await mesh.initialized;
  const root = new THREE.Group();
  root.name = `layer:${def.id}`;
  root.userData.layerId = def.id;
  root.add(mesh);
  applyTransform(root, def);
  // Runtime registration: when the manifest carries a register block, apply
  // it on the NODE (exact matrix, covariances transform with the node) and
  // serve the *unregistered* asset. Baking the register into centres only
  // leaves rotated gaussians unrotated -- at a -14deg bake yaw that smears
  // every elongated splat sideways (the "super blurry" report). Set
  // build.options.registerBaked: true to bake instead (legacy path).
  const bakeReg = (def.build?.options as any)?.registerBaked === true;
  const applyRuntimeRegister = (regIn?: any) => {
    const reg: any = regIn ?? def.build?.options?.register;
    if (!reg || bakeReg) return;
    const sxb = Number(reg.scaleX ?? reg.scale ?? 1), szb = Number(reg.scaleZ ?? reg.scale ?? 1);
    let Ab: number[][];
    if (Array.isArray(reg.matrix)) {
      Ab = reg.matrix.map((r: number[]) => [Number(r[0]), Number(r[1])]);
    } else {
      const r0 = (Number(reg.yawDeg ?? 0) * Math.PI) / 180, c0 = Math.cos(r0), s0 = Math.sin(r0);
      Ab = [[c0 * sxb, -s0 * szb], [s0 * sxb, c0 * szb]];
    }
    const [dx, dz] = (reg.translation ?? [0, 0]) as [number, number];
    const [ax, az] = (reg.anchor ?? [-1.02, 0.34]) as [number, number];
    const syb = Number(reg.scaleY ?? 1);
    // XZ basis (x,z): linear part L = A; as a three.js Matrix4 (x,y,z):
    //   [ [m00, 0, m01], [0, sy, 0], [m10, 0, m11] ], offset d, about anchor.
    const m = new THREE.Matrix4().set(
      Ab[0][0], 0, Ab[0][1], ax + dx - (Ab[0][0] * ax + Ab[0][1] * az),
      0, syb, 0, Number(reg.translationY ?? 0),
      Ab[1][0], 0, Ab[1][1], az + dz - (Ab[1][0] * ax + Ab[1][1] * az),
      0, 0, 0, 1,
    );
    const base = new THREE.Matrix4().compose(root.position, root.quaternion, root.scale);
    root.matrixAutoUpdate = false;
    root.matrix.multiplyMatrices(base, m);
    // remember the runtime-registered base so applyAlign composes on top of
    // it (applyAlign recomputes from position/quaternion/scale, so instead
    // it must preserve this matrix -- see applyAlign's base source).
    (root as any)._regBase = root.matrix.clone();
    root.matrixWorldNeedsUpdate = true;
    ctx.requestRender();
  };
  applyRuntimeRegister();

  // ---- section clipping -------------------------------------------------
  // Spark compiles its own gsplat shader, so material.clippingPlanes does
  // nothing here. Instead we install a worldModifier that zeroes the opacity
  // of gaussians whose centre is outside the section box; the vertex shader
  // then discards them (alpha < minAlpha). Box in site/world frame with
  // +-1e9 for unbounded sides, held in two DynoVec3 uniforms so changing
  // the section is a value write, not a rebuild.
  const sectionUniforms = {
    min: null as any,
    max: null as any,
  };
  let pendingSection: any = null;
  const applySection = (box: any) => {
    pendingSection = box;
    if (!sectionUniforms.min || !sectionUniforms.max) return;
    const BIG = 1e9;
    const mn = box?.min, mx = box?.max;
    sectionUniforms.min.uniform.value.set(
      mn?.[0] ?? -BIG, mn?.[1] ?? -BIG, mn?.[2] ?? -BIG);
    sectionUniforms.max.uniform.value.set(
      mx?.[0] ?? BIG, mx?.[1] ?? BIG, mx?.[2] ?? BIG);
    ctx.requestRender();
  };
  (async () => {
    try {
      const sp: any = await import("@sparkjsdev/spark");
      const d: any = sp.dyno;
      if (!d?.dynoBlock || !d?.splitGsplat || !d?.combineGsplat) return;
      sectionUniforms.min = d.dynoVec3(new THREE.Vector3(-1e9, -1e9, -1e9));
      sectionUniforms.max = d.dynoVec3(new THREE.Vector3(1e9, 1e9, 1e9));
      const mod = d.dynoBlock(
        { gsplat: d.Gsplat },
        { gsplat: d.Gsplat },
        ({ gsplat }: any) => {
          if (!gsplat) throw new Error("No gsplat input");
          const { center, opacity } = d.splitGsplat(gsplat).outputs;
          const loOk = d.all(d.greaterThanEqual(center, sectionUniforms.min.outputs.value));
          const hiOk = d.all(d.lessThanEqual(center, sectionUniforms.max.outputs.value));
          const keep = d.and(loOk, hiOk);
          const newOpacity = d.select(keep, opacity, d.dynoConst("float", 0));
          return { gsplat: d.combineGsplat({ gsplat, opacity: newOpacity }) };
        },
      );
      mesh.worldModifier = mod;
      (mesh as any).updateGenerator?.();
      if (pendingSection !== null) applySection(pendingSection);
      ctx.requestRender();
    } catch (e) {
      console.warn("section modifier unavailable", e);
    }
  })();
  ctx.three.add(root);
  root.visible = def.visible !== false;
  ctx.report({ phase: "ready", loadMs: Math.round(performance.now() - t0), splats: (mesh as any).numSplats ?? 0,
    bytes: buf.byteLength });
  ctx.requestRender();
  return {
    def,
    root,
    pickable: false,
    setVisible(v) {
      root.visible = v;
      ctx.requestRender();
    },
    onHaStates(_states, night) {
      // splats carry baked daylight: dim them at night so the lamps read
      mesh.recolor = new THREE.Color(night ? 0.16 : 1, night ? 0.16 : 1, night ? 0.2 : 1);
      ctx.requestRender();
    },
    bounds() {
      // percentile box over a sample of centres: a trained cloud keeps far
      // floaters, and a min/max box frames the floaters, not the room
      const xs: number[] = [], ys: number[] = [], zs: number[] = [];
      let i = 0;
      (mesh as any).forEachSplat((_idx: number, c: THREE.Vector3) => {
        if (i++ % 20 === 0) { xs.push(c.x); ys.push(c.y); zs.push(c.z); }
      });
      if (!xs.length) return null;
      const q = (a: number[], f: number) => a.sort((u, v) => u - v)[Math.floor(f * (a.length - 1))];
      const box = new THREE.Box3(new THREE.Vector3(q(xs, 0.05), q(ys, 0.05), q(zs, 0.05)), new THREE.Vector3(q(xs, 0.95), q(ys, 0.95), q(zs, 0.95)));
      root.updateMatrixWorld(true);
      return box.applyMatrix4(mesh.matrixWorld);
    },
    setTransform(d) {
      applyTransform(root, d);
      applyRuntimeRegister((d.build?.options as any)?.register);
      // A live delta may be on screen (post-bake it was just saved into the
      // register): re-apply it on the new base so the view is preserved
      // exactly instead of snapping back to the pre-delta pose.
      const layerSelf: any = (this as any);
      const pending = layerSelf._pendingAlign;
      if (pending) layerSelf.applyAlign(pending, layerSelf._alignAnchor ?? new THREE.Vector3(-1.02, -1.7, 0.34));
      ctx.requestRender();
    },
    applyFilter(f) {
      // only the section matters for splats; storey/type filters are IFC-side
      applySection((f as any).section ?? null);
      ctx.requestRender();
    },
    applyAlign(a, anchor) {
      // remember the latest delta so setTransform (bake) can re-apply it
      (this as any)._pendingAlign = a;
      // Back-compat: the Engine passes a Vector3 anchor; older callers may
      // pass a plain {x,z} -- normalise so anchor.y access never throws.
      const A3 = anchor && (anchor as any).isVector3 ? anchor
        : new THREE.Vector3((anchor as any)?.x ?? -1.02, (anchor as any)?.y ?? -1.7, (anchor as any)?.z ?? 0.34);
      anchor = A3;
      // M = T(anchor + d) * R(yaw) * S(sx,1,sz) * T(-anchor), composed with the
      // manifest transform (the pure vertical lift). Setting root.matrixAutoUpdate
      // off via matrix composition keeps this exact and cheap (uniform writes).
      const th = THREE.MathUtils.degToRad(a.yawDeg);
      const m = new THREE.Matrix4()
        .makeTranslation(anchor.x + a.translation[0], anchor.y + a.translation[1], anchor.z + a.translation[2])
        .multiply(new THREE.Matrix4().makeRotationY(th))
        .multiply(new THREE.Matrix4().makeScale(a.scaleX, a.scaleY ?? 1, a.scaleZ))
        .multiply(new THREE.Matrix4().makeTranslation(-anchor.x, -anchor.y, -anchor.z));
      // compose on top of the runtime-registered base (or the manifest
      // transform when no runtime register is active)
      // identity delta -> restore the base exactly (re-applying the matrix
      // would double-apply the runtime register on every reset)
      if (a.translation[0] === 0 && a.translation[1] === 0 && a.translation[2] === 0 &&
          a.yawDeg === 0 && a.scaleX === 1 && (a.scaleY ?? 1) === 1 && a.scaleZ === 1) {
        if ((root as any)._regBase) root.matrix.copy((root as any)._regBase);
        root.matrixWorldNeedsUpdate = true;
        ctx.requestRender();
        return;
      }
      const base = (root as any)._regBase
        ? (root as any)._regBase.clone()
        : new THREE.Matrix4().compose(root.position, root.quaternion, root.scale);
      root.matrixAutoUpdate = false;
      // Scene-frame delta (v0.1.18): root = Mdelta * BASE -- the delta maps
      // the already-registered cloud within the site frame, so scale x only
      // stretches site X, scale y only height, yaw spins about site Y.
      // (Previously BASE * Mdelta stretched in the cloud's own rotated
      // frame: every slider visibly affected every axis.)
      root.matrix.multiplyMatrices(m, base);
      root.matrixWorldNeedsUpdate = true;
      ctx.requestRender();
    },
    dispose() {
      ctx.three.remove(root);
      mesh.dispose();
    },
  };
}
