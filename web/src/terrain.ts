/** Spectator-only geometry from the stream. Never reconstruct a map from its name or seed. */
import type { StreamSetup } from "../../src/live/format.ts";

export type StreamTerrain = StreamSetup["terrain"];

/** Reflect continuous coordinates at each edge, including corners and repeated reflections. */
export function mirrorAxis(value: number, size: number): number {
  if (value >= 0 && value <= size) return value;
  const period = 2 * size;
  const wrapped = ((value % period) + period) % period;
  return size - Math.abs(size - wrapped);
}

/** Half-open playable bounds. The decorative ring is never a place to select anything. */
export function onBoard(x: number, y: number, width: number, height: number): boolean {
  return x >= 0 && y >= 0 && x < width && y < height;
}

/** Exact row-major RGBA terrain mask; R=255 water, G!=0 rock footprint.
 * G packs width/height, B local x/y offsets (four bits each); A is appearance.
 * The largest physical rock at quarter-size tiles is 12 by 4 (or 4 by 12).
 * Keep the water channel unchanged and never coarsen its single-tile steps. */
export class WaterMask {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
  private key: StreamTerrain;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8Array(width * height * 4);
  }

  update(terrain: StreamTerrain): boolean {
    if (terrain === this.key) return false;
    this.key = terrain;
    this.data.fill(0);
    for (const [x, y, w, h] of terrain?.water ?? []) {
      for (let ty = Math.max(0, y); ty < Math.min(this.height, y + h); ty++) {
        for (let tx = Math.max(0, x); tx < Math.min(this.width, x + w); tx++) {
          this.data[(ty * this.width + tx) * 4] = 255;
        }
      }
    }
    for (const [x, y, w, h, appearance] of terrain?.rocks ?? []) {
      if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(w) || !Number.isInteger(h) ||
          w < 1 || h < 1 || w > 15 || h > 15 || x < 0 || y < 0 || x + w > this.width || y + h > this.height) continue;
      for (let ty = Math.max(0, y); ty < Math.min(this.height, y + h); ty++) {
        for (let tx = Math.max(0, x); tx < Math.min(this.width, x + w); tx++) {
          const at = (ty * this.width + tx) * 4;
          this.data[at + 1] = w | (h << 4);
          this.data[at + 2] = (tx - x) | ((ty - y) << 4);
          this.data[at + 3] = appearance;
        }
      }
    }
    return true;
  }
}

/** Static, quiet blue water: distinct from earth and colony cyan, with no moving camera or waves. */
export const WATER_GLSL = /* glsl */ `
vec3 awWaterColour(vec2 tile) {
  float ripple = 0.5 + 0.5 * sin(tile.y * 12.0 + sin(tile.x * 3.0));
  return mix(vec3(0.09, 0.24, 0.30), vec3(0.14, 0.34, 0.41), ripple * 0.35);
}
`;
