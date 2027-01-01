// The spectator HUD's board look: a mid-tone dry steppe of warm
// earth with dry-grass and gravel patches, boulders that shade and cast shadows, water shallow at its shore, and
// territory as a deeper colony wash edged where it ends.
// The board bakes the soil on the CPU at physical-tile coordinates with board3d/noise.ts's noise (which mirrors soil.ts
// NOISE_GLSL). Water and rocks come only from the streamed terrain mask; nothing here moves, widens or smooths a blocked tile.
import { fbm, hash12, vnoise } from "../board3d/noise.ts";
import { NOISE_GLSL } from "../soil.ts";
import { TRAIL_RES } from "../buffer.ts";
import { SHORE_FAR, SHORE_NEAR } from "../terrain.ts";
import type { BoardLook, Rgb } from "../board-look.ts";
import { colonyWash } from "../colony-palette.ts";
import { OWNED_DEPTH_TILES, laterColonies } from "../board3d/owner-levels.ts";

/** sRGB albedo, a little darker than sand so the pale ants and both colony hues stand out on it. */
export const EARTH_LIGHT: Rgb = [0.70, 0.61, 0.46];
export const EARTH_DEEP: Rgb = [0.59, 0.50, 0.37];
export const STRAW_DRY: Rgb = [0.63, 0.61, 0.41];
export const STRAW_GREEN: Rgb = [0.52, 0.56, 0.35];
export const GRAVEL_LIGHT: Rgb = [0.65, 0.63, 0.58];
export const GRAVEL_DARK: Rgb = [0.53, 0.51, 0.47];
export const PEBBLE: Rgb = [0.41, 0.37, 0.31];
/** A colony's territory wash: its name's colour pushed so it reads on warm earth (colony-palette.ts WASH). */
const hue = (colony: number): Rgb => colonyWash(colony);

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

/**
 * Round specks, one chance per cell of a grid `freq` cells per tile: a jittered point with a radius, so pebbles and
 * tufts read as stones and clumps rather than the square blobs thresholded value noise makes.
 */
export function specks(x: number, y: number, freq: number, density: number, salt: number): number {
  const px = x * freq, py = y * freq;
  const cx = Math.floor(px), cy = Math.floor(py);
  let m = 0;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const ix = cx + i + salt, iy = cy + j;
      if (hash12(ix * 1.37 + 0.5, iy * 1.37 + 0.5) > density) continue;
      const dx = cx + i + hash12(ix + 3.1, iy + 3.1) - px, dy = cy + j + hash12(ix + 7.7, iy + 7.7) - py;
      const r = 0.14 + 0.14 * hash12(ix + 11.3, iy + 11.3);
      m = Math.max(m, 1 - smoothstep(r * 0.6, r, Math.hypot(dx, dy)));
    }
  }
  return m;
}

/** How much of the steppe at physical tile (x, y) is dry grass, 0 to 1. */
export function grassAt(x: number, y: number): number {
  const broad = fbm(x * 0.05 + 2.3, y * 0.05 + 7.1, 4);
  const detail = vnoise(x * 0.37 + 5.1, y * 0.37 + 1.3);
  return smoothstep(0.5, 0.6, broad + (detail - 0.5) * 0.24);
}

/** The steppe's colour at physical tile (x, y), without relief shading (the board lights its own relief). */
export function steppe(x: number, y: number, out: number[]): void {
  const grass = grassAt(x, y);
  const gravel = smoothstep(0.66, 0.76, fbm(x * 0.09 + 9.2, y * 0.09 + 3.4, 3)) * (1 - grass);
  const tone = smoothstep(0.25, 0.8, vnoise(x * 0.21 + 1.1, y * 0.21 + 6.6));
  const straw = vnoise(x * 0.8 + 3.3, y * 0.8 + 2.2);
  const stone = vnoise(x * 1.9 + 0.7, y * 1.9 + 4.4);
  const tuft = specks(x, y, 1.6, 0.55, 17) * grass;
  const pebble = specks(x, y, 2.4, 0.3, 41) * (1 - grass);
  const grain = (hash12(Math.floor(x * 7), Math.floor(y * 7)) - 0.5) * 0.035;
  for (let c = 0; c < 3; c++) {
    let v = mix(mix(EARTH_DEEP[c]!, EARTH_LIGHT[c]!, tone), mix(STRAW_DRY[c]!, STRAW_GREEN[c]!, straw), grass);
    v = mix(v, mix(GRAVEL_DARK[c]!, GRAVEL_LIGHT[c]!, stone), gravel * 0.9);
    v = mix(v, v * 0.74, tuft * 0.7);
    out[c] = mix(v, PEBBLE[c]!, pebble * 0.6) + grain;
  }
}

const vec3 = (c: Rgb) => `vec3(${c.map(v => v.toFixed(4)).join(", ")})`;

/**
 * Water inside its own tiles only: the bank's bed showing through the shallows, deepening to blue, crossed by drifting
 * chop that catches the sky and the sun, with a lapping foam line exactly where it meets land. px is the tiles one
 * screen pixel covers: chop finer than that fades out instead of shimmering. glint is the sun on the surface, added
 * after lighting; it and the crests' bright edges are gone from far out (ground.ts GLINT_PX).
 */
const WATER_3D_GLSL = /* glsl */ `
uniform sampler2D uShore;
// x: tiles from the water's edge, positive over water, held to ${SHORE_NEAR} either side. y: tiles out over the water, to ${SHORE_FAR}.
vec2 d1Shore(vec2 tile) { return texture2D(uShore, tile / uMap).rg * vec2(${(2 * SHORE_NEAR).toFixed(1)}, ${SHORE_FAR.toFixed(1)}) - vec2(${SHORE_NEAR.toFixed(1)}, 0.0); }
// One layer of chop: a drifting noise surface's slope across the wind-drawn grid k, each crest longer than it is wide.
vec2 d1Chop(vec2 tile, mat2 k, vec2 drift, float px) {
  vec2 p = k * tile + drift, i = floor(p), f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0), du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  float a = hash12(i), b = hash12(i + vec2(1.0, 0.0)), c = hash12(i + vec2(0.0, 1.0)), d = hash12(i + vec2(1.0, 1.0));
  return (du * vec2(mix(b - a, d - c, u.y), mix(c - a, d - b, u.x))) * k / length(k[0]) * (1.0 - smoothstep(0.3, 0.9, length(k[0]) * px));
}
vec3 d1Water(vec2 tile, vec3 bed, vec3 view, float time, float px, out vec3 glint) {
  vec2 shore = d1Shore(tile);
  float patchy = vnoise(tile * 0.13 + vec2(time * 0.05, 4.1));
  vec2 slope = d1Chop(tile, mat2(0.62, -0.13, 0.27, 0.30), vec2(time * 0.35, 1.7), px) * 0.75
    + d1Chop(tile, mat2(1.15, -0.62, 0.84, 0.58), vec2(time * 0.55, 8.3), px) * 0.65
    + d1Chop(tile, mat2(2.9, -0.55, 0.9, 1.5), vec2(time * 0.9, 3.1), px) * 0.5
    + d1Chop(tile, mat2(4.6, -3.1, 4.4, 2.6), vec2(time * 1.3, 5.9), px) * 0.38;
  slope *= 0.45 + 0.55 * smoothstep(0.0, 2.5, shore.y);
  // Depth: the bed fades out first in red, then in green.
  float deep = 1.0 - exp(-0.5 * shore.y);
  vec3 col = mix(mix(bed * vec3(0.72, 0.88, 0.84), vec3(0.24, 0.50, 0.52), 0.35 + 0.65 * smoothstep(0.0, 0.45, deep)),
    vec3(0.08, 0.27, 0.36), smoothstep(0.25, 0.95, deep));
  float lit = dot(slope, vec2(0.92, 0.40));
  col *= 1.0 + 0.16 * lit + 0.22 * (patchy - 0.5);
  col += vec3(0.06, 0.10, 0.11) * smoothstep(0.5, 1.7, lit) * uGlint;
  // A low eye sees more sky in the surface.
  col = mix(col, vec3(0.50, 0.63, 0.70), 0.55 * pow(1.0 - clamp(view.y, 0.0, 1.0), 3.0));
  // The bank toward the sun stands above the water and shades it.
  float shade = 1.0 - smoothstep(-0.4, 0.3, d1Shore(tile - vec2(0.92, 0.40) * 0.7).x);
  col *= 1.0 - 0.34 * shade;
  // The sun, from the key light's quarter but higher, on the faces turned to it.
  vec3 normal = normalize(vec3(-slope.x, 2.3, slope.y));
  float sun = pow(max(dot(normal, normalize(vec3(-0.62, 0.72, 0.27) + view)), 0.0), 90.0);
  glint = vec3(1.0, 0.96, 0.86) * sun * (0.25 + 0.75 * smoothstep(0.35, 0.7, patchy)) * (1.0 - shade) * smoothstep(0.4, 2.0, shore.y) * 0.55 * uGlint;
  // Foam laps a little way out from the edge, broken by noise, and never thinner than a pixel.
  float frayed = vnoise(tile * 2.6 + vec2(time * 0.25, -time * 0.18));
  float lap = 0.13 + 0.07 * sin(time * 0.9 + 6.0 * vnoise(tile * 0.35)) + 0.16 * (frayed - 0.5) + 0.5 * px;
  float foam = (1.0 - smoothstep(lap * 0.55, lap + 0.08, shore.x)) * (0.45 + 0.55 * smoothstep(0.35, 0.65, vnoise(tile * 0.9 + vec2(4.7, time * 0.12))));
  return mix(col, vec3(0.80, 0.88, 0.85), foam * 0.6);
}
`;

/**
 * The 3D ground's added helpers, after Current's (board3d/ground.ts defs), in the match's colony washes: for two
 * colonies exactly the two-colony helpers; a four-colony match's also wash colonies 2 and 3.
 */
const definitions3d = (colonies: number) => /* glsl */ `
#ifdef AW_GROUND
${NOISE_GLSL}
${colonies > 2
    ? `vec3 d1Hue(vec4 s) {\n${laterColonies(vec3(hue(2)), vec3(hue(3)))}  return mix(${vec3(hue(1))}, ${vec3(hue(0))}, step(0.75, s.r));\n}`
    : `vec3 d1Hue(vec4 s) { return mix(${vec3(hue(1))}, ${vec3(hue(0))}, step(0.75, s.r)); }`}
// Depth inside held land at this point, in tiles from the land's edge: the tiles' depths (alpha) eased between tile
// centres, so the wash has no tile steps; the edge against another colony is read exactly from its edge flags.
float d1Depth(vec4 s, float eased, vec2 local) {
  vec4 edges = mod(floor(floor(s.g * 255.0 + 0.5) / vec4(1.0, 2.0, 4.0, 8.0)), 2.0);
  vec4 toEdge = mix(vec4(9.0), vec4(local.x, 1.0 - local.x, local.y, 1.0 - local.y), edges);
  return max(0.0, min(eased * ${OWNED_DEPTH_TILES.toFixed(1)} - 0.5, min(min(toEdge.x, toEdge.y), min(toEdge.z, toEdge.w))));
}
// Held land: a light wash inside, deepening over its last tiles to a drawn line in the colony's colour where it ends.
vec3 d1Owned(vec4 s, vec3 soil, float depth) {
  vec3 hue = d1Hue(s);
  float rim = 1.0 - smoothstep(0.0, 2.6, depth);
  vec3 held = mix(soil, hue, 0.2 + 0.2 * rim);
  held = mix(held, hue * 0.82, 0.78 * (1.0 - smoothstep(0.1, 0.26, depth)));
  return mix(soil, held, s.b);
}
${WATER_3D_GLSL}
#endif
`;

/**
 * The 3D ground's colour before lighting, in place of the plain code: the baked steppe, the wash, trails, the seam,
 * water. Beyond the playable bounds the ground is one plain shade, the steppe's in-bounds mean (ground.ts). The trail
 * ink marks any colony's traffic alike: a four-colony match takes the strongest of its four colonies' channels (channel
 * c of the trail texture is colony c's); a two-colony match's code is unchanged.
 */
const diffuse3d = (colonies: number) => /* glsl */ `
#ifdef AW_GROUND
vec2 awTile = vec2(vPositionW.x, uMap.y - vPositionW.z);
vec2 awUV = awTile / uMap;
float awPx = max(fwidth(awTile.x), fwidth(awTile.y));
vec3 awCol = uOffboardSoil, awGlint = vec3(0.0);
if (awUV.x >= 0.0 && awUV.y >= 0.0 && awUV.x < 1.0 && awUV.y < 1.0) {
  vec2 awMirror = uMap - abs(mod(awTile, 2.0 * uMap) - uMap);
  vec3 awSoil = texture2D(uSoil, (awMirror + uSoilMargin) / (uMap + 2.0 * uSoilMargin)).rgb;
  vec2 awWaterCell = clamp(floor(awMirror), vec2(0.0), uMap - 1.0);
  float awWet = texture2D(uWater, (awWaterCell + 0.5) / uMap).r;
  vec2 awCell = clamp(floor(awTile), vec2(0.0), uMap - 1.0);
  vec2 awCentre = (awCell + 0.5) / uMap;
  vec2 awLocal = awTile - awCell;
  vec4 awA = texture2D(uA, awCentre);
  vec4 awB = texture2D(uB, awCentre);
  awCol = mix(d1Owned(awA, awSoil, d1Depth(awA, texture2D(uA, awUV).a, awLocal)), d1Owned(awB, awSoil, d1Depth(awB, texture2D(uB, awUV).a, awLocal)), uBlend);
  vec2 awTrailCell = clamp(floor(awTile * ${TRAIL_RES.toFixed(1)}), vec2(0.0), uMap * ${TRAIL_RES.toFixed(1)} - 1.0);
${colonies > 2 ? "  vec4 awTrail = texture2D(uTrail, (awTrailCell + 0.5) / (uMap * " + TRAIL_RES.toFixed(1) + "));" : "  vec2 awTrail = texture2D(uTrail, (awTrailCell + 0.5) / (uMap * " + TRAIL_RES.toFixed(1) + ")).rg;"}
  vec2 awTrailLocal = awTile * ${TRAIL_RES.toFixed(1)} - awTrailCell - 0.5;
  float awStroke = 1.0 - smoothstep(0.28, 0.4, max(abs(awTrailLocal.x), abs(awTrailLocal.y)));
  awCol *= 1.0 - 0.3 * smoothstep(0.04, 0.32, ${colonies > 2 ? "max(max(awTrail.r, awTrail.g), max(awTrail.b, awTrail.a))" : "max(awTrail.r, awTrail.g)"}) * awStroke * uTrails;
  float awLine = awBorder(awA, awLocal) * (1.0 - uBlend) + awBorder(awB, awLocal) * uBlend;
  awCol = mix(awCol, vec3(0.11, 0.09, 0.07), clamp(awLine, 0.0, 1.0) * 0.75 * uFrontOn);
  if (awWet > 0.5) {
    awCol = d1Water(awMirror, awSoil, viewDirectionW, uTime, awPx, awGlint);
    normalW = vec3(0.0, 1.0, 0.0); // Water lies level whatever the relief under it.
  } else {
    float awInland = -d1Shore(awMirror).x;
    // The bank is damp beside the water.
    if (awInland < 1.5) awCol *= 1.0 - 0.3 * (1.0 - smoothstep(0.15, 1.0, awInland + 0.7 * (vnoise(awMirror * 1.3) - 0.5)));
  }
}
if (awUV.x < 0.0 || awUV.y < 0.0 || awUV.x >= 1.0 || awUV.y >= 1.0) awCol *= 0.62;
baseColor.rgb = awCol;
#endif
`;

/** The steppe look; the HUD sets it on mount and clears it when it unmounts (board-look.ts). */
export const STEPPE_LOOK: BoardLook = {
  id: 1,
  board3d: {
    soil: steppe,
    ground: (point, current, colonies = 2) => point === "definitions" ? current + definitions3d(colonies) : point === "diffuse" ? diffuse3d(colonies)
      // The sun on the water, before the fog of a colony's view covers it.
      : current.replace("#ifdef AW_GROUND\n", "#ifdef AW_GROUND\ncolor.rgb += awGlint;\n"),
    grass: grassAt,
    rock: [0.56, 0.53, 0.48],
    // Low sun from the same quarter as the plain board's key, warm where it lands, with the sky's blue left in the shade.
    light: {
      direction: [0.8, -0.56, -0.42],
      key: [1.0, 0.91, 0.76], keyIntensity: 1.5, fill: [0.72, 0.84, 1.0], fillGround: [0.36, 0.3, 0.23], fillIntensity: 0.52,
      shadowDarkness: 0.18, contrast: 1.1, saturation: 14, vignetteWeight: 0.9,
    },
  },
};

