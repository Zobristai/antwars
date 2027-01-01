/**
 * Dry grass on the board look's grass patches (board-look.ts grass): low tufts, one thin-instance batch. Scenery only:
 * a tuft stands where the baked soil is already grass, clear of water, boulders, nests and food, and lower than an
 * ant's back. It wears the ground's own territory wash and a colony's unseen dark, so both read straight through it.
 */
import { BoundingInfo } from "@babylonjs/core/Culling/boundingInfo.js";
import { Color3 } from "@babylonjs/core/Maths/math.color.js";
import { Vector3 } from "@babylonjs/core/Maths/math.vector.js";
import { Material } from "@babylonjs/core/Materials/material.js";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial.js";
import { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData.js";
import "@babylonjs/core/Meshes/thinInstanceMesh.js";
import type { Scene } from "@babylonjs/core/scene.js";
import { SUB_TILE, streamQueens } from "../../../src/live/format.ts";
import { boardLook } from "../board-look.ts";
import type { Frame } from "../buffer.ts";
import { reducedMotion } from "../camera.ts";
import { EMISSIVE, GroundPlugin, type Ground } from "./ground.ts";
import { hash12, vnoise } from "./noise.ts";

/** Lengths are in physical tiles. Tufts are tried on a jittered grid of this step. */
const STEP = 0.6;
/** The chance of a tuft in the thick of a clump on all-grass soil; it thins toward a clump's and a patch's edge. */
const DENSITY = 0.85;
const BLADES = 11;
/** How far the longest blade reaches from its root, and how high it stands. */
const REACH = 0.44, HEIGHT = 0.3;
/** Bare ground kept around a nest's middle: its mound and rim. */
const NEST_CLEAR = 2.5;
/** CSS px per physical tile below which no grass is drawn: from that far a tuft is a speck that reads as an ant or a seed. */
const MIN_TILE_PX = 10;
const ROOT = [0.4, 0.36, 0.22] as const, TIP = [0.94, 0.86, 0.58] as const;

/** A rosette of tapered blades bending outward, dark at the root; 3 triangles a blade. */
function buildTuft(): VertexData {
  const positions: number[] = [], normals: number[] = [], colors: number[] = [], indices: number[] = [];
  for (let b = 0; b < BLADES; b++) {
    const a = b * 2.4, cos = Math.cos(a), sin = Math.sin(a);
    const size = 0.62 + 0.38 * hash12(b + 0.5, 3.5), upright = hash12(b + 0.5, 9.5);
    const reach = REACH * size * (1 - 0.55 * upright), height = HEIGHT * size * (0.55 + 0.45 * upright);
    const first = positions.length / 3;
    // [along the blade's reach, its height there, its half width, root to tip]
    for (const [out, up, half, t] of [[0.04, 0, 0.022, 0], [0.5, 0.78, 0.026, 0.6], [1, 1, 0, 1]] as const) {
      for (const side of half > 0 ? [-half, half] : [0]) {
        positions.push(cos * out * reach - sin * side, up * height, sin * out * reach + cos * side);
        normals.push(cos * 0.5, 0.866, sin * 0.5);
        colors.push(...ROOT.map((c, i) => c + (TIP[i]! - c) * t), 1);
      }
    }
    indices.push(first, first + 1, first + 2, first + 1, first + 3, first + 2, first + 2, first + 3, first + 4);
  }
  const vd = new VertexData();
  vd.positions = positions; vd.normals = normals; vd.colors = colors; vd.indices = indices;
  return vd;
}

/** The ground's own wash and fog over a blade's colour, and a light sway on the playback clock. */
class GrassPlugin extends GroundPlugin {
  override getClassName(): string {
    return "AntwarGrassPlugin";
  }
  override getUniforms() {
    return { ...super.getUniforms(), vertex: "#ifdef AW_GROUND\nuniform float uTime;\n#endif" };
  }
  override getCustomCode(shaderType: string): { [pointName: string]: string } | null {
    if (shaderType === "vertex") {
      return reducedMotion() ? null : { CUSTOM_VERTEX_UPDATE_WORLDPOS: `
#ifdef AW_GROUND
worldPos.xz += vec2(0.9, 0.35) * positionUpdated.y * positionUpdated.y * sin(uTime * 1.7 + worldPos.x * 0.35 + worldPos.z * 0.21);
#endif` };
    }
    const code = super.getCustomCode(shaderType);
    return code && { ...code, CUSTOM_FRAGMENT_BEFORE_LIGHTS: "", CUSTOM_FRAGMENT_BEFORE_FOG: EMISSIVE, CUSTOM_FRAGMENT_UPDATE_DIFFUSE: `
#ifdef AW_GROUND
vec2 awTile = vec2(vPositionW.x, uMap.y - vPositionW.z);
vec2 awCell = clamp(floor(awTile), vec2(0.0), uMap - 1.0);
vec4 awA = texture2D(uA, (awCell + 0.5) / uMap), awB = texture2D(uB, (awCell + 0.5) / uMap);
float awDepthA = d1Depth(awA, texture2D(uA, awTile / uMap).a, awTile - awCell), awDepthB = d1Depth(awB, texture2D(uB, awTile / uMap).a, awTile - awCell);
// From olive to straw across the board, then the land's wash.
baseColor.rgb *= mix(vec3(0.84, 0.95, 0.74), vec3(1.05, 0.98, 0.9), vnoise(awTile * 0.13));
baseColor.rgb = mix(d1Owned(awA, baseColor.rgb, awDepthA), d1Owned(awB, baseColor.rgb, awDepthB), uBlend);
#endif` };
  }
}

export class Grass3D {
  readonly mesh: Mesh;
  /** Whether the quality tier draws grass (main3d.ts). */
  on = true;
  /** Every tuft's matrix, and the tiles its blades can reach. */
  private tufts = new Float32Array(0);
  private tiles: number[][] = [];
  /** The matrices of the tufts that stand, the mesh's thinInstanceCount of them. */
  matrices = new Float32Array(0);
  private standing: boolean[] = [];
  private built: readonly unknown[] = [];
  /** The queens whose nests offNests was judged against, and the food the standing tufts were. */
  private nests: string | null = null;
  private offNests: boolean[] = [];
  private food: Uint32Array | null = null;
  private readonly plugin: GrassPlugin;

  constructor(scene: Scene, private readonly ground: Ground) {
    const mesh = this.mesh = new Mesh("grass", scene);
    buildTuft().applyToMesh(mesh, false);
    const material = new StandardMaterial("grass", scene);
    material.specularColor = new Color3(0, 0, 0);
    material.backFaceCulling = false;
    const p = ground.plugin;
    this.plugin = new GrassPlugin(material, p.textures, p.map, p.margin, p.soilMargin, p.offboardSoil);
    this.plugin.values = p.values;
    mesh.material = material;
    mesh.receiveShadows = true;
    mesh.isPickable = false;
    mesh.alwaysSelectAsActiveMesh = true;
    mesh.setBoundingInfo(new BoundingInfo(new Vector3(0, -4, 0), new Vector3(ground.mapW, 8, ground.mapH)));
    mesh.doNotSyncBoundingInfo = true;
    mesh.setEnabled(false);
  }

  /** tilePx at the camera target, as the food takes it. */
  update(frame: Pick<Frame, "board">, tilePx: number): void {
    const board = frame.board, look = boardLook();
    if (!board || !look || !this.on || tilePx * this.ground.physicalScale < MIN_TILE_PX) {
      this.mesh.setEnabled(false);
      return;
    }
    // The tufts wear the same colonies' washes as the land under them: a match of four builds the shader again.
    if (this.plugin.colonies !== this.ground.plugin.colonies) {
      this.plugin.colonies = this.ground.plugin.colonies;
      this.mesh.material!.markAsDirty(Material.MiscDirtyFlag);
    }
    const built = [look, board.setup.terrain];
    if (built.some((v, i) => v !== this.built[i])) {
      this.built = built;
      this.nests = null;
      this.plant(look.board3d.grass);
    }
    const queens = streamQueens(board), nests = queens.map(q => `${q.x},${q.y}`).join(" ");
    if (nests !== this.nests) {
      const clear = NEST_CLEAR * this.ground.physicalScale;
      this.offNests = this.tiles.map((_, k) => !queens.some(q =>
        Math.hypot(q.x / SUB_TILE - this.tufts[k * 16 + 12]!, this.ground.mapH - q.y / SUB_TILE - this.tufts[k * 16 + 14]!) < clear));
      this.nests = nests;
      this.food = null;
    }
    if (board.food !== this.food) {
      this.food = board.food;
      this.stand(board.food);
    }
    this.mesh.setEnabled(this.mesh.thinInstanceCount > 0);
  }

  /** Place every tuft the soil and terrain allow: fixed for the match, from the tile coordinates alone. */
  private plant(grassAt: (x: number, y: number) => number): void {
    const { mapW, mapH, physicalScale: scale, water } = this.ground;
    const matrices: number[] = [];
    this.tiles = [];
    this.standing = [];
    const arm = REACH * scale;
    for (let j = 0; j < mapH / scale / STEP; j++) for (let i = 0; i < mapW / scale / STEP; i++) {
      const px = (i + hash12(i + 0.5, j + 7.5)) * STEP, py = (j + hash12(i + 5.5, j + 0.5)) * STEP;
      if (hash12(i + 2.5, j + 3.5) > DENSITY * grassAt(px, py) * vnoise(px * 0.6, py * 0.6)) continue;
      const x = px * scale, y = py * scale;
      if (x < arm || y < arm || x >= mapW - arm || y >= mapH - arm) continue;
      const reached = [[0, 0], [-arm, -arm], [arm, -arm], [-arm, arm], [arm, arm]].map(([dx, dy]) => Math.floor(y + dy!) * mapW + Math.floor(x + dx!));
      if (reached.some(t => water.data[t * 4] !== 0 || water.data[t * 4 + 1] !== 0)) continue;
      const turn = hash12(i + 8.5, j + 1.5) * 2 * Math.PI, s = scale * (0.85 + 0.7 * hash12(i + 4.5, j + 9.5) ** 2);
      const c = Math.cos(turn) * s, n = Math.sin(turn) * s;
      matrices.push(c, 0, -n, 0, 0, s, 0, 0, n, 0, c, 0, x, this.ground.heightAt(x, y) - 0.02 * scale, mapH - y, 1);
      this.tiles.push(reached);
    }
    this.tufts = new Float32Array(matrices);
    this.matrices = new Float32Array(Math.max(16, matrices.length));
    this.mesh.thinInstanceSetBuffer("matrix", this.matrices, 16, false);
    this.mesh.thinInstanceCount = 0;
  }

  /** Draw the tufts off the nests and off this frame's food; the instances are written again only when one changes. */
  private stand(food: Uint32Array): void {
    let changed = false, n = 0;
    for (let k = 0; k < this.tiles.length; k++) {
      const stands = this.offNests[k]! && !this.tiles[k]!.some(t => food[t]! > 0);
      if (stands === this.standing[k]) continue;
      this.standing[k] = stands;
      changed = true;
    }
    if (!changed) return;
    for (let k = 0; k < this.tiles.length; k++) {
      if (this.standing[k]) this.matrices.set(this.tufts.subarray(k * 16, k * 16 + 16), n++ * 16);
    }
    this.mesh.thinInstanceCount = n;
    if (n > 0) this.mesh.thinInstanceBufferUpdated("matrix");
  }
}
