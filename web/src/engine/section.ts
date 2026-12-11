import * as THREE from "three";
import type { SectionBox, Vec3 } from "../types";

/**
 * World-space section box -> three.js clipping planes.
 *
 * A plane keeps the half-space it faces AWAY from: for a kept region
 * [min, max], the six planes are (point, normal):
 *   x >= min.x : (min.x, 0, 0), n=( 1,0,0)   -- keeps points with n·p + c >= 0
 * and so on. THREE.Plane.constant for n·p + constant >= 0 kept, so
 * constant = -n.x * min.x etc. A null component = unbounded on that side.
 */
export function sectionToPlanes(box: SectionBox | null | undefined): THREE.Plane[] {
  if (!box) return [];
  const planes: THREE.Plane[] = [];
  const { min, max } = box;
  const push = (axis: 0 | 1 | 2, val: number, keepSign: 1 | -1) => {
    const n = new THREE.Vector3();
    n.setComponent(axis, keepSign);
    const pt = new THREE.Vector3();
    pt.setComponent(axis, val);
    const constant = -n.dot(pt);
    planes.push(new THREE.Plane(n, constant));
  };
  if (min) {
    if (min[0] != null) push(0, min[0], 1);
    if (min[1] != null) push(1, min[1], 1);
    if (min[2] != null) push(2, min[2], 1);
  }
  if (max) {
    if (max[0] != null) push(0, max[0], -1);
    if (max[1] != null) push(1, max[1], -1);
    if (max[2] != null) push(2, max[2], -1);
  }
  return planes;
}

/** Height-band section for a level (keeps everything between y0 and y1). */
export function levelSection(y: [number, number]): SectionBox {
  return { min: [null, y[0], null] as unknown as Vec3, max: [null, y[1], null] as unknown as Vec3 };
}

export function sectionEqual(a: SectionBox | null | undefined, b: SectionBox | null | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}
