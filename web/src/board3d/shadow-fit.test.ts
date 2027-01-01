import { describe, expect, it } from "vitest";
import { fitShadow, shadowGround } from "./shadow-fit.ts";

const unit = ([x, y, z]: readonly [number, number, number]): [number, number, number] => {
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
};
const DIRECTION = unit([0.8, -0.56, -0.42]);
const MAP = 2048;

/** A world point in the fitted map: -1..1 across and up, 0..1 in depth. */
function inMap(fit: ReturnType<typeof fitShadow>, p: readonly [number, number, number]): [number, number, number] {
  const d = DIRECTION, l = Math.hypot(d[0], d[2]);
  const r = [d[2] / l, 0, -d[0] / l] as const;
  const u = [d[1] * r[2], d[2] * r[0] - d[0] * r[2], -d[1] * r[0]] as const;
  const v = p.map((c, i) => c - fit.position[i]!) as [number, number, number];
  const dot = (a: readonly number[]) => a[0]! * v[0] + a[1]! * v[1] + a[2]! * v[2];
  return [dot(r) / fit.halfWidth, dot(u) / fit.halfHeight, dot(d) / fit.depth];
}

describe("the key light's fitted shadow map", () => {
  it("holds the whole box, at every height something can cast from", () => {
    const box = { x0: 30, z0: 10, x1: 71, z1: 39 };
    const fit = fitShadow(DIRECTION, box, -4, 10, MAP);
    const texel = 2 / MAP;
    for (const x of [box.x0, box.x1]) for (const y of [-4, 10]) for (const z of [box.z0, box.z1]) {
      const [a, b, depth] = inMap(fit, [x, y, z]);
      expect(Math.abs(a)).toBeLessThanOrEqual(1 + texel);
      expect(Math.abs(b)).toBeLessThanOrEqual(1 + texel);
      expect(depth).toBeGreaterThanOrEqual(-1e-9);
      expect(depth).toBeLessThanOrEqual(1 + 1e-9);
    }
  });

  it("gives a near view far finer texels than the whole board", () => {
    const near = fitShadow(DIRECTION, shadowGround({ x0: 90, z0: 50, x1: 120, z1: 70 }, 222, 126, 8), -4, 10, MAP);
    const whole = fitShadow(DIRECTION, shadowGround(null, 222, 126, 8), -4, 10, MAP);
    expect(near.halfWidth).toBeLessThan(whole.halfWidth / 3);
    expect(near.depth).toBeLessThan(whole.depth / 3);
  });

  it("moves by whole texels as the view pans, so still ants' shadow edges stay still", () => {
    const at = (x: number) => fitShadow(DIRECTION, { x0: x, z0: 10, x1: x + 40, z1: 40 }, -4, 10, MAP);
    const a = at(30), b = at(30.37);
    expect(b.halfWidth).toBe(a.halfWidth);
    const still = [50, 0, 20] as const;
    const moved = ((inMap(a, still)[0] - inMap(b, still)[0]) * MAP) / 2;
    expect(Math.abs(moved - Math.round(moved))).toBeLessThan(1e-6);
  });

  it("keeps to the board, and takes all of it when the view shows the sky or has left it", () => {
    expect(shadowGround({ x0: -50, z0: 5, x1: 40, z1: 60 }, 100, 50, 2)).toEqual({ x0: -2, z0: 3, x1: 42, z1: 52 });
    const whole = { x0: -2, z0: -2, x1: 102, z1: 52 };
    expect(shadowGround(null, 100, 50, 2)).toEqual(whole);
    expect(shadowGround({ x0: 300, z0: 5, x1: 340, z1: 60 }, 100, 50, 2)).toEqual(whole);
  });
});
