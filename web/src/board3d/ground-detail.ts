/**
 * The ground's fine surface, smaller than its mesh and baked soil can hold: clods, grit and small stones, as one tiling
 * map the ground shader (ground.ts) bends its light and shades its colour by. It is made once, and its mip levels
 * average the slopes away with distance, so nothing shimmers when the camera stands far off.
 * R and G: the surface's slope along tile x and y, over SLOPE_RANGE (half is level). B: its tone (half leaves the soil as it is).
 */
import { hash12 } from "./noise.ts";

/** Texels along a side, and the physical tiles that side covers. */
const SIZE = 512;
export const DETAIL_TILES = 24;
/** The steepest slope the map holds, either way. */
export const SLOPE_RANGE = 1;
/** Each layer of clods and grit: lumps along a side of the map, and their height in physical tiles. */
const LAYERS = [[9, 0.16], [19, 0.085], [41, 0.04], [83, 0.02], [167, 0.009]] as const;
const STONES = 380;

/** Lumps of one size, repeating over the map. */
function addLumps(height: Float32Array, cells: number, amount: number): void {
  const at = (x: number, y: number) => hash12((x % cells) * 1.7 + cells, (y % cells) * 1.7 + 0.5);
  const lattice = new Float32Array(cells * cells);
  for (let y = 0; y < cells; y++) for (let x = 0; x < cells; x++) lattice[y * cells + x] = at(x, y) - 0.5;
  for (let y = 0; y < SIZE; y++) {
    const v = y * cells / SIZE, j = Math.floor(v), fy = v - j, uy = fy * fy * (3 - 2 * fy);
    const r0 = j * cells, r1 = ((j + 1) % cells) * cells;
    for (let x = 0; x < SIZE; x++) {
      const u = x * cells / SIZE, i = Math.floor(u), i1 = (i + 1) % cells, fx = u - i, ux = fx * fx * (3 - 2 * fx);
      const top = lattice[r0 + i]! * (1 - ux) + lattice[r0 + i1]! * ux;
      const bottom = lattice[r1 + i]! * (1 - ux) + lattice[r1 + i1]! * ux;
      height[y * SIZE + x]! += amount * (top * (1 - uy) + bottom * uy);
    }
  }
}

/** The map's texels, RGBA. */
export function groundDetail(): { data: Uint8Array; size: number } {
  const height = new Float32Array(SIZE * SIZE), stone = new Float32Array(SIZE * SIZE);
  for (const [cells, amount] of LAYERS) addLumps(height, cells, amount);
  const tone = height.map(h => h * 1.5);
  const perTile = SIZE / DETAIL_TILES;
  for (let n = 0; n < STONES; n++) {
    const cx = hash12(n + 0.5, 3.1) * SIZE, cy = hash12(n + 0.5, 9.7) * SIZE;
    const r = (0.06 + 0.13 * hash12(n + 0.5, 5.3) ** 3) * perTile, shade = hash12(n + 0.5, 1.9) - 0.35;
    for (let y = Math.floor(cy - r); y <= cy + r; y++) for (let x = Math.floor(cx - r); x <= cx + r; x++) {
      const d = Math.hypot(x - cx, y - cy) / r;
      if (d >= 1) continue;
      const k = ((y + SIZE) % SIZE) * SIZE + (x + SIZE) % SIZE;
      stone[k] = Math.max(stone[k]!, Math.sqrt(1 - d * d) * r / perTile * 0.55);
      tone[k] = shade * 0.35;
    }
  }
  const data = new Uint8Array(SIZE * SIZE * 4);
  const top = (x: number, y: number) => { const k = ((y + SIZE) % SIZE) * SIZE + (x + SIZE) % SIZE; return height[k]! + stone[k]!; };
  const byte = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
    const k = (y * SIZE + x) * 4;
    data[k] = byte(0.5 + (top(x + 1, y) - top(x - 1, y)) * perTile / (4 * SLOPE_RANGE));
    data[k + 1] = byte(0.5 + (top(x, y + 1) - top(x, y - 1)) * perTile / (4 * SLOPE_RANGE));
    data[k + 2] = byte(0.5 + tone[y * SIZE + x]!);
    data[k + 3] = 255;
  }
  return { data, size: SIZE };
}

/**
 * Before the lights: the map read at its own size and again smaller and turned, so close ground stays sharp and no repeat
 * shows from afar. It changes dry playable ground only; held land keeps its colony's hue, as the tone scales all channels.
 */
export const DETAIL_GLSL = /* glsl */ `
#ifdef AW_GROUND
vec2 awGrainTile = vec2(vPositionW.x, uMap.y - vPositionW.z), awGrainUV = awGrainTile / uMap;
if (awGrainUV.x >= 0.0 && awGrainUV.y >= 0.0 && awGrainUV.x < 1.0 && awGrainUV.y < 1.0) {
  float awDry = 1.0 - step(0.5, texture2D(uWater, (floor(awGrainTile) + 0.5) / uMap).r);
  vec2 awAt = awGrainTile / uGrain;
  vec3 awWide = texture2D(uDetail, awAt).rgb - 0.5;
  vec3 awNear = texture2D(uDetail, mat2(0.8, 0.6, -0.6, 0.8) * awAt * 3.3).rgb - 0.5;
  vec2 awSlope = (awWide.xy * 1.3 + mat2(0.8, -0.6, 0.6, 0.8) * awNear.xy * 0.7) * ${(2 * SLOPE_RANGE).toFixed(1)} * awDry;
  normalW = normalize(normalW + vec3(-awSlope.x, 0.0, awSlope.y));
  baseColor.rgb *= 1.0 + (awWide.z * 0.9 + awNear.z * 0.5) * awDry;
}
#endif
`;
