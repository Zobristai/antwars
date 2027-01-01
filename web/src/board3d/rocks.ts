/** Static streamed boulders. One non-pickable mesh, rebuilt only when terrain changes.
 * No map/seed lookup, shadows, actors or obstacles outside the playable board; the board look
 * (board-look.ts) recolours them and lets them cast shadows (main3d.ts). */
import { Color3 } from "@babylonjs/core/Maths/math.color.js";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial.js";
import { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData.js";
import type { Scene } from "@babylonjs/core/scene.js";
import type { BoardLook3d } from "../board-look.ts";
import type { Frame } from "../buffer.ts";
import type { StreamTerrain } from "../terrain.ts";
import type { Ground } from "./ground.ts";
import { hash12 } from "./noise.ts";

type Point = readonly [number, number, number];
/** Corners around a stone. */
const SIDES = 9;
/** A stone's rings from the soil up: half-width as a share of its room, height in physical tiles, and brightness (dark where it meets the soil). */
const RINGS = [[0.9, -0.1, 0.5], [1, 0.16, 0.82], [0.84, 0.48, 0.96], [0.48, 0.72, 1.04]] as const;
const PEAK = 0.8;
/** Triangles in a stone: two a side between each pair of rings, one a side to the peak. */
export const STONE_TRIANGLES = SIDES * (2 * RINGS.length - 1);
/** Stones in a boulder: a long footprint holds a row of them, a square one a single stone. */
export const stonesIn = (width: number, height: number): number => Math.min(3, Math.round(Math.max(width, height) / Math.min(width, height)));

/** Current's boulder colour. */
const ROCK_RGB = [0.36, 0.38, 0.4] as const;
/**
 * How bright a stone is drawn under a look's sun, in its brightest channel: as lit up to PALE, and from there ever closer
 * to PALEST, clearly short of white, so the sunniest faces still differ from one another.
 */
export const PALE = 0.68, PALEST = 0.84;
const toned = (lit: number) => lit <= PALE ? lit : PALEST - (PALEST - PALE) * Math.exp((PALE - lit) / (PALEST - PALE));

/** How bright a look's sun and sky make its boulders, in the brightest channel, where a surface faces nx, ny, nz. */
export function rockLit({ rock, light }: BoardLook3d, nx: number, ny: number, nz: number): number {
  const [dx, dy, dz] = light.direction, sun = Math.max(0, -(nx * dx + ny * dy + nz * dz) / Math.hypot(dx, dy, dz));
  const sky = 0.5 + 0.5 * ny;
  return Math.max(...rock.map((c, k) => c * (light.key[k]! * light.keyIntensity * sun + (light.fill[k]! * sky + light.fillGround[k]! * (1 - sky)) * light.fillIntensity)));
}

export class Rocks3D {
  readonly mesh: Mesh;
  private terrain: StreamTerrain;
  private look: BoardLook3d | null = null;
  private readonly material: StandardMaterial;

  constructor(scene: Scene, private readonly ground: Ground) {
    this.mesh = new Mesh("rock-obstacles", scene);
    const material = new StandardMaterial("rock-obstacles", scene);
    material.diffuseColor = new Color3(...ROCK_RGB);
    material.specularColor = new Color3(0.04, 0.04, 0.04);
    this.material = material;
    this.mesh.material = material;
    this.mesh.isPickable = false;
    this.mesh.receiveShadows = true;
    this.mesh.setEnabled(false);
  }

  /** The board look's boulder colour and light (board-look.ts), or the plain colour with none. */
  setLook(look: BoardLook3d | null): void {
    const [r, g, b] = look?.rock ?? ROCK_RGB;
    this.material.diffuseColor.set(r, g, b);
    this.look = look;
    // Drawn again on the next update, its palest faces measured against this light.
    this.terrain = undefined;
  }

  update(frame: Pick<Frame, "board">): void {
    const terrain = frame.board?.setup.terrain;
    if (terrain === this.terrain) return;
    this.terrain = terrain;
    const positions: number[] = [], indices: number[] = [], normals: number[] = [], colors: number[] = [];
    for (const [x, y, width, height, appearance] of terrain?.rocks ?? []) {
      // Wire geometry is authoritative. Invalid/outside footprints are never drawn as scenery.
      if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(width) || !Number.isInteger(height) ||
          width < 1 || height < 1 || width > 15 || height > 15 ||
          x < 0 || y < 0 || x + width > this.ground.mapW || y + height > this.ground.mapH) continue;
      const mirrored = (appearance & 128) !== 0;
      const turn = (appearance & 31) * 2 * Math.PI / 32;
      const scale = 0.9 + ((appearance >> 5) & 3) * 0.1 / 3;
      const count = stonesIn(width, height);
      for (let stone = 0; stone < count; stone++) {
        // A mirrored pair of boulders shares its seed, so the two halves of a map stay mirror images.
        const chance = (n: number) => hash12((appearance & 127) * 5.3 + stone * 31.7, n * 1.9 + 0.7);
        // Its room in the footprint, as centre and half-size shares; neighbours in a row overlap.
        const halfLong = count === 1 ? 0.5 : 0.66 / count, halfShort = 0.5 * (count === 1 ? 1 : 0.8 + 0.2 * chance(1));
        const along = count === 1 ? 0.5 : halfLong + (1 - 2 * halfLong) * stone / (count - 1);
        const across = 0.5 + (0.5 - halfShort) * (2 * chance(2) - 1);
        const [cx, cy, hx, hy] = width >= height ? [along, across, halfLong, halfShort] : [across, along, halfShort, halfLong];
        // Stones of a row differ in bulk and height, so it never reads as a row of equal teeth.
        const bulk = scale * (count === 1 ? 1 : 0.8 + 0.2 * chance(6));
        const tall = bulk * (count === 1 ? 1 : 0.66 + 0.34 * chance(3)) * this.ground.physicalScale;
        const project = (dx: number, dy: number, rise: number): Point => {
          const u = cx + dx * hx * bulk;
          const px = x + (mirrored ? 1 - u : u) * width, py = y + (cy + dy * hy * bulk) * height;
          return [px, this.ground.heightAt(px, py) + rise * tall, this.ground.mapH - py];
        };
        const rings = RINGS.map(([share, rise], r) => Array.from({ length: SIDES }, (_, i) => {
          const angle = turn + (i + 0.5 * chance(10 + i)) * 2 * Math.PI / SIDES, c = Math.cos(angle), s = Math.sin(angle);
          // A rounded square fills the footprint's corners, which are blocked too.
          const reach = share * (1 - 0.16 * chance(30 + r * SIDES + i)) * (c ** 4 + s ** 4) ** -0.25;
          return project(c * reach, s * reach, rise * (1 + 0.24 * (chance(80 + r * SIDES + i) - 0.5)));
        }));
        const peak = project(0.3 * (chance(4) - 0.5), 0.3 * (chance(5) - 0.5), PEAK);
        let facet = 0;
        // Outer faces must be front-facing for Babylon's culling. z = mapH - py reflects the outline once
        // and a mirrored rock reflects it again, so the two take opposite windings.
        const face = (...corners: [Point, number][]) => {
          const tone = 0.84 + 0.3 * chance(130 + facet++);
          for (const [point, light] of mirrored ? corners : corners.reverse()) {
            indices.push(positions.length / 3);
            positions.push(...point);
            // Sun-bleached on top, cooler and darker toward the soil.
            colors.push(tone * light, tone * light * 0.985, tone * light * (1.02 - 0.08 * light), 1);
          }
        };
        for (let i = 0; i < SIDES; i++) {
          const j = (i + 1) % SIDES;
          for (let r = 0; r + 1 < RINGS.length; r++) {
            const low = RINGS[r]![2], high = RINGS[r + 1]![2], a = rings[r]!, b = rings[r + 1]!;
            face([a[i]!, low], [a[j]!, low], [b[i]!, high]);
            face([a[j]!, low], [b[j]!, high], [b[i]!, high]);
          }
          const top = rings.at(-1)!, light = RINGS.at(-1)![2];
          face([top[i]!, light], [top[j]!, light], [peak, light]);
        }
      }
    }
    if (positions.length > 0) {
      const data = new VertexData();
      VertexData.ComputeNormals(positions, indices, normals);
      // Only a face the sun would bleach nearly white is toned down; every other keeps its tone.
      if (this.look) for (let v = 0; v < positions.length / 3; v++) {
        const lit = colors[v * 4]! * rockLit(this.look, normals[v * 3]!, normals[v * 3 + 1]!, normals[v * 3 + 2]!);
        for (let k = 0; k < 3; k++) colors[v * 4 + k]! *= toned(lit) / lit;
      }
      data.positions = positions; data.indices = indices; data.normals = normals; data.colors = colors;
      data.applyToMesh(this.mesh, true);
    }
    this.mesh.setEnabled(positions.length > 0);
  }
}
