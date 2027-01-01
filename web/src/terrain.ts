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

/** The shore field's texels per tile, and its reach from the water's edge in tiles: near on both sides, far over water. */
export const SHORE_RES = 4, SHORE_NEAR = 2, SHORE_FAR = 6;

/**
 * How far each point is from the water's edge, measured from the exact water mask (RGBA, SHORE_RES texels a tile).
 * R: signed and crisp, 0..1 for SHORE_NEAR tiles inland to SHORE_NEAR tiles over the water, so the edge itself stays on
 * the tiles. G: 0..1 for 0 to SHORE_FAR tiles out, softened so the depths round the tiles' corners. The board's own
 * side is no shore.
 */
export function shoreField(water: WaterMask): Uint8Array {
  const W = water.width * SHORE_RES, H = water.height * SHORE_RES, none = 1e4;
  const wet = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    wet[y * W + x] = water.data[((y / SHORE_RES | 0) * water.width + (x / SHORE_RES | 0)) * 4] === 255 ? 1 : 0;
  }
  // Each texel's distance down its own column to the nearest texel of the other kind, then the nearest across columns.
  const column = new Float32Array(W * H).fill(none);
  for (const [from, to, step] of [[0, H, 1], [H - 1, -1, -1]] as const) {
    for (let y = from + step; y !== to; y += step) for (let x = 0; x < W; x++) {
      const i = y * W + x, last = i - step * W;
      if (wet[i] !== wet[last]) column[i] = 1;
      else column[i] = Math.min(column[i]!, column[last]! + 1);
    }
  }
  const out = new Uint8Array(W * H * 4);
  let far = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, here = wet[i]!, reach = (here ? SHORE_FAR : SHORE_NEAR) * SHORE_RES;
    let best = column[i]! ** 2;
    const from = Math.max(-reach, -x), to = Math.min(reach, W - 1 - x);
    for (let dx = from; dx <= to; dx++) {
      const drop = wet[i + dx] === here ? column[i + dx]! : 0;
      best = Math.min(best, dx * dx + drop * drop);
    }
    // Between texel centres the edge lies half a texel short of the other kind.
    const tiles = (Math.sqrt(best) - 0.5) / SHORE_RES;
    out[i * 4] = Math.round(255 * (0.5 + Math.min(SHORE_NEAR, tiles) * (here ? 0.5 : -0.5) / SHORE_NEAR));
    far[i] = here ? Math.min(SHORE_FAR, tiles) : 0;
    out[i * 4 + 3] = 255;
  }
  // Along each row, then each column, twice; past its own end a line goes on as the texel being softened.
  for (const [stride, length] of [[1, W], [W, H], [1, W], [W, H]] as const) {
    const soft = new Float32Array(W * H);
    for (let i = 0; i < far.length; i++) {
      const at = Math.floor(i / stride) % length;
      let sum = 0;
      for (let k = -2; k <= 2; k++) sum += at + k >= 0 && at + k < length ? far[i + k * stride]! : far[i]!;
      soft[i] = sum / 5;
    }
    far = soft;
  }
  for (let i = 0; i < far.length; i++) out[i * 4 + 1] = Math.round(255 * far[i]! / SHORE_FAR);
  return out;
}

/** Static, quiet blue water: distinct from earth and colony cyan, with no moving camera or waves. */
export const WATER_GLSL = /* glsl */ `
vec3 awWaterColour(vec2 tile) {
  float ripple = 0.5 + 0.5 * sin(tile.y * 12.0 + sin(tile.x * 3.0));
  return mix(vec3(0.09, 0.24, 0.30), vec3(0.14, 0.34, 0.41), ripple * 0.35);
}
`;
