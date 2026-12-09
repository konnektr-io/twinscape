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
    spark = new SparkRenderer({ renderer: ctx.renderer, onDirty: () => ctx.requestRender() } as any);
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
      ctx.requestRender();
    },
    dispose() {
      ctx.three.remove(root);
      mesh.dispose();
    },
  };
}
