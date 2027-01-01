/**
 * An anthill's shape, built here in code like every mesh of the 3D board: a dug-out mound with its entrance crater, the
 * loose soil spilled round its foot and the ring of colony-coloured stones bedded in that soil. Everything stands on the
 * relief under it, so no side of the nest floats above a slope or sinks into it.
 *
 * The mound is only ever carved into the half-ellipsoid the ants stand on (ground.ts standAt), never raised above it, so
 * no ant walks through the soil. The sun's shadow on the spilled soil is baked in, which costs nothing per frame and
 * shows at every quality tier.
 */
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData.js";
import { hash12, vnoise } from "./noise.ts";

/** The mound's radius and height, in physical tiles. */
export const MOUND_R = 1.7, MOUND_H = 0.55;
/** The mound's base lies this far under the relief at the nest's tile. */
export const MOUND_SINK = 0.05;
/** The entrance, off the mound's top on the side away from the queen: its centre (x east, z north), the hole's radius and its height over the relief, clear of any seeds lying under the nest. */
const ENTRANCE = { x: -0.6, z: 0.25, r: 0.35, floor: 0.24, depth: 0.3 } as const;

type Rgb = readonly [number, number, number];
/** Dug soil: dry on the flanks, damp and darker where it was just carried out. */
const DRY: Rgb = [0.5, 0.38, 0.25], DAMP: Rgb = [0.25, 0.17, 0.11];
/** The way the board look's sun shines along the ground (ui/steppe-look.ts light.direction), and how far it drops per tile. */
const SUN = { x: 0.885, z: -0.465, drop: 0.62 } as const;
const SHADE = 0.4;
const SECTORS = 56, RINGS = 20, APRON = 9;
const STONES = 44, GRAINS = 90, HOLE_SIDES = 18;
const HOLE: Rgb = [0, 0, 0];

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const smoothstep = (a: number, b: number, v: number) => { const t = clamp((v - a) / (b - a)); return t * t * (3 - 2 * t); };
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const dome = (d: number) => MOUND_H * Math.sqrt(Math.max(0, 1 - d * d));
const toEntrance = (x: number, z: number) => Math.hypot(x - ENTRANCE.x, z - ENTRANCE.z);

/** The board's sides as seen from a nest, in physical tiles: x east, z north. */
export interface Sides { west: number; east: number; south: number; north: number }

class Shape {
  readonly positions: number[] = [];
  readonly indices: number[] = [];
  readonly colors: number[] = [];
  /** onto brings a point past the board's side back to it, so whatever would hang over the side is cut flush with it. */
  constructor(private readonly onto: (x: number, z: number) => [number, number]) {}
  vertex(x: number, y: number, z: number, [r, g, b]: Rgb, alpha = 1): number {
    const [cx, cz] = this.onto(x, z);
    this.positions.push(cx, y, cz);
    this.colors.push(r, g, b, alpha);
    return this.positions.length / 3 - 1;
  }
  /** Joins two rings of SECTORS vertices, the inner one starting at a and the outer at b. */
  band(a: number, b: number): void {
    for (let i = 0; i < SECTORS; i++) {
      const j = (i + 1) % SECTORS;
      this.indices.push(a + i, b + i, a + j, a + j, b + i, b + j);
    }
  }
  /** A small six-sided stone on its flat underside, darker where it meets the soil; no two faces share a vertex, so each catches the light on its own. */
  stone(x: number, y: number, z: number, r: number, height: number, turn: number, colour: Rgb, salt: number): void {
    const foot: Rgb = [colour[0] * 0.7, colour[1] * 0.7, colour[2] * 0.7];
    const ring = (k: number, reach: number, rise: number) => {
      const a = turn + (k % 6) * Math.PI / 3, wide = r * reach * (0.82 + 0.36 * hash12(salt + (k % 6) * 1.7, rise * 9 + 2.3));
      return [x + Math.cos(a) * wide, y + height * rise, z + Math.sin(a) * wide] as const;
    };
    const top = [x, y + height, z] as const;
    const face = (...points: (readonly [number, number, number])[]) => {
      for (const p of points) this.indices.push(this.vertex(...p, p[1] === y ? foot : colour));
    };
    for (let k = 0; k < 6; k++) {
      const a = ring(k, 1, 0), b = ring(k + 1, 1, 0), c = ring(k, 0.66, 0.74), d = ring(k + 1, 0.66, 0.74);
      face(a, b, c);
      face(c, b, d);
      face(c, d, top);
    }
  }
  data(scale: number): VertexData {
    const out = new VertexData(), normals: number[] = [];
    out.positions = this.positions.map(v => v * scale);
    VertexData.ComputeNormals(out.positions, this.indices, normals);
    out.indices = this.indices; out.normals = normals; out.colors = this.colors;
    return out;
  }
}

/**
 * The meshes of an anthill about its mound's position. relief is the ground's height at x tiles east and z tiles
 * north of the nest, above the mound's base; sides are the board's, where the whole nest is cut flush; salt makes each
 * nest its own. Lengths are physical tiles; scale is the board's tiles per physical tile.
 */
export function anthill(relief: (x: number, z: number) => number, sides: Sides, colony: readonly number[], salt: number, scale: number): { mound: VertexData; spoil: VertexData; rim: VertexData; hole: VertexData } {
  const noise = (x: number, z: number, freq: number) => vnoise((x + 40) * freq + salt, (z + 40) * freq + salt * 0.37);
  /** How far the surface lies under the dome: clods and washed-out runnels, and the entrance's crater with its full-height lip. */
  const carved = (x: number, z: number): number => {
    const d = Math.hypot(x, z) / MOUND_R, c = toEntrance(x, z);
    const runnel = smoothstep(0.62, 0.9, vnoise(Math.atan2(z, x) * 4.5 + salt + 30, d * 1.6 + salt)) * smoothstep(0.35, 0.75, d);
    const clods = 0.055 * noise(x, z, 3.1) + 0.03 * noise(x, z, 7.3) + 0.03 * runnel;
    return Math.max(clods * smoothstep(0, 0.14, d) * smoothstep(0.5, 0.9, c), ENTRANCE.depth * (1 - smoothstep(0.22, 0.62, c)));
  };
  const surface = (x: number, z: number) => dome(Math.hypot(x, z) / MOUND_R) - carved(x, z);
  /** The dug soil's colour: damp round the entrance and in the hollows, nearly black down the hole. */
  const soil = (x: number, z: number): Rgb => {
    const c = toEntrance(x, z), wet = clamp(1 - smoothstep(0.45, 1.5, c) + carved(x, z) * 3 + (noise(x, z, 2.3) - 0.5) * 0.7);
    const tone = (0.86 + 0.28 * noise(x, z, 9.1)) * (1 - 0.7 * (1 - smoothstep(0.3, 0.55, c)));
    return [mix(DRY[0], DAMP[0], wet) * tone, mix(DRY[1], DAMP[1], wet) * tone, mix(DRY[2], DAMP[2], wet) * tone];
  };
  const onto = (x: number, z: number): [number, number] => [Math.min(sides.east, Math.max(sides.west, x)), Math.min(sides.north, Math.max(sides.south, z))];
  const onBoard = (x: number, z: number) => x > sides.west && x < sides.east && z > sides.south && z < sides.north;
  const at = (i: number, d: number): [number, number] => {
    const a = i * 2 * Math.PI / SECTORS;
    return onto(Math.cos(a) * d * MOUND_R, Math.sin(a) * d * MOUND_R);
  };

  const mound = new Shape(onto);
  for (let j = 0; j <= RINGS + 1; j++) {
    // Rings crowd towards the foot, where the dome is steepest; one more goes straight down into the ground.
    const d = j > RINGS ? 1 : Math.sin(j / RINGS * Math.PI / 2);
    for (let i = 0; i < SECTORS; i++) {
      const [x, z] = at(i, d);
      mound.vertex(x, j > RINGS ? Math.min(0, relief(x, z)) - 0.15 : surface(x, z), z, soil(x, z));
    }
    if (j > 0) mound.band((j - 1) * SECTORS, j * SECTORS);
  }

  /** The spilled soil's height: from the mound's flank down to the relief in a hollow curve. */
  const INNER = 0.78, SPILL = 0.54;
  const spilled = (x: number, z: number): number => {
    const d = Math.hypot(x, z) / MOUND_R, t = clamp((d - INNER) / SPILL), k = MOUND_R * INNER / Math.max(0.01, d * MOUND_R);
    const floor = relief(x, z), rise = Math.max(0, surface(x * k, z * k) - relief(x * k, z * k));
    return floor + 0.03 + rise * (1 - t) ** 1.7 + 0.04 * noise(x, z, 3.7) * Math.min(t * 4, 1 - t);
  };
  /** The mound's shadow where the spilled soil lies, 0 to 1, soft at its edge. */
  const shaded = (x: number, z: number): number => {
    const floor = spilled(x, z);
    let over = -1;
    for (let s = 0.1; s < 2.6; s += 0.1) {
      const d = Math.hypot(x - SUN.x * s, z - SUN.z * s) / MOUND_R;
      if (d < 1) over = Math.max(over, dome(d) - floor - SUN.drop * s);
    }
    return smoothstep(0, 0.16, over);
  };
  const spoil = new Shape(onto);
  for (let j = 0; j <= APRON; j++) {
    for (let i = 0; i < SECTORS; i++) {
      const a = i * 2 * Math.PI / SECTORS, lee = Math.max(0, Math.cos(a) * SUN.x + Math.sin(a) * SUN.z);
      const [x, z] = at(i, mix(INNER, 1.5 + 0.45 * lee ** 2, j / APRON));
      const d = Math.hypot(x, z) / MOUND_R;
      // Loose soil thins out raggedly into the ground around it.
      const cover = j === APRON ? 0 : 1 - smoothstep(0.35, 1, (d - INNER) / SPILL + (noise(x, z, 2.9) - 0.5) * 0.7);
      const lit = 1 - SHADE * shaded(x, z) * (j === APRON ? 0 : 1);
      const alpha = 1 - (1 - cover) * lit, k = alpha > 0 ? cover * lit / alpha : 0;
      const [r, g, b] = soil(x, z);
      spoil.vertex(x, spilled(x, z), z, [r * k, g * k, b * k], alpha);
    }
    if (j > 0) spoil.band((j - 1) * SECTORS, j * SECTORS);
  }
  const top = (x: number, z: number) => Math.hypot(x, z) < MOUND_R * INNER ? surface(x, z) : spilled(x, z);
  for (let i = 0; i < GRAINS; i++) {
    const a = hash12(i + salt, 1.3) * 2 * Math.PI, d = 0.5 + 0.95 * Math.sqrt(hash12(i + salt, 5.9));
    const x = Math.cos(a) * d * MOUND_R, z = Math.sin(a) * d * MOUND_R;
    if (toEntrance(x, z) < 0.6 || !onBoard(x, z)) continue;
    const r = 0.04 + 0.055 * hash12(i + salt, 8.1), tone = 0.75 + 0.6 * hash12(i + salt, 3.7);
    spoil.stone(x, top(x, z) - r * 0.3, z, r, r * 1.3, a, [DRY[0] * tone, DRY[1] * tone, DRY[2] * tone], i + salt);
  }

  // The colony's ring: stones set side by side in the spilled soil, each its own shade of the colony's colour (the
  // material's, deepened here so that full sun does not bleach it to another hue).
  const rim = new Shape(onto), bright = Math.max(...colony);
  const deep = colony.map(v => mix(1, v / bright, 0.6)) as [number, number, number];
  for (let i = 0; i < STONES; i++) {
    const jitter = hash12(i + salt, 2.9) - 0.5, a = (i + jitter * 0.35) * 2 * Math.PI / STONES;
    const x = Math.cos(a) * (MOUND_R * 1.04 + jitter * 0.05), z = Math.sin(a) * (MOUND_R * 1.04 + jitter * 0.05);
    if (!onBoard(x, z)) continue;
    const tone = 0.84 + 0.16 * hash12(i + salt, 6.1), r = 0.115 + 0.07 * hash12(i + salt, 4.3);
    rim.stone(x, spilled(x, z) - 0.03, z, r, r * 0.8, a + jitter, [tone * deep[0], tone * deep[1], tone * deep[2]], i * 3 + salt);
  }

  // The dark down the entrance: a flat disc in its crater.
  const hole = new Shape(onto), floor = ENTRANCE.floor + MOUND_SINK, middle = hole.vertex(ENTRANCE.x, floor, ENTRANCE.z, HOLE);
  for (let i = 0; i < HOLE_SIDES; i++) {
    const a = i * 2 * Math.PI / HOLE_SIDES;
    hole.vertex(ENTRANCE.x + Math.cos(a) * ENTRANCE.r, floor, ENTRANCE.z + Math.sin(a) * ENTRANCE.r, HOLE);
    hole.indices.push(middle, middle + 1 + i, middle + 1 + (i + 1) % HOLE_SIDES);
  }
  return { mound: mound.data(scale), spoil: spoil.data(scale), rim: rim.data(scale), hole: hole.data(scale) };
}
