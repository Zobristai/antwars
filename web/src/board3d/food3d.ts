/** 3D food, by food.ts's amount and placement rules: each tile's pile is a small heap of seeds. Two reusable
 * thin-instance batches for all crumbs, not a mesh per tile: the seeds, and the soft shade each lays on the soil.
 * No shadow-map or post cost added to the phone budget. */
import { Constants } from "@babylonjs/core/Engines/constants.js";
import { BoundingInfo } from "@babylonjs/core/Culling/boundingInfo.js";
import { Color3 } from "@babylonjs/core/Maths/math.color.js";
import { Vector3 } from "@babylonjs/core/Maths/math.vector.js";
import { Material } from "@babylonjs/core/Materials/material.js";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial.js";
import { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData.js";
import "@babylonjs/core/Meshes/thinInstanceMesh.js";
import type { Scene } from "@babylonjs/core/scene.js";
import type { Frame } from "../buffer.ts";
import { FOOD, FOOD_SHADE, MAX_CRUMBS, crumbRadiusPx, foodPiles, pileCrumbs, pileGrowth, type Pile } from "../food.ts";
import { buildCrumbGeometry } from "./ants3d.ts";
import type { Ground } from "./ground.ts";

/** A crumb's radius in tiles once the camera is close: food.ts's ninth of a tile, no longer held to 4 CSS px, so a
 * close view shows seeds an ant could carry, not dust. The whole-board floor (1.6 CSS px) is food.ts's own. */
const CLOSE_RADIUS_TILES = 0.11;
/** Each seed's soft shade on the soil: how far it reaches in seed radii, how dark its centre is, and how far it is
 * pushed down-light, along the key light's ground direction (main3d.ts keyDir, world x and z). */
const SHADE = { reach: 2.1, alpha: 0.55, push: 0.5, stretch: 1.25, lightX: 0.915, lightZ: -0.403, rim: 8 } as const;
/** The seeds' tones, as factors on the leaf green: deep leaf to ripe yellow-green, never toward a colony's colour and
 * never above the leaf green itself, so a lit seed stays under the bloom pass's threshold. */
const DEEP = [0.72, 0.92, 0.72] as const;
const RIPE = [0.98, 1, 0.8] as const;

/** A stable 0..1 hash per crumb, so a pile keeps its look from frame to frame. */
function crumbHash(n: number): number {
  let h = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 0x1_0000_0000;
}

/** The shade's disc: flat, unit radius, dark at the centre and clear at the rim. */
function buildShadeGeometry(): VertexData {
  const positions = [0, 0, 0], colors = [0.02, 0.014, 0.008, SHADE.alpha], indices: number[] = [];
  for (let i = 0; i < SHADE.rim; i++) {
    const a = (i / SHADE.rim) * Math.PI * 2;
    positions.push(Math.cos(a), 0, Math.sin(a));
    colors.push(0.02, 0.014, 0.008, 0);
    indices.push(0, 1 + ((i + 1) % SHADE.rim), 1 + i);
  }
  const vd = new VertexData();
  vd.positions = positions; vd.indices = indices; vd.colors = colors;
  vd.normals = positions.map((_, i) => (i % 3 === 1 ? 1 : 0));
  return vd;
}

export class Food3D {
  readonly mesh: Mesh;
  /** The seeds' shade on the soil, one disc per crumb, shown and hidden with the seeds. */
  readonly shade: Mesh;
  readonly piles: Pile[] = [];
  /** Stable placement records, computed once by food.ts foodPiles for every board tile. */
  private readonly tilePiles: Pile[];
  private crumbCount = 0;
  private matrices = new Float32Array(0);
  private colors = new Float32Array(0);
  private shades = new Float32Array(0);
  private capacity = 0;
  private drawn: Uint32Array | null = null;
  private radius = 0;
  /** The soil's slope at each tile's pile, world y per world x and per world z, measured once (NaN until then). */
  private readonly slopes: Float32Array;

  constructor(scene: Scene, private readonly ground: Ground) {
    this.mesh = new Mesh("food-piles", scene);
    buildCrumbGeometry().applyToMesh(this.mesh, false);
    this.tilePiles = foodPiles(new Uint8Array(ground.mapW * ground.mapH).fill(1), ground.mapW);
    this.slopes = new Float32Array(ground.mapW * ground.mapH * 2).fill(NaN);
    const material = new StandardMaterial("food-piles", scene);
    material.diffuseColor = Color3.FromHexString(`#${FOOD.toString(16).padStart(6, "0")}`);
    material.emissiveColor = Color3.FromHexString(`#${FOOD_SHADE.toString(16).padStart(6, "0")}`);
    // A seed's waxy sheen: a small soft highlight from the key light.
    material.specularColor = new Color3(0.3, 0.32, 0.2);
    material.specularPower = 32;
    this.mesh.material = material;
    this.shade = new Mesh("food-shade", scene);
    buildShadeGeometry().applyToMesh(this.shade, false);
    const shade = new StandardMaterial("food-shade", scene);
    // Unlit: colour = emissive * vertex colour, alpha = the disc's own falloff.
    shade.disableLighting = true;
    shade.diffuseColor = new Color3(0, 0, 0);
    shade.emissiveColor = new Color3(1, 1, 1);
    shade.specularColor = new Color3(0, 0, 0);
    shade.alphaMode = Constants.ALPHA_COMBINE;
    shade.transparencyMode = Material.MATERIAL_ALPHABLEND;
    shade.disableDepthWrite = true;
    shade.backFaceCulling = false;
    shade.zOffset = -1; // beat the ground's relief, not the seeds or the ants
    this.shade.material = shade;
    this.shade.hasVertexAlpha = true;
    for (const mesh of [this.mesh, this.shade]) {
      mesh.isPickable = false;
      mesh.alwaysSelectAsActiveMesh = true;
      mesh.setBoundingInfo(new BoundingInfo(new Vector3(-8, -4, -8), new Vector3(ground.mapW + 8, 8, ground.mapH + 8)));
      mesh.doNotSyncBoundingInfo = true;
    }
    this.ensure(64);
    for (const mesh of [this.mesh, this.shade]) {
      mesh.thinInstanceCount = 0;
      mesh.setEnabled(false);
    }
  }

  private ensure(n: number): void {
    if (n <= this.capacity) return;
    this.capacity = Math.max(n, this.capacity * 2);
    this.matrices = new Float32Array(this.capacity * 16);
    this.colors = new Float32Array(this.capacity * 4);
    this.shades = new Float32Array(this.capacity * 16);
    this.mesh.thinInstanceSetBuffer("matrix", this.matrices, 16, false);
    this.mesh.thinInstanceSetBuffer("color", this.colors, 4, false);
    this.shade.thinInstanceSetBuffer("matrix", this.shades, 16, false);
  }

  /** tilePx at the camera target: crumbs keep food.ts's 1.6 CSS px floor, and are a ninth of a tile from there in.
   * A new board food array includes harvesting, regrowth and corpse food in that frame. */
  update(frame: Pick<Frame, "board">, tilePx: number): void {
    const food = frame.board?.food ?? null;
    this.shade.isVisible = this.mesh.isVisible;
    const scale = this.ground.physicalScale;
    const radius = Math.max(crumbRadiusPx(tilePx * scale) / Math.max(tilePx, 1 / scale), CLOSE_RADIUS_TILES * scale);
    if (food === this.drawn && Math.abs(radius - this.radius) < 0.0001) return;
    if (food !== this.drawn) {
      this.piles.length = 0;
      this.crumbCount = 0;
      if (food) for (let tile = 0; tile < food.length; tile++) {
        const amount = food[tile]!;
        if (amount <= 0) continue;
        const p = this.tilePiles[tile]!;
        p.crumbs = pileCrumbs(amount);
        p.growth = pileGrowth(amount);
        this.piles.push(p);
        this.crumbCount += p.crumbs;
      }
    }
    this.drawn = food;
    this.radius = radius;
    const count = this.crumbCount;
    this.ensure(count);
    const m = this.matrices, c = this.colors, s = this.shades, ground = this.ground, H = ground.mapH;
    let at = 0;
    for (const p of this.piles) {
      const r = radius * p.growth;
      // The soil's slope under the pile, so each seed's shade lies along the relief (world y per world x and z).
      let slopeX = this.slopes[p.tile * 2]!, slopeZ = this.slopes[p.tile * 2 + 1]!;
      if (slopeX !== slopeX) {
        slopeX = this.slopes[p.tile * 2] = (ground.heightAt(p.x + 0.35, p.y) - ground.heightAt(p.x - 0.35, p.y)) / 0.7;
        slopeZ = this.slopes[p.tile * 2 + 1] = (ground.heightAt(p.x, p.y - 0.35) - ground.heightAt(p.x, p.y + 0.35)) / 0.7;
      }
      const downLight = slopeX * SHADE.lightX + slopeZ * SHADE.lightZ;
      for (let j = 0; j < p.crumbs; j++) {
        // Same stable golden-angle cluster as food.ts, oriented by its tile hash.
        const d = j === 0 ? 0 : (8.5 / 7) * Math.sqrt(j) * r;
        const angle = j * 2.4 + p.rotation;
        const x = p.x + Math.cos(angle) * d;
        const y = p.y + Math.sin(angle) * d;
        // Each seed its own girth, lean and tone; its length stays the crumb's radius.
        const key = (p.tile * MAX_CRUMBS + j) * 3;
        const h0 = crumbHash(key), h1 = crumbHash(key + 1), h2 = crumbHash(key + 2);
        const sy = r * (0.62 + 0.22 * h0), sz = r * (0.7 + 0.24 * h1), roll = (h2 - 0.5) * 1.3;
        const ca = Math.cos(angle), sa = Math.sin(angle), cr = Math.cos(roll), sr = Math.sin(roll);
        // A heap, not a ring: a full pile's first seeds rest on the ones around them.
        const lift = j === 0 && p.crumbs >= 4 ? 0.8 : j === 1 && p.crumbs >= 6 ? 0.45 : 0;
        const o = at * 16;
        m[o] = ca * r; m[o + 1] = 0; m[o + 2] = -sa * r; m[o + 3] = 0;
        m[o + 4] = sy * sr * sa; m[o + 5] = sy * cr; m[o + 6] = sy * sr * ca; m[o + 7] = 0;
        m[o + 8] = sz * cr * sa; m[o + 9] = -sz * sr; m[o + 10] = sz * cr * ca; m[o + 11] = 0;
        const soil = ground.heightAt(x, y);
        m[o + 12] = x; m[o + 13] = soil + Math.max(sy * Math.abs(cr), sz * Math.abs(sr)) + lift * r + 0.03; m[o + 14] = H - y; m[o + 15] = 1;
        const tone = 0.94 + 0.06 * h1, k = at * 4;
        for (let i = 0; i < 3; i++) c[k + i] = (DEEP[i]! + (RIPE[i]! - DEEP[i]!) * h2) * tone;
        c[k + 3] = 1;
        // The shade: a disc on the soil's own slope, pushed and stretched down-light.
        const reach = r * SHADE.reach, along = reach * SHADE.stretch, push = r * SHADE.push * (1 + lift);
        s[o] = along * SHADE.lightX; s[o + 1] = along * downLight; s[o + 2] = along * SHADE.lightZ; s[o + 3] = 0;
        s[o + 4] = 0; s[o + 5] = reach; s[o + 6] = 0; s[o + 7] = 0;
        s[o + 8] = -reach * SHADE.lightZ; s[o + 9] = reach * (slopeZ * SHADE.lightX - slopeX * SHADE.lightZ); s[o + 10] = reach * SHADE.lightX; s[o + 11] = 0;
        s[o + 12] = x + SHADE.lightX * push; s[o + 13] = soil + push * downLight + 0.012; s[o + 14] = H - y + SHADE.lightZ * push; s[o + 15] = 1;
        at++;
      }
    }
    for (const mesh of [this.mesh, this.shade]) {
      mesh.thinInstanceCount = count;
      if (count > 0) mesh.thinInstanceBufferUpdated("matrix");
      mesh.setEnabled(count > 0);
    }
    if (count > 0) this.mesh.thinInstanceBufferUpdated("color");
  }
}
