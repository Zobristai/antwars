/** Dynamic queen nests, from the same delayed queen records as crowns and score rows. */
import { VertexBuffer } from "@babylonjs/core/Buffers/buffer.js";
import { Color3 } from "@babylonjs/core/Maths/math.color.js";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial.js";
import { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import type { Scene } from "@babylonjs/core/scene.js";
import { SUB_TILE, type StreamQueen, type StreamSetup } from "../../../src/live/format.ts";
import { AntPlugin, buildAntGeometry } from "./ants3d.ts";
import { MOUND_H, MOUND_R, MOUND_SINK, anthill } from "./anthill.ts";
import type { Ground, Mound } from "./ground.ts";

const QUEEN_LENGTHS = 2.4;

/** Every colony's setup queen position in tiles, index = colony id. */
export function queenTiles(setup: Pick<StreamSetup, "queens">): [number, number][] {
  return setup.queens.map(([x, y]): [number, number] => [x / SUB_TILE, y / SUB_TILE]);
}
export function tileToWorld(tx: number, ty: number, mapH: number, groundY: number): [number, number, number] {
  return [tx, groundY, mapH - ty];
}

/** One queen's nest as drawn, and the mound the ants stand on (ground.ts standAt). */
interface NestMeshes { meshes: Mesh[]; rim: StandardMaterial; x: number; y: number; mound: Mound }

/** The mound a nest at tile tx, ty draws, in the same terms as its mesh in Nests.build. */
function moundAt(ground: Ground, tx: number, ty: number): Mound {
  const scale = ground.physicalScale;
  return { x: tx, y: ty, base: ground.heightAt(tx, ty) - MOUND_SINK * scale, radius: MOUND_R * scale, height: MOUND_H * scale };
}

export class Nests {
  readonly casters: Mesh[] = [];
  /** Each queen's meshes: the mound, its rim, the entrance, the spilled soil and the queen herself, with the rim's material while she lives. */
  private meshes = new Map<string, NestMeshes>();
  private soil: StandardMaterial;
  private spoil: StandardMaterial;
  private hole: StandardMaterial;
  /** A lost nest's rim, per colony: the colony's colour dimmed and unlit, so the nest reads as a landmark of a queen that was. */
  private lostRims = new Map<number, StandardMaterial>();

  constructor(private scene: Scene, private ground: Ground, setup: Pick<StreamSetup, "queens">,
    private antLengthTiles: number, private colonyRgb: readonly (readonly number[])[]) {
    // Earth is matte and its colour is in the vertices (anthill.ts).
    this.soil = new StandardMaterial("mound", scene);
    this.soil.specularColor = new Color3(0, 0, 0);
    this.spoil = this.soil.clone("spoil");
    this.spoil.zOffset = -1;
    this.hole = new StandardMaterial("entrance", scene);
    this.hole.diffuseColor = new Color3(0, 0, 0);
    this.hole.specularColor = new Color3(0, 0, 0);
    this.update(setup.queens.map(([x, y], colony) => ({ id: 0, colony, x, y, foundedTick: 0, lostTick: null, overrun: 0 })));
  }

  /** Follow the ants' current length after layout/refits, including queens founded later. */
  get lengthTiles(): number { return this.antLengthTiles; }
  set lengthTiles(length: number) {
    if (length === this.antLengthTiles) return;
    this.antLengthTiles = length;
    for (const queen of this.casters) {
      queen.unfreezeWorldMatrix();
      queen.scaling.setAll(length * QUEEN_LENGTHS);
      queen.freezeWorldMatrix();
    }
  }

  /**
   * The nests of the queens listed: a lost queen's nest stays drawn as a landmark, its rim dimmed, the queen
   * herself gone (the fallen queen or nest stays visible instead of
   * vanishing); a nest the list no longer carries (another match's queens) is hidden.
   */
  update(queens: readonly StreamQueen[]): void {
    const listed = new Set<string>();
    for (const q of queens) {
      const key = `${q.colony}:${q.id}`;
      listed.add(key);
      let n = this.meshes.get(key);
      if (!n) {
        n = this.build(q, queens);
        this.meshes.set(key, n);
      }
      const [mound, rim, entrance, spoil, queen] = n.meshes as [Mesh, Mesh, Mesh, Mesh, Mesh];
      // The setup pair can be legacy camera anchors rather than the final picked id-zero positions.
      // Move the existing meshes before the first draw (also on reconnect), preserving their physical offsets.
      if (n.x !== q.x || n.y !== q.y) {
        const tx = q.x / SUB_TILE, ty = q.y / SUB_TILE;
        const oldX = n.x / SUB_TILE, oldY = n.y / SUB_TILE;
        const rise = this.ground.heightAt(tx, ty) - this.ground.heightAt(oldX, oldY);
        for (const mesh of n.meshes) {
          mesh.unfreezeWorldMatrix();
          mesh.position.addInPlaceFromFloats(tx - oldX, rise, oldY - ty);
          mesh.freezeWorldMatrix();
        }
        n.x = q.x; n.y = q.y;
        n.mound = moundAt(this.ground, tx, ty);
        this.shape(mound, spoil, rim, entrance, q.colony, tx, ty);
      }
      // Ants stand on every drawn mound, a lost queen's included.
      this.ground.setMound(key, n.mound);
      const enemy = queens.find(other => other.colony !== q.colony && other.lostTick === null);
      if (enemy) {
        const facing = Math.atan2(enemy.y - q.y, enemy.x - q.x);
        if (queen.rotation.y !== facing) {
          queen.unfreezeWorldMatrix(); queen.rotation.y = facing; queen.freezeWorldMatrix();
        }
      }
      const lost = q.lostTick !== null;
      for (const mesh of [mound, rim, entrance, spoil]) mesh.setEnabled(true);
      queen.setEnabled(!lost);
      rim.material = lost ? this.lostRim(q.colony) : n.rim;
    }
    for (const [key, n] of this.meshes) {
      if (listed.has(key)) continue;
      for (const mesh of n.meshes) mesh.setEnabled(false);
      this.ground.removeMound(key);
    }
  }

  /** Shapes a nest's mound, spilled soil, ring of stones and entrance to the relief where it stands, cut flush with the board's sides. */
  private shape(mound: Mesh, spoil: Mesh, rim: Mesh, entrance: Mesh, colony: number, tx: number, ty: number): void {
    const { ground } = this, scale = ground.physicalScale, base = ground.heightAt(tx, ty) - MOUND_SINK * scale;
    const hill = anthill((x, z) => (ground.heightAt(tx + x * scale, ty - z * scale) - base) / scale,
      { west: -tx / scale, east: (ground.mapW - tx) / scale, south: (ty - ground.mapH) / scale, north: ty / scale },
      this.colonyRgb[colony]!, (tx * 7.3 + ty * 3.1) % 97, scale);
    hill.mound.applyToMesh(mound); hill.spoil.applyToMesh(spoil); hill.rim.applyToMesh(rim); hill.hole.applyToMesh(entrance);
  }

  private lostRim(colony: number): StandardMaterial {
    let m = this.lostRims.get(colony);
    if (!m) {
      const rgb = this.colonyRgb[colony]!;
      m = new StandardMaterial(`rimLost${colony}`, this.scene);
      m.diffuseColor = new Color3(rgb[0]! * 0.3, rgb[1]! * 0.3, rgb[2]! * 0.3);
      m.specularColor = new Color3(0, 0, 0);
      this.lostRims.set(colony, m);
    }
    return m;
  }

  private build(q: StreamQueen, queens: readonly StreamQueen[]): NestMeshes {
    const { scene, ground } = this;
    const scale = ground.physicalScale;
    const tx = q.x / SUB_TILE, ty = q.y / SUB_TILE, colony = q.colony;
    const suffix = q.id === 0 ? `${colony}` : `${colony}-${q.id}`;
    const [x, y, z] = tileToWorld(tx, ty, ground.mapH, ground.heightAt(tx, ty));
    const rgb = this.colonyRgb[colony]!;
    const [mound, spoil, rim, entrance] = ["mound", "spoil", "rim", "entrance"].map((part) => {
      const mesh = new Mesh(`${part}${suffix}`, scene);
      mesh.position.set(x, y - MOUND_SINK * scale, z);
      mesh.receiveShadows = true;
      return mesh;
    }) as [Mesh, Mesh, Mesh, Mesh];
    this.shape(mound, spoil, rim, entrance, colony, tx, ty);
    mound.material = this.soil;
    spoil.material = this.spoil; spoil.hasVertexAlpha = true;
    const rimMat = new StandardMaterial(`rim${suffix}`, scene);
    rimMat.diffuseColor = new Color3(rgb[0]!, rgb[1]!, rgb[2]!);
    rimMat.specularColor = new Color3(0.12, 0.12, 0.12);
    rimMat.emissiveColor = new Color3(rgb[0]! * 0.3, rgb[1]! * 0.3, rgb[2]! * 0.3); rim.material = rimMat;
    entrance.material = this.hole;
    const queen = new Mesh(`queen${suffix}`, scene);
    const body = buildAntGeometry(scene, rgb, false, 12);
    body.applyToMesh(queen, false);
    queen.setVerticesBuffer(new VertexBuffer(scene.getEngine(), new Float32Array((body as unknown as { aLeg: number[] }).aLeg), "aLeg", false, false, 2));
    const mat = new StandardMaterial(`queen${suffix}`, scene);
    mat.diffuseColor = new Color3(1, 1, 1); mat.specularColor = new Color3(0.7, 0.65, 0.58); mat.specularPower = 80; queen.material = mat;
    new AntPlugin(mat, false);
    queen.scaling.setAll(this.antLengthTiles * QUEEN_LENGTHS);
    queen.position.set(x + 0.35 * scale, y + (MOUND_H - 0.06) * scale, z - 0.2 * scale);
    const enemy = queens.find((other) => other.colony !== colony && other.lostTick === null);
    if (enemy) queen.rotation.y = Math.atan2(-(ty - enemy.y / SUB_TILE), enemy.x / SUB_TILE - tx);
    const meshes = [mound, rim, entrance, spoil, queen];
    for (const mesh of meshes) { mesh.isPickable = false; mesh.freezeWorldMatrix(); }
    this.casters.push(queen);
    return { meshes, rim: rimMat, x: q.x, y: q.y, mound: moundAt(ground, tx, ty) };
  }
}
