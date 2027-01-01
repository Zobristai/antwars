/**
 * Bounded non-additive contact sparks at the ant renderer's head contacts (air fights lifted to their flyers and ringed),
 * and a glint over every pair the stream has fighting on the ground, as each of their bites lands.
 */
import { Constants } from "@babylonjs/core/Engines/constants.js";
import { BoundingInfo } from "@babylonjs/core/Culling/boundingInfo.js";
import { Color3 } from "@babylonjs/core/Maths/math.color.js";
import { Vector3 } from "@babylonjs/core/Maths/math.vector.js";
import { Material } from "@babylonjs/core/Materials/material.js";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial.js";
import { CreateDisc } from "@babylonjs/core/Meshes/Builders/discBuilder.js";
import { CreateTorus } from "@babylonjs/core/Meshes/Builders/torusBuilder.js";
import "@babylonjs/core/Meshes/thinInstanceMesh.js";
import { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData.js";
import type { Scene } from "@babylonjs/core/scene.js";
import type { Frame } from "../buffer.ts";
import type { Ground } from "./ground.ts";
import { BITE_CONTACT_END_MS, BITE_MS, adjacentWithSlack, airFights, fightPairKey, renderedBiteContactPairs, renderedBiteContacts, renderedFightLift, type AirFight } from "../bite.ts";
import { reducedMotion } from "../camera.ts";
import { gridScale } from "../grid-scale.ts";
import { SUB_TILE } from "../../../src/live/format.ts";

/**
 * Above the ground at a contact, in tiles: where a ground fight's spark sits. A fight's spark and ring are raised further by
 * its fighters' drawn lift (renderedFightLift): a nest mound's rise under them, and AIR_LIFT_3D_TILES for an air fight.
 */
const SPARK_HEIGHT = 0.09;
/** An air fight's ring on the 3D board: a flat pale ring around the fight at its flyers' height, radius in tiles. */
export const AIR_RING_3D = { r: 0.32, rgb: [0.88, 0.95, 1], alpha: 0.85 } as const;
/** Into each drawn chomp (bite.ts BITE_MS), when the jaws have closed and the heads are held at full reach. */
const BITE_LANDS_MS = 125;
/**
 * The glint of a bite landing, for those frames of each chomp only: a small four-pointed warm star facing the viewer
 * just over the backs of the two fighters, so a fight shows where bodies many tiles long lie over the tile-sized spark.
 * r is the reach of its points and over its height above the ground, both in worker lengths (a soldier's body is twice
 * as tall); core is where its points start, as a share of r. Not additive, and thin: it hides no ant. A viewer who prefers
 * reduced motion gets none, since it flickers.
 */
export const FIGHT_GLINT = { r: 0.19, core: 0.2, over: 0.4, alpha: 0.95 } as const;

/** A flat four-pointed star of reach 1 in its own x-z plane: white-hot and opaque at its centre, warm and clear at its tips. */
function glintStar(name: string, scene: Scene): Mesh {
  const positions = [0, 0, 0], colors = [1, 1, 0.92, 1], normals = [0, 1, 0], indices: number[] = [];
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2, tip = i % 2 === 0, radius = tip ? 1 : FIGHT_GLINT.core;
    positions.push(Math.cos(a) * radius, 0, Math.sin(a) * radius);
    colors.push(1, tip ? 0.62 : 0.93, tip ? 0.25 : 0.7, tip ? 0 : 0.9);
    normals.push(0, 1, 0);
    indices.push(0, 1 + ((i + 1) % 8), 1 + i);
  }
  const vd = new VertexData();
  vd.positions = positions; vd.indices = indices; vd.normals = normals; vd.colors = colors;
  const mesh = new Mesh(name, scene);
  vd.applyToMesh(mesh, false);
  mesh.hasVertexAlpha = true;
  return mesh;
}


class Burst {
  matrices = new Float32Array(0);
  colors = new Float32Array(0);
  capacity = 0;
  readonly mesh: Mesh;
  constructor(scene: Scene, mesh: Mesh, mapW: number, mapH: number, additive = true) {
    this.mesh = mesh;
    const mat = new StandardMaterial(`${mesh.name}-mat`, scene);
    mat.disableLighting = true;
    mat.emissiveColor = new Color3(1, 1, 1);
    mat.diffuseColor = new Color3(0, 0, 0);
    mat.alphaMode = additive ? Constants.ALPHA_ADD : Constants.ALPHA_COMBINE;
    mat.transparencyMode = Material.MATERIAL_ALPHABLEND;
    mat.alpha = 0.999;
    mat.disableDepthWrite = true;
    mat.backFaceCulling = false;
    mesh.material = mat;
    mesh.isPickable = false;
    mesh.alwaysSelectAsActiveMesh = true;
    this.ensure(64);
    mesh.thinInstanceCount = 0;
    // An empty thin-instance mesh draws its source geometry without instancing instead.
    mesh.setEnabled(false);
    mesh.setBoundingInfo(new BoundingInfo(new Vector3(-8, -4, -8), new Vector3(mapW + 8, 4, mapH + 8)));
    mesh.doNotSyncBoundingInfo = true;
  }
  ensure(n: number) {
    if (n <= this.capacity) return;
    const cap = Math.max(n, this.capacity * 2);
    this.matrices = new Float32Array(cap * 16);
    this.colors = new Float32Array(cap * 4);
    this.capacity = cap;
    this.mesh.thinInstanceSetBuffer("matrix", this.matrices, 16, false);
    this.mesh.thinInstanceSetBuffer("color", this.colors, 4, false);
  }
  put(k: number, x: number, y: number, z: number, s: number, r: number, g: number, b: number, alpha = 1) {
    const m = this.matrices;
    const o = k * 16;
    m.fill(0, o, o + 16);
    m[o] = s;
    m[o + 5] = s;
    m[o + 10] = s;
    m[o + 12] = x;
    m[o + 13] = y;
    m[o + 14] = z;
    m[o + 15] = 1;
    const c = k * 4;
    this.colors[c] = r; this.colors[c + 1] = g; this.colors[c + 2] = b; this.colors[c + 3] = alpha;
  }
  /** A flat instance turned to face the camera: right and up are unit axes across the camera's view, in the world. */
  putFacing(k: number, x: number, y: number, z: number, s: number, right: readonly number[], up: readonly number[], alpha: number) {
    this.put(k, x, y, z, s, 1, 1, 1, alpha);
    const m = this.matrices, o = k * 16;
    m[o] = right[0]! * s; m[o + 1] = right[1]! * s; m[o + 2] = right[2]! * s;
    m[o + 4] = (right[1]! * up[2]! - right[2]! * up[1]!) * s; m[o + 5] = (right[2]! * up[0]! - right[0]! * up[2]!) * s; m[o + 6] = (right[0]! * up[1]! - right[1]! * up[0]!) * s;
    m[o + 8] = up[0]! * s; m[o + 9] = up[1]! * s; m[o + 10] = up[2]! * s;
  }
  commit(n: number) {
    this.mesh.thinInstanceCount = n;
    if (n > 0) {
      this.mesh.thinInstanceBufferUpdated("matrix");
      this.mesh.thinInstanceBufferUpdated("color");
    }
    // Keep the layer's isVisible switch independent of whether there is anything to draw.
    this.mesh.setEnabled(n > 0);
  }
}

/**
 * Ground fights: a small dim spark at each head contact. A fight between two airborne flyers
 * (bite.ts airFights) is drawn AIR_LIFT_3D_TILES above the ground, where their bodies are:
 * a brighter pale spark at their heads' contact and a flat ring around them for as long as
 * they stay engaged; its spark is never drawn on the ground.
 */
export class Battles3D {
  private flash: Burst;
  private ring: Burst;
  private sparks: Burst;
  private airRing: Burst;
  private glints: Burst;
  private readonly scene: Scene;
  private readonly ground: Ground;

  constructor(scene: Scene, ground: Ground) {
    this.ground = ground;
    this.scene = scene;
    const disc = CreateDisc("flash", { radius: 1, tessellation: 20 }, scene);
    disc.rotation.x = Math.PI / 2;
    disc.bakeCurrentTransformIntoVertices();
    const torus = CreateTorus("ring", { diameter: 2, thickness: 0.12, tessellation: 28 }, scene);
    const spark = CreateDisc("fight-sparks", { radius: 1, tessellation: 8 }, scene);
    spark.rotation.x = Math.PI / 2;
    spark.bakeCurrentTransformIntoVertices();
    spark.hasVertexAlpha = true;
    this.sparks = new Burst(scene, spark, ground.mapW, ground.mapH, false);
    this.flash = new Burst(scene, disc, ground.mapW, ground.mapH);
    this.ring = new Burst(scene, torus, ground.mapW, ground.mapH);
    const airTorus = CreateTorus("air-fight-ring", { diameter: 2, thickness: 0.24, tessellation: 28 }, scene);
    airTorus.hasVertexAlpha = true;
    this.airRing = new Burst(scene, airTorus, ground.mapW, ground.mapH, false);
    this.glints = new Burst(scene, glintStar("fight-glints", scene), ground.mapW, ground.mapH, false);
  }

  setVisible(on: boolean) {
    this.flash.mesh.isVisible = this.ring.mesh.isVisible = this.sparks.mesh.isVisible = this.airRing.mesh.isVisible = this.glints.mesh.isVisible = on;
  }

  /** antLength: a worker's drawn length in tiles (Ants3D.lengthTiles), which the glints are sized by. */
  update(frame: Frame, tilePx = 10, antLength = 0.5) {
    const points = renderedBiteContacts(frame), pairs = renderedBiteContactPairs(frame);
    const air = airFights(frame);
    this.sparks.ensure(points.length);
    const radius = Math.min(0.035, 1.5 / Math.max(tilePx, 1));
    const airRadius = Math.min(0.05, 2 / Math.max(tilePx, 1));
    for (let i = 0; i < points.length; i++) {
      const p = points[i]!;
      const height = this.ground.heightAt(p.x, p.y) + SPARK_HEIGHT + renderedFightLift(frame, ...pairs[i]!);
      if (air.size > 0 && air.has(fightPairKey(pairs[i]![0], pairs[i]![1]))) {
        this.sparks.put(i, p.x, height, this.ground.mapH - p.y,
          airRadius, 0.92, 0.96, 1, 0.95);
      } else {
        this.sparks.put(i, p.x, height, this.ground.mapH - p.y,
          radius, 0.55, 0.42, 0.22, 0.6);
      }
    }
    this.airRing.ensure(air.size);
    let rings = 0;
    for (const f of air.values()) {
      const [r, g, b] = AIR_RING_3D.rgb;
      this.airRing.put(rings++, f.x, this.ground.heightAt(f.x, f.y) + SPARK_HEIGHT + renderedFightLift(frame, f.a, f.b), this.ground.mapH - f.y,
        AIR_RING_3D.r, r, g, b, AIR_RING_3D.alpha);
    }
    // Source meshes must remain disabled: additive discs/rings hid the ants.
    this.flash.commit(0); this.ring.commit(0); this.sparks.commit(points.length); this.airRing.commit(rings);
    this.glints.commit(this.glint(frame, air, antLength));
  }

  /**
   * While a chomp lands (the ants' drawn chomps, on the playback clock): one glint for every pair the stream has fighting
   * on the ground this frame (Frame.engagements, both ants on the frame and still within reach), over the point midway
   * between the two. A killing bite has none: its victim has left the frame. Nor does an ant biting a queen, which bites
   * no ant (bite.ts Bites), unless the other ant bites it. An air fight has its ring instead. Returns how many it placed.
   */
  private glint(frame: Frame, air: ReadonlyMap<string, AirFight>, antLength: number): number {
    const age = ((frame.renderMs % BITE_MS) + BITE_MS) % BITE_MS;
    if (frame.engagements.length === 0 || age < BITE_LANDS_MS || age >= BITE_CONTACT_END_MS || reducedMotion()) return 0;
    const view = this.scene.activeCamera?.getViewMatrix().m;
    if (!view) return 0;
    const index = new Map<number, number>();
    for (let i = 0; i < frame.count; i++) index.set(frame.id[i]!, i);
    const atQueen = new Set(frame.queenPulse.flatMap((q) => q.biters));
    const reach = gridScale(frame.board?.setup ?? {}), seen = new Set<string>(), bite = Math.floor(frame.renderMs / BITE_MS);
    this.glints.ensure(frame.engagements.length);
    let n = 0;
    for (const p of frame.engagements) {
      const i = index.get(p.a), j = index.get(p.b);
      if (i === undefined || j === undefined || i === j || atQueen.has(p.a)) continue;
      if (!adjacentWithSlack(frame.x[i]! * SUB_TILE, frame.y[i]! * SUB_TILE, frame.x[j]! * SUB_TILE, frame.y[j]! * SUB_TILE, reach)) continue;
      const key = fightPairKey(p.a, p.b);
      if (seen.has(key) || air.has(key)) continue;
      seen.add(key);
      const x = (frame.x[i]! + frame.x[j]!) / 2, y = (frame.y[i]! + frame.y[j]!) / 2;
      const tall = ((frame.caste[i] === 1 ? 2 : 1) + (frame.caste[j] === 1 ? 2 : 1)) / 2;
      // Each pair's star is turned its own way, and again at each chomp, so a melee's glints are not one stamp.
      const turn = ((Math.imul(p.a, 73856093) ^ Math.imul(p.b, 19349663) ^ Math.imul(bite, 83492791)) >>> 0) / 0x1_0000_0000 * Math.PI / 2;
      const c = Math.cos(turn), s = Math.sin(turn);
      const right = [c * view[0]! + s * view[1]!, c * view[4]! + s * view[5]!, c * view[8]! + s * view[9]!];
      const up = [c * view[1]! - s * view[0]!, c * view[5]! - s * view[4]!, c * view[9]! - s * view[8]!];
      this.glints.putFacing(n++, x, this.ground.heightAt(x, y) + renderedFightLift(frame, p.a, p.b) + FIGHT_GLINT.over * antLength * tall, this.ground.mapH - y,
        FIGHT_GLINT.r * antLength, right, up, FIGHT_GLINT.alpha);
    }
    return n;
  }
}
