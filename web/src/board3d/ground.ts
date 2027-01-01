/**
 * The 3D board's lit ground with relief (from the earlier Babylon.js prototype's ground):
 * one subdivided mesh displaced by heightAt, a StandardMaterial (so it takes the key light's
 * shadow map and the fill), and a material plugin that paints the baked soil, the territory
 * colour, distinct dark trails and a thin, light front into it. Exact tile ownership makes
 * regions read as areas. Only edges between opposing owned tiles get a border; neutral ground
 * never becomes a front, and the front adds no HDR glow to the scene's bloom pass.
 */
import { Constants } from "@babylonjs/core/Engines/constants.js";
import "@babylonjs/core/Engines/Extensions/engine.rawTexture.js";
import { Color3 } from "@babylonjs/core/Maths/math.color.js";
import { Matrix } from "@babylonjs/core/Maths/math.vector.js";
import type { Viewport } from "@babylonjs/core/Maths/math.viewport.js";
import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase.js";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial.js";
import { RawTexture } from "@babylonjs/core/Materials/Textures/rawTexture.js";
import { Texture } from "@babylonjs/core/Materials/Textures/texture.js";
import { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData.js";
import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine.js";
import { Material } from "@babylonjs/core/Materials/material.js";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines.js";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer.js";
import type { SubMesh } from "@babylonjs/core/Meshes/subMesh.js";
import type { Scene } from "@babylonjs/core/scene.js";
import { TRAIL_RES, trailTexels, type Frame } from "../buffer.ts";
import { FOG_ALPHA } from "../team-view.ts";
import { boardLook } from "../board-look.ts";
import { colonyRgb } from "../colony-palette.ts";
import { DETAIL_GLSL, DETAIL_TILES, groundDetail } from "./ground-detail.ts";
import { heightAt, soilAt } from "./noise.ts";
import { COLONY_LEVEL, NEUTRAL_LEVEL, OWNED_DEPTH_TILES, laterColonies } from "./owner-levels.ts";
import { SHORE_RES, WATER_GLSL, WaterMask, mirrorAxis, shoreField } from "../terrain.ts";
import type { Clip } from "../words.ts";

/** The rated names' colours (colony-palette.ts gives the match's own). */
export const COLONY_RGB = [
  [1.0, 0xb0 / 255, 0.0],
  [0.0, 0xc2 / 255, 1.0],
] as const;

/** The front occupies this fraction of a tile on each side of an opposing edge (0.24 tiles total). */
export const FRONT_HALF_WIDTH = 0.12;
/** Dark trail marks are bounded inside each fine-grid cell, not smeared over the tile fill. */
export const TRAIL_CELL_WIDTH = 0.8;

/** Retain a 25% playable-edge drop without halving already-dark soil before lighting. */
export const OFFBOARD_BRIGHTNESS = 0.75;
/** Keep a crisp playable edge; the broad atmospheric fade starts beyond this short outside band. */
export const EDGE_FADE_START_TILES = 1.5;
/** CSS px per physical tile up to which the sun's glints on the water are not drawn, and from which they are in full: from far out they shrink to streaks that read as rain. */
export const GLINT_PX = { none: 24, full: 56 } as const;
/** Fixed outer subdivisions per side: extending the backdrop must not multiply the dense mesh/texture budget. */
const OUTER_STEPS = 16;

/** The exterior joins the edge continuously and, across this band, falls away to a flat, featureless backdrop. */
export const OFFBOARD_FLATTEN_TILES = 2;
/**
 * The land is a raised piece of earth: across that band its surround falls this many physical tiles below the relief's
 * datum, so the playable rectangle ends at a bank, and the flat backdrop lies at its foot.
 */
export const OFFBOARD_DROP_TILES = 4;

/** Dense playable relief and its short transition; coarse flat ground beyond it. */
function groundAxis(length: number, per: number, denseMargin: number, margin: number): number[] {
  const outerStep = (margin - denseMargin) / OUTER_STEPS;
  return [
    ...Array.from({ length: OUTER_STEPS }, (_, i) => -margin + i * outerStep),
    ...Array.from({ length: (length + 2 * denseMargin) * per + 1 }, (_, i) => i / per - denseMargin),
    ...Array.from({ length: OUTER_STEPS }, (_, i) => length + denseMargin + (i + 1) * outerStep),
  ];
}

/**
 * Fractional vertex index on a nonuniform axis, clamped to its actual mesh extent. Nearly every query is on the board,
 * whose cells are all as wide as the middle one, so its cell is worked out from that width and only checked.
 */
function gridIndex(axis: readonly number[], value: number): number {
  const last = axis.length - 1, mid = last >> 1, start = axis[mid]!;
  if (value <= axis[0]!) return 0;
  if (value >= axis[last]!) return last;
  let lo = Math.max(0, Math.min(last - 1, mid + Math.floor((value - start) / (axis[mid + 1]! - start))));
  while (axis[lo]! > value) lo--;
  while (axis[lo + 1]! <= value) lo++;
  return lo + (value - axis[lo]!) / (axis[lo + 1]! - axis[lo]!);
}

/**
 * GLSL-100: R owner, G opposing-edge bits (left/right/up/down), B owned coverage, A depth inside the owner's land
 * (OWNED_DEPTH_TILES). For a match of two colonies
 * the code is exactly the two-colony ground's; a four-colony match's also colours colonies 2 and 3.
 */
const defs = (colonies: number) => /* glsl */ `
#ifdef AW_GROUND
uniform sampler2D uA;
uniform sampler2D uB;
uniform sampler2D uTrail;
uniform sampler2D uSoil;
uniform sampler2D uWater;
uniform sampler2D uFog;
uniform sampler2D uDetail;
${WATER_GLSL}
vec3 awColony(vec4 s) {
${colonies > 2 ? laterColonies("uC2", "uC3") : ""}  return mix(uC1, uC0 * 0.85, step(0.75, s.r));
}
vec3 awFill(vec4 s, vec3 soil) {
  // Reuse the mip-filtered, baked sub-tile grain: a scalar keeps colony hue intact.
  // Owned soil gets at most +/-5% variation; trails/front/water are composited later.
  float grain = clamp((soil.r - 0.44) / 0.44, -0.10, 0.10);
  vec3 owned = awColony(s) * 0.48 * (1.0 + grain * 0.5);
  return mix(soil, owned, 0.72 * s.b);
}
float awBorder(vec4 s, vec2 local) {
  float flags = floor(s.g * 255.0 + 0.5);
  vec4 edges = mod(floor(flags / vec4(1.0, 2.0, 4.0, 8.0)), 2.0);
  vec4 distanceToEdge = vec4(local.x, 1.0 - local.x, local.y, 1.0 - local.y);
  vec4 line = (1.0 - smoothstep(vec4(0.08), vec4(${FRONT_HALF_WIDTH.toFixed(2)}), distanceToEdge)) * edges;
  return max(max(line.x, line.y), max(line.z, line.w)) * s.b;
}
vec3 awBorderColour(vec4 s) {
  return mix(awColony(s), vec3(1.0), 0.18) * 0.65;
}
#endif
`;

/**
 * The ground's colour before lighting. The trail ink marks any colony's traffic alike: a four-colony match takes the
 * strongest of its four colonies' channels (channel c of the trail texture is colony c's); a two-colony match's code is
 * unchanged.
 */
const diffuse = (colonies: number) => /* glsl */ `
#ifdef AW_GROUND
vec2 awTile = vec2(vPositionW.x, uMap.y - vPositionW.z);
vec2 awUV = awTile / uMap;
// Only the playable board samples terrain. The exterior has one soil-derived albedo.
vec3 awCol = uOffboardSoil;
if (awUV.x >= 0.0 && awUV.y >= 0.0 && awUV.x < 1.0 && awUV.y < 1.0) {
  // Preserve the original in-bounds texture coordinates and water calculation.
  vec2 awMirror = uMap - abs(mod(awTile, 2.0 * uMap) - uMap);
  vec3 awSoil = texture2D(uSoil, (awMirror + uSoilMargin) / (uMap + 2.0 * uSoilMargin)).rgb;
  vec2 awWaterCell = clamp(floor(awMirror), vec2(0.0), uMap - 1.0);
  float awWet = texture2D(uWater, (awWaterCell + 0.5) / uMap).r;
  // Tile-centre samples prevent bilinear filtering/warp from streaking the solid fill or edge bits.
  vec2 awCell = clamp(floor(awTile), vec2(0.0), uMap - 1.0);
  vec2 awCentre = (awCell + 0.5) / uMap;
  vec2 awLocal = awTile - awCell;
  vec4 awA = texture2D(uA, awCentre);
  vec4 awB = texture2D(uB, awCentre);
  // Blend complete colours over time, not ownership scalars through a spurious neutral band.
  awCol = mix(awFill(awA, awSoil), awFill(awB, awSoil), uBlend);

  // Separately shaded, sub-tile trail marks. Each is at most 0.8 / TRAIL_RES = 0.2 tiles wide.
  vec2 awTrailCell = clamp(floor(awTile * ${TRAIL_RES.toFixed(1)}), vec2(0.0), uMap * ${TRAIL_RES.toFixed(1)} - 1.0);
  vec2 awTrailUV = (awTrailCell + 0.5) / (uMap * ${TRAIL_RES.toFixed(1)});
  vec2 awTrailLocal = awTile * ${TRAIL_RES.toFixed(1)} - awTrailCell - 0.5;
${colonies > 2 ? "  vec4 awTrail = texture2D(uTrail, awTrailUV);" : "  vec2 awTrail = texture2D(uTrail, awTrailUV).rg;"}
  float awStroke = 1.0 - smoothstep(0.28, ${(TRAIL_CELL_WIDTH / 2).toFixed(2)}, max(abs(awTrailLocal.x), abs(awTrailLocal.y)));
  float awInk = smoothstep(0.04, 0.32, ${colonies > 2 ? "max(max(awTrail.r, awTrail.g), max(awTrail.b, awTrail.a))" : "max(awTrail.r, awTrail.g)"}) * awStroke * uTrails;
  awCol *= 1.0 - 0.42 * awInk;

  // The light front is last, so trails cannot obscure it. No emissive band or broad bloom source.
  float awLineA = awBorder(awA, awLocal) * (1.0 - uBlend);
  float awLineB = awBorder(awB, awLocal) * uBlend;
  float awLine = awLineA + awLineB;
  vec3 awLineColour = (awBorderColour(awA) * awLineA + awBorderColour(awB) * awLineB) / max(awLine, 0.001);
  awCol = mix(awCol, awLineColour, awLine * uFrontOn);
  // Water replaces territory/front/trails only on its exact playable tiles.
  awCol = mix(awCol, awWaterColour(awMirror), awWet);
}
// A clear brightness step preserves the playable rectangle; only the ground beyond it fades.
if (awUV.x < 0.0 || awUV.y < 0.0 || awUV.x >= 1.0 || awUV.y >= 1.0) awCol *= ${OFFBOARD_BRIGHTNESS.toFixed(2)};
baseColor.rgb = awCol;
#endif
`;

/** The scene's clear colour (main3d.ts scene.clearColor): the page background the board sits on, #121719. */
export const CLEAR_RGB = [0x12 / 255, 0x17 / 255, 0x19 / 255] as const;

// Fade gradually beyond the clear playable-edge step, not in a narrow strip at the mesh's far end.
// The extended mesh ends outside the default/Whole board frame, where it matches the clear colour.
export const EMISSIVE = /* glsl */ `
#ifdef AW_GROUND
vec2 awEdgeUV = vec2(vPositionW.x, uMap.y - vPositionW.z) / uMap;
vec2 awEdge = max(max(-awEdgeUV, awEdgeUV - 1.0), 0.0) * uMap;
// A colony's point of view: its unseen playable tiles under the page background.
if (uFogOn > 0.5 && awEdgeUV.x >= 0.0 && awEdgeUV.y >= 0.0 && awEdgeUV.x < 1.0 && awEdgeUV.y < 1.0) {
  vec2 awFogCell = clamp(floor(awEdgeUV * uMap), vec2(0.0), uMap - 1.0);
  float awUnseen = 1.0 - texture2D(uFog, (awFogCell + 0.5) / uMap).r;
  color.rgb = mix(color.rgb, vec3(${CLEAR_RGB.map((c) => c.toFixed(6)).join(", ")}), ${FOG_ALPHA.toFixed(2)} * awUnseen);
}
// The bank beyond the playable rectangle: cut earth in faint layers, darkening with depth into the page background at its foot.
if (max(awEdge.x, awEdge.y) > 0.0) {
  float awDeep = clamp(-vPositionW.y / max(uDrop, 0.001), 0.0, 1.0);
  float awLayers = 0.88 + 0.12 * sin(vPositionW.y * 22.0 / max(uDrop, 0.001) + 1.2 * sin(vPositionW.x * 0.13 + vPositionW.z * 0.09));
  color.rgb = mix(color.rgb * awLayers * (1.0 - 0.45 * awDeep), vec3(${CLEAR_RGB.map((c) => c.toFixed(6)).join(", ")}), smoothstep(0.5, 1.0, awDeep));
}
color.rgb = mix(color.rgb, vec3(${CLEAR_RGB.map((c) => c.toFixed(6)).join(", ")}), smoothstep(${EDGE_FADE_START_TILES.toFixed(2)}, uMargin, max(awEdge.x, awEdge.y)));
#endif
`;

export class GroundPlugin extends MaterialPluginBase {
  values = {
    blend: 0,
    time: 0,
    glint: 1,
    trails: 1,
    front: 1,
    fog: 0,
  };
  textures: { a: Texture; b: Texture; trail: Texture; soil: Texture; water: Texture; shore: Texture; fog: Texture; detail: Texture };
  map: [number, number];
  margin: number;
  soilMargin: number;
  /** How far below the relief's datum the backdrop lies, in world units (OFFBOARD_DROP_TILES physical tiles). */
  drop = 0;
  /** The side, in tiles, of one repeat of the fine surface (ground-detail.ts). */
  grain = DETAIL_TILES;
  /** The in-bounds mean soil colour, derived again whenever the soil is baked again (Ground.relook). */
  offboardSoil: readonly [number, number, number];
  /** The match's colony count, from its setup (Ground.update): 2, or 4 in a four-colony match. */
  colonies = 2;

  constructor(material: Material, textures: GroundPlugin["textures"], map: [number, number], margin: number, soilMargin: number, offboardSoil: readonly [number, number, number]) {
    // AW_LOOK: the board look's id (board-look.ts), so a change of look builds a new shader; AW_COLONIES likewise.
    super(material, "AntwarGround", 200, { AW_GROUND: false, AW_LOOK: 0, AW_COLONIES: 2 });
    this.textures = textures;
    this.map = map;
    this.margin = margin;
    this.soilMargin = soilMargin;
    this.offboardSoil = offboardSoil;
    this._enable(true);
  }

  override prepareDefines(defines: MaterialDefines): void {
    defines.AW_GROUND = true;
    defines.AW_LOOK = boardLook()?.id ?? 0;
    defines.AW_COLONIES = this.colonies;
  }

  override getClassName(): string {
    return "AntwarGroundPlugin";
  }

  override getSamplers(samplers: string[]): void {
    samplers.push("uA", "uB", "uTrail", "uSoil", "uWater", "uShore", "uFog", "uDetail");
  }

  override getUniforms() {
    return {
      ubo: [
        { name: "uMap", size: 2, type: "vec2" },
        { name: "uMargin", size: 1, type: "float" },
        { name: "uSoilMargin", size: 1, type: "float" },
        { name: "uDrop", size: 1, type: "float" },
        { name: "uGrain", size: 1, type: "float" },
        { name: "uBlend", size: 1, type: "float" },
        { name: "uTrails", size: 1, type: "float" },
        { name: "uTime", size: 1, type: "float" },
        { name: "uGlint", size: 1, type: "float" },
        { name: "uFrontOn", size: 1, type: "float" },
        { name: "uFogOn", size: 1, type: "float" },
        { name: "uC0", size: 3, type: "vec3" },
        { name: "uC1", size: 3, type: "vec3" },
        { name: "uC2", size: 3, type: "vec3" },
        { name: "uC3", size: 3, type: "vec3" },
        { name: "uOffboardSoil", size: 3, type: "vec3" },
      ],
      fragment: `#ifdef AW_GROUND
uniform vec2 uMap; uniform float uMargin; uniform float uSoilMargin; uniform float uDrop; uniform float uGrain; uniform float uBlend; uniform float uTrails; uniform float uTime;
uniform float uFrontOn; uniform float uFogOn; uniform vec3 uC0; uniform vec3 uC1; uniform vec3 uC2; uniform vec3 uC3; uniform vec3 uOffboardSoil;
uniform float uGlint;
#endif`,
    };
  }

  override bindForSubMesh(ubo: UniformBuffer, _scene: Scene, _engine: AbstractEngine, _subMesh: SubMesh): void {
    const v = this.values;
    ubo.updateFloat2("uMap", this.map[0], this.map[1], "");
    ubo.updateFloat("uMargin", this.margin);
    ubo.updateFloat("uSoilMargin", this.soilMargin);
    ubo.updateFloat("uDrop", this.drop);
    ubo.updateFloat("uGrain", this.grain);
    ubo.updateFloat("uBlend", v.blend);
    ubo.updateFloat("uTrails", v.trails);
    ubo.updateFloat("uTime", v.time);
    ubo.updateFloat("uGlint", v.glint);
    ubo.updateFloat("uFogOn", v.fog);
    ubo.updateFloat("uFrontOn", v.front);
    ubo.updateFloat3("uC0", ...colonyRgb(0), "");
    ubo.updateFloat3("uC1", ...colonyRgb(1), "");
    ubo.updateFloat3("uC2", ...colonyRgb(2), "");
    ubo.updateFloat3("uC3", ...colonyRgb(3), "");
    ubo.updateFloat3("uOffboardSoil", ...this.offboardSoil, "");
    ubo.setTexture("uA", this.textures.a);
    ubo.setTexture("uB", this.textures.b);
    ubo.setTexture("uTrail", this.textures.trail);
    ubo.setTexture("uSoil", this.textures.soil);
    ubo.setTexture("uWater", this.textures.water);
    ubo.setTexture("uShore", this.textures.shore);
    ubo.setTexture("uFog", this.textures.fog);
    ubo.setTexture("uDetail", this.textures.detail);
  }

  override getCustomCode(shaderType: string): { [pointName: string]: string } | null {
    if (shaderType !== "fragment") return null;
    const look = boardLook()?.board3d;
    const n = this.colonies, definitions = defs(n);
    if (look) {
      return { CUSTOM_FRAGMENT_DEFINITIONS: look.ground("definitions", definitions, n), CUSTOM_FRAGMENT_UPDATE_DIFFUSE: look.ground("diffuse", diffuse(n), n), CUSTOM_FRAGMENT_BEFORE_LIGHTS: DETAIL_GLSL, CUSTOM_FRAGMENT_BEFORE_FOG: look.ground("beforeFog", EMISSIVE, n) };
    }
    return { CUSTOM_FRAGMENT_DEFINITIONS: definitions, CUSTOM_FRAGMENT_UPDATE_DIFFUSE: diffuse(n), CUSTOM_FRAGMENT_BEFORE_LIGHTS: DETAIL_GLSL, CUSTOM_FRAGMENT_BEFORE_FOG: EMISSIVE };
  }
}

/**
 * The projection toScreen applies through Vector3.ProjectToRef(point, identity, vp, viewport), as the rows of a LINE
 * mark's groundSpan (words.ts Clip): ProjectToRef multiplies vp by the viewport's matrix and divides the point's X and Y
 * rows by its w row, so the same multiplication here gives the very sums it divides.
 */
export function screenClip(vp: Matrix, viewport: Viewport): Clip {
  const cw = viewport.width, ch = viewport.height, cx = viewport.x, cy = viewport.y;
  const toViewport = Matrix.FromValues(cw / 2.0, 0, 0, 0, 0, -ch / 2.0, 0, 0, 0, 0, 0.5, 0, cx + cw / 2.0, ch / 2.0 + cy, 0.5, 1);
  const m = new Matrix();
  Matrix.IdentityReadOnly.multiplyToRef(vp, m);
  m.multiplyToRef(toViewport, m);
  const a = m.m;
  return [[a[0]!, a[4]!, a[8]!, a[12]!], [a[1]!, a[5]!, a[9]!, a[13]!], [a[3]!, a[7]!, a[11]!, a[15]!]];
}

/** A nest mound as drawn: a half-ellipsoid centred at x, y (tiles) on base (world y), radius and height in world units. */
export interface Mound { x: number; y: number; base: number; radius: number; height: number }

/** Whether a mound lies within reach tiles of a tile point. Every ant asks this of every mound on every frame, so it takes no root. */
function touches(m: Mound, tx: number, ty: number, reach: number): boolean {
  const dx = tx - m.x, dy = ty - m.y, r = m.radius + reach;
  return dx * dx + dy * dy < r * r;
}

/** The height at a tile point where the ground is y high, or a mound's surface there where it is higher, read reach tiles nearer its top. */
function standOn(m: Mound, tx: number, ty: number, reach: number, y: number): number {
  if (!touches(m, tx, ty, reach)) return y;
  const dx = tx - m.x, dy = ty - m.y, d = Math.max(0, Math.sqrt(dx * dx + dy * dy) - reach) / m.radius;
  return Math.max(y, m.base + m.height * Math.sqrt(1 - d * d));
}

export class Ground {
  readonly mesh: Mesh;
  readonly plugin: GroundPlugin;
  private dataA: Uint8Array;
  private dataB: Uint8Array;
  /** Scratch for writeTerritory: each tile's depth inside its owner's land, in tiles. */
  private depth: Float32Array;
  private trailData: Uint8Array;
  private texA: RawTexture;
  private texB: RawTexture;
  private trailTex: RawTexture;
  readonly water: WaterMask;
  private waterTex: RawTexture;
  private shoreTex: RawTexture;
  private fogData: Uint8Array;
  private fogTex: RawTexture;
  private keyFog: object | null = null;
  private keyA: object | null = null;
  private keyB: object | null = null;
  private keyTrail: object | null = null;
  /** Original relief query grid, retained for every caller independently of the exterior mesh. */
  private heights: Float32Array;
  private xs: number[];
  private ys: number[];
  private gw: number;
  private gh: number;
  /**
   * The steepest the relief rises, world y per tile, in any direction anywhere (heightAt): a bound on how far the ground
   * between two points can stray from their heights, as a LINE mark's dots are bounded on screen (words.ts groundSpan).
   */
  readonly slope: number;
  /**
   * How far heightAt's own rounding reaches, in tiles, past u (|tx| + |ty|) at a tile point on the board (words.ts
   * Relief): within 4u |h| + u slope (|tx| + |ty| + reach) of the relief's height h there.
   */
  readonly reach: number;
  readonly margin: number;
  readonly mapW: number;
  readonly mapH: number;
  /** Bakes the soil again into its texture, with the board look current then. */
  private rebake: () => void;
  /** Each drawn nest mound (nests.ts), keyed per queen: centre in tiles, base height (world y), radius and height. */
  private readonly mounds = new Map<string, Mound>();
  /** The same mounds in a row: every ant goes through them on every frame. */
  private moundRow: Mound[] = [];
  /** lieAt's vertices by reach, three numbers each (NaN until measured), and its answer. */
  private readonly lies = new Map<number, Float32Array>();
  private readonly lie = new Float64Array(3);

  constructor(scene: Scene, mapW: number, mapH: number, readonly physicalScale = 1) {
    this.mapW = mapW;
    this.mapH = mapH;
    // Keep the original bake/mip footprint independent of the smaller geometry band.
    const soilMargin = Math.round(Math.max(mapW, mapH) * 0.25);
    const denseMargin = OFFBOARD_FLATTEN_TILES * physicalScale;
    // Two map spans cover the full frame, including tall phones, without moving the camera.
    const margin = Math.max(mapW, mapH) * 2;
    this.margin = margin;
    const per = mapW / physicalScale > 100 ? 2 : 3;
    // Preserve the original query grid for every heightAt caller (framing, actors and view).
    // Only the rendered exterior changes; querying it must not move the camera or scenery.
    this.xs = groundAxis(mapW / physicalScale, per, soilMargin / physicalScale, margin / physicalScale).map(x => x * physicalScale);
    this.ys = groundAxis(mapH / physicalScale, per, soilMargin / physicalScale, margin / physicalScale).map(y => y * physicalScale);
    this.gw = this.xs.length;
    this.gh = this.ys.length;
    this.heights = new Float32Array(this.gw * this.gh);
    for (let j = 0; j < this.gh; j++) for (let i = 0; i < this.gw; i++) {
      this.heights[j * this.gw + i] = heightAt(mirrorAxis(this.xs[i]!, mapW) / physicalScale, mirrorAxis(this.ys[j]!, mapH) / physicalScale) * physicalScale;
    }
    // Within a cell heightAt is bilinear, so its rise along x is at most its steeper edge along x, and likewise along y.
    let slope = 0;
    for (let j = 0; j + 1 < this.gh; j++) for (let i = 0; i + 1 < this.gw; i++) {
      const k = j * this.gw + i, h = this.heights;
      const a = h[k]!, b = h[k + 1]!, c = h[k + this.gw]!, d = h[k + this.gw + 1]!;
      const sx = Math.max(Math.abs(b - a), Math.abs(d - c)) / (this.xs[i + 1]! - this.xs[i]!);
      const sy = Math.max(Math.abs(c - a), Math.abs(d - b)) / (this.ys[j + 1]! - this.ys[j]!);
      slope = Math.max(slope, Math.hypot(sx, sy));
    }
    this.slope = slope;
    // At a point in cell k of an axis, gridIndex's k + f is rounded within u (k + 1) cells and f within 3u of a cell, so
    // heightAt reads a point within u cell (k + 4) of it along that axis, which past the point's own coordinate (at least
    // the cell's start, and 0, on the board) is the most below over the cells the board covers. Its bilinear sum is within
    // 4u |h| + 5u slope cell, the widest such cell.
    let reach = 0, widest = 0;
    for (const [axis, side] of [[this.xs, mapW], [this.ys, mapH]] as const) {
      let most = 0;
      for (let k = 0; k + 1 < axis.length; k++) {
        const a = axis[k]!, b = axis[k + 1]!;
        if (b <= 0 || a > side) continue;
        widest = Math.max(widest, b - a);
        most = Math.max(most, (b - a) * (k + 4) - Math.max(0, a));
      }
      reach += most;
    }
    this.reach = reach + 5 * widest;

    const xs = groundAxis(mapW / physicalScale, per, denseMargin / physicalScale, margin / physicalScale).map(x => x * physicalScale);
    const ys = groundAxis(mapH / physicalScale, per, denseMargin / physicalScale, margin / physicalScale).map(y => y * physicalScale);
    const gw = xs.length, gh = ys.length, sx = gw - 1, sy = gh - 1;
    const renderHeight = (x: number, y: number): number => {
      const distance = Math.max(-x, x - mapW, -y, y - mapH, 0) / physicalScale;
      const t = Math.min(1, distance / OFFBOARD_FLATTEN_TILES);
      const fall = t * t * (3 - 2 * t), floor = -OFFBOARD_DROP_TILES * physicalScale;
      return t === 1 ? floor : heightAt(Math.max(0, Math.min(mapW, x)) / physicalScale, Math.max(0, Math.min(mapH, y)) / physicalScale) * physicalScale * (1 - fall) + floor * fall;
    };

    // Mesh: a grid in world space (x = tile x, y up, z = mapH - tile y; Babylon is left-handed, so this keeps screen right = +x and up = +z looking down).
    const positions = new Float32Array(gw * gh * 3);
    for (let j = 0; j < gh; j++) {
      for (let i = 0; i < gw; i++) {
        const k = (j * gw + i) * 3;
        positions[k] = xs[i]!;
        positions[k + 1] = renderHeight(xs[i]!, ys[j]!);
        positions[k + 2] = mapH - ys[j]!;
      }
    }
    const indices = new Uint32Array(sx * sy * 6);
    let n = 0;
    for (let j = 0; j < sy; j++) {
      for (let i = 0; i < sx; i++) {
        const a = j * gw + i;
        const b = a + 1;
        const c = a + gw;
        const d = c + 1;
        // Winding for Babylon's left-handed, clockwise-front convention (world z = mapH - tile y).
        indices[n++] = a;
        indices[n++] = c;
        indices[n++] = b;
        indices[n++] = b;
        indices[n++] = c;
        indices[n++] = d;
      }
    }
    const normals = new Float32Array(positions.length);
    VertexData.ComputeNormals(positions, indices, normals);
    // The boundary's lit interior must not change when its exterior neighbours flatten.
    // Restore just the original one-cell ghost heights to obtain its old mirrored normals;
    // those ghost vertices are never rendered. All exterior normals keep the new geometry.
    const ghostPositions = positions.slice();
    const spacing = physicalScale / per;
    for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
      const x = xs[i]!, y = ys[j]!;
      const distance = Math.max(-x, x - mapW, -y, y - mapH, 0);
      if (distance > 0 && distance <= spacing + 1e-9) {
        ghostPositions[(j * gw + i) * 3 + 1] = heightAt(mirrorAxis(x, mapW) / physicalScale, mirrorAxis(y, mapH) / physicalScale) * physicalScale;
      }
    }
    const ghostNormals = new Float32Array(normals.length);
    VertexData.ComputeNormals(ghostPositions, indices, ghostNormals);
    for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
      const x = xs[i]!, y = ys[j]!;
      if (x >= 0 && x <= mapW && y >= 0 && y <= mapH && (x === 0 || x === mapW || y === 0 || y === mapH)) {
        const k = (j * gw + i) * 3;
        normals.set(ghostNormals.subarray(k, k + 3), k);
      }
    }
    const vd = new VertexData();
    vd.positions = positions;
    vd.indices = indices;
    vd.normals = normals;
    this.mesh = new Mesh("ground", scene);
    vd.applyToMesh(this.mesh, false);
    this.mesh.receiveShadows = true;

    // Keep every original soil texel/mip, including the border, for the playable board.
    const tpt = (mapW / physicalScale > 100 ? 5 : 8) / physicalScale;
    const swd = (mapW + 2 * soilMargin) * tpt;
    const shd = (mapH + 2 * soilMargin) * tpt;
    const soil = new Uint8Array(swd * shd * 4);
    const c = [0, 0, 0];
    // The board look (board-look.ts) colours the soil; with none it is soilAt. Each bake returns the in-bounds mean.
    const bake = (): [number, number, number] => {
      const colour = boardLook()?.board3d.soil ?? soilAt;
      const soilSum: [number, number, number] = [0, 0, 0];
      let soilSamples = 0;
      for (let y = 0; y < shd; y++) {
        for (let x = 0; x < swd; x++) {
          const tx = x / tpt - soilMargin, ty = y / tpt - soilMargin;
          colour(mirrorAxis(tx, mapW) / physicalScale, mirrorAxis(ty, mapH) / physicalScale, c);
          const k = (y * swd + x) * 4;
          soil[k] = Math.max(0, Math.min(255, c[0]! * 255));
          soil[k + 1] = Math.max(0, Math.min(255, c[1]! * 255));
          soil[k + 2] = Math.max(0, Math.min(255, c[2]! * 255));
          soil[k + 3] = 255;
          if (tx >= 0 && tx < mapW && ty >= 0 && ty < mapH) {
            soilSum[0] += soil[k]!; soilSum[1] += soil[k + 1]!; soilSum[2] += soil[k + 2]!;
            soilSamples++;
          }
        }
      }
      return soilSum.map(sum => sum / (soilSamples * 255)) as [number, number, number];
    };
    const offboardSoil = bake();
    // Texture rows run with tile y (v = tile y / height), matching how the shader samples.
    const soilTex = RawTexture.CreateRGBATexture(soil, swd, shd, scene, true, false, Constants.TEXTURE_TRILINEAR_SAMPLINGMODE);
    soilTex.wrapU = soilTex.wrapV = Texture.CLAMP_ADDRESSMODE;
    this.rebake = () => { this.plugin.offboardSoil = bake(); soilTex.update(soil); };

    this.dataA = new Uint8Array(mapW * mapH * 4);
    this.dataB = new Uint8Array(mapW * mapH * 4);
    this.depth = new Float32Array(mapW * mapH);
    this.trailData = new Uint8Array(mapW * TRAIL_RES * mapH * TRAIL_RES * 4);
    const mk = (d: Uint8Array, w: number, h: number) => {
      const t = RawTexture.CreateRGBATexture(d, w, h, scene, false, false, Constants.TEXTURE_BILINEAR_SAMPLINGMODE);
      t.wrapU = t.wrapV = Texture.CLAMP_ADDRESSMODE;
      return t;
    };
    this.texA = mk(this.dataA, mapW, mapH);
    this.texB = mk(this.dataB, mapW, mapH);
    this.trailTex = mk(this.trailData, mapW * TRAIL_RES, mapH * TRAIL_RES);
    this.water = new WaterMask(mapW, mapH);
    this.waterTex = mk(this.water.data, mapW, mapH);
    // All zero is a board with no water (shoreField); update measures the shore once the map is known.
    this.shoreTex = mk(new Uint8Array(mapW * SHORE_RES * mapH * SHORE_RES * 4), mapW * SHORE_RES, mapH * SHORE_RES);
    this.fogData = new Uint8Array(mapW * mapH * 4);
    this.fogTex = mk(this.fogData, mapW, mapH);

    const detail = groundDetail();
    const detailTex = RawTexture.CreateRGBATexture(detail.data, detail.size, detail.size, scene, true, false, Constants.TEXTURE_TRILINEAR_SAMPLINGMODE);
    detailTex.wrapU = detailTex.wrapV = Texture.WRAP_ADDRESSMODE;

    const mat = new StandardMaterial("ground", scene);
    mat.diffuseColor = new Color3(1, 1, 1);
    // Earth and territory are matte. Keep the shared key light and its shadows
    // unchanged for ants/nests. Water shares this material, so loses this lobe too;
    // its animated diffuse colour remains in the ground plugin.
    mat.specularColor = new Color3(0, 0, 0);
    this.plugin = new GroundPlugin(mat, { a: this.texA, b: this.texB, trail: this.trailTex, soil: soilTex, water: this.waterTex, shore: this.shoreTex, fog: this.fogTex, detail: detailTex }, [mapW, mapH], margin, soilMargin, offboardSoil);
    this.plugin.grain = DETAIL_TILES * physicalScale;
    this.plugin.drop = OFFBOARD_DROP_TILES * physicalScale;
    this.mesh.material = mat;
    this.mesh.isPickable = false;
    this.mesh.freezeWorldMatrix();
  }

  /**
   * The board look changed (board-look.ts): bake its soil, and mark the material so its next draw builds the shader
   * with the look's code (the plugin's AW_LOOK define changes with it).
   */
  relook(): void {
    this.rebake();
    this.mesh.material?.markAsDirty(Material.AllDirtyFlag);
  }

  /** Original ground height (world y), including its mirrored exterior query envelope. */
  heightAt(tx: number, ty: number): number {
    return this.heightIn(gridIndex(this.xs, tx), gridIndex(this.ys, ty));
  }

  /** heightAt by fractional vertex index (gridIndex). */
  private heightIn(fx: number, fy: number): number {
    const i = Math.min(this.gw - 2, Math.floor(fx));
    const j = Math.min(this.gh - 2, Math.floor(fy));
    const u = fx - i;
    const v = fy - j;
    const h = this.heights;
    const w = this.gw;
    const a = h[j * w + i]!;
    const b = h[j * w + i + 1]!;
    const c = h[(j + 1) * w + i]!;
    const d = h[(j + 1) * w + i + 1]!;
    return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v;
  }

  /**
   * Where the straight tile segment (ax, ay) to (bx, by) crosses a line of the relief's query grid, as fractions of the way
   * along it in order: between two of them heightAt is bilinear in tile x and y, as words.ts groundSpan follows it. Null
   * where it crosses more than most.
   */
  cuts(ax: number, ay: number, bx: number, by: number, most: number): number[] | null {
    const out: number[] = [];
    for (const [axis, a, b] of [[this.xs, ax, bx], [this.ys, ay, by]] as const) {
      if (a === b) continue;
      const lo = Math.min(a, b), hi = Math.max(a, b);
      // The first grid line past lo.
      let k = 0, k2 = axis.length;
      while (k < k2) {
        const mid = (k + k2) >>> 1;
        if (axis[mid]! <= lo) k = mid + 1;
        else k2 = mid;
      }
      for (; k < axis.length && axis[k]! < hi; k++) {
        if (out.length >= most) return null;
        out.push((axis[k]! - a) / (b - a));
      }
    }
    return out.sort((p, q) => p - q);
  }

  /** Record (or move) a nest mound the ants stand on; nests.ts keeps it in step with the mound it draws. */
  setMound(key: string, mound: Mound): void {
    if (this.mounds.get(key) === mound) return;
    this.mounds.set(key, mound);
    this.moundRow = [...this.mounds.values()];
  }
  /** Forget a mound that is no longer drawn. */
  removeMound(key: string): void {
    if (this.mounds.delete(key)) this.moundRow = [...this.mounds.values()];
  }

  /**
   * The height (world y) a body standing at tx, ty is drawn at: the relief, or a nest mound's surface where it is higher.
   * reach is the body's half-extent in tiles: the mound is read at the body's edge nearest its top, so a body on a slope
   * clears the mound everywhere, not just at its centre. Elsewhere this is exactly relief,
   * heightAt there, which a caller that has already read it passes.
   */
  standAt(tx: number, ty: number, reach = 0, relief = this.heightAt(tx, ty)): number {
    let y = relief;
    for (const m of this.moundRow) y = standOn(m, tx, ty, reach, y);
    return y;
  }

  /**
   * How a flat shape reach tiles either way lies on the ground at a tile point: a height clear of the bumps under it, and
   * the rise per tile toward +x and toward -y. The relief never changes, so each vertex is measured once per reach, and
   * between vertices the lie is bilinear, as heightAt is. Over a nest mound it is measured where it is instead. The next call
   * overwrites the answer.
   */
  lieAt(tx: number, ty: number, reach: number): Float64Array {
    const { lie, gw } = this, fx = gridIndex(this.xs, tx), fy = gridIndex(this.ys, ty);
    let onMound = false, middle = 0, east = 0, west = 0, north = 0, south = 0;
    for (const m of this.moundRow) {
      if (!touches(m, tx, ty, reach)) continue;
      if (!onMound) {
        onMound = true;
        middle = this.heightIn(fx, fy);
        east = this.heightIn(gridIndex(this.xs, tx + reach), fy); west = this.heightIn(gridIndex(this.xs, tx - reach), fy);
        north = this.heightIn(fx, gridIndex(this.ys, ty - reach)); south = this.heightIn(fx, gridIndex(this.ys, ty + reach));
      }
      middle = standOn(m, tx, ty, 0, middle);
      east = standOn(m, tx + reach, ty, 0, east); west = standOn(m, tx - reach, ty, 0, west);
      north = standOn(m, tx, ty - reach, 0, north); south = standOn(m, tx, ty + reach, 0, south);
    }
    if (onMound) { this.lay(reach, middle, east, west, north, south); return lie; }
    const sheet = this.lies.get(reach) ?? this.newLies(reach);
    const i = Math.min(gw - 2, Math.floor(fx)), j = Math.min(this.gh - 2, Math.floor(fy)), u = fx - i, v = fy - j;
    const a = (j * gw + i) * 3, c = a + gw * 3, wa = (1 - u) * (1 - v), wb = u * (1 - v), wc = (1 - u) * v, wd = u * v;
    if (Number.isNaN(sheet[a]! + sheet[a + 3]! + sheet[c]! + sheet[c + 3]!)) {
      for (const [vx, vy] of [[i, j], [i + 1, j], [i, j + 1], [i + 1, j + 1]] as const) {
        const x = this.xs[vx]!, y = this.ys[vy]!;
        this.lay(reach, this.heightAt(x, y), this.heightAt(x + reach, y), this.heightAt(x - reach, y), this.heightAt(x, y - reach), this.heightAt(x, y + reach));
        sheet.set(lie, (vy * gw + vx) * 3);
      }
    }
    lie[0] = sheet[a]! * wa + sheet[a + 3]! * wb + sheet[c]! * wc + sheet[c + 3]! * wd;
    lie[1] = sheet[a + 1]! * wa + sheet[a + 4]! * wb + sheet[c + 1]! * wc + sheet[c + 4]! * wd;
    lie[2] = sheet[a + 2]! * wa + sheet[a + 5]! * wb + sheet[c + 2]! * wc + sheet[c + 5]! * wd;
    return lie;
  }

  private newLies(reach: number): Float32Array {
    // One reach per caste at the ants' drawn length, which changes only with the board's size on screen.
    if (this.lies.size > 3) this.lies.clear();
    const sheet = new Float32Array(this.gw * this.gh * 3).fill(NaN);
    this.lies.set(reach, sheet);
    return sheet;
  }

  /** lieAt's answer from the ground's height under the shape's middle and under each of its sides. */
  private lay(reach: number, middle: number, east: number, west: number, north: number, south: number): void {
    this.lie[0] = Math.max(middle, (east + west) / 2, (north + south) / 2);
    this.lie[1] = (east - west) / (2 * reach);
    this.lie[2] = (north - south) / (2 * reach);
  }

  /**
   * 3D-only tile data: the owner's level (COLONY_LEVEL), exact edge bits against any other colony's tiles, owned
   * coverage, and in alpha the tile's depth inside its owner's land: the distance in tiles (two chamfer passes, a
   * diagonal step counting root two) from its centre to the nearest tile of another owner or of none, up to
   * OWNED_DEPTH_TILES; 0 on neutral ground. The board's own edge is not an end of the land. Owners: 0 neutral, colony + 1.
   */
  private writeTerritory(out: Uint8Array, owners: Uint8Array): void {
    const W = this.mapW;
    const H = this.mapH;
    // Another colony's tile; neutral ground is never a front.
    const rival = (j: number, owner: number) => owners[j] !== 0 && owners[j] !== owner;
    for (let i = 0; i < W * H; i++) {
      const owner = owners[i]!;
      const x = i % W;
      let edges = 0;
      if (owner !== 0) {
        if (x > 0 && rival(i - 1, owner)) edges |= 1;
        if (x + 1 < W && rival(i + 1, owner)) edges |= 2;
        if (i >= W && rival(i - W, owner)) edges |= 4;
        if (i + W < W * H && rival(i + W, owner)) edges |= 8;
      }
      out[i * 4] = owner === 0 ? NEUTRAL_LEVEL : COLONY_LEVEL[owner - 1]!;
      out[i * 4 + 1] = edges;
      out[i * 4 + 2] = owner === 0 ? 0 : 255;
    }
    const depth = this.depth;
    const step = (i: number, j: number, cost: number) => Math.min(depth[i]!, (owners[j] === owners[i] ? depth[j]! : 0) + cost);
    for (let i = 0; i < W * H; i++) {
      const x = i % W;
      depth[i] = owners[i] === 0 ? 0 : OWNED_DEPTH_TILES;
      if (owners[i] === 0) continue;
      if (x > 0) depth[i] = step(i, i - 1, 1);
      if (i >= W) {
        depth[i] = step(i, i - W, 1);
        if (x > 0) depth[i] = step(i, i - W - 1, Math.SQRT2);
        if (x + 1 < W) depth[i] = step(i, i - W + 1, Math.SQRT2);
      }
    }
    for (let i = W * H - 1; i >= 0; i--) {
      const x = i % W;
      if (owners[i] !== 0) {
        if (x + 1 < W) depth[i] = step(i, i + 1, 1);
        if (i + W < W * H) {
          depth[i] = step(i, i + W, 1);
          if (x + 1 < W) depth[i] = step(i, i + W + 1, Math.SQRT2);
          if (x > 0) depth[i] = step(i, i + W - 1, Math.SQRT2);
        }
      }
      out[i * 4 + 3] = Math.round((255 * depth[i]!) / OWNED_DEPTH_TILES);
    }
  }

  /** tilePx at the camera target in CSS px, as the food takes it, so a sharper screen shows the same water. */
  update(frame: Frame, timeMs: number, tilePx = Infinity): void {
    const v = this.plugin.values;
    v.blend = frame.blend;
    v.time = timeMs / 1000;
    v.glint = Math.min(1, Math.max(0, (tilePx * this.physicalScale - GLINT_PX.none) / (GLINT_PX.full - GLINT_PX.none)));
    // The colony count is the setup's (2, or 4 in a four-colony match); a change builds the ground's shader again.
    const colonies = frame.board?.setup.queens.length;
    if (colonies !== undefined && colonies !== this.plugin.colonies) {
      this.plugin.colonies = colonies;
      this.mesh.material?.markAsDirty(Material.MiscDirtyFlag);
    }
    if (this.water.update(frame.board?.setup.terrain)) {
      this.waterTex.update(this.water.data);
      this.shoreTex.update(shoreField(this.water));
    }
    if (this.keyA !== frame.territoryA || this.keyB !== frame.territoryB) {
      this.writeTerritory(this.dataA, frame.territoryA);
      this.writeTerritory(this.dataB, frame.territoryB);
      this.texA.update(this.dataA);
      this.texB.update(this.dataB);
      this.keyA = frame.territoryA;
      this.keyB = frame.territoryB;
    }
    v.fog = frame.fog === null ? 0 : 1;
    if (frame.fog !== null && this.keyFog !== frame.fog && frame.fog.length * 4 === this.fogData.length) {
      const fog = frame.fog;
      for (let i = 0; i < fog.length; i++) this.fogData[i * 4] = fog[i] === 1 ? 255 : 0;
      this.fogTex.update(this.fogData);
      this.keyFog = fog;
    }
    if (this.keyTrail !== frame.trails) {
      const t = frame.trails;
      const d = this.trailData;
      trailTexels(t, frame.board?.setup.queens.length ?? 2, d);
      this.trailTex.update(d);
      this.keyTrail = t;
    }
  }
}
