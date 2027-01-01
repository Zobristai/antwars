import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine.js";
import { Ray } from "@babylonjs/core/Culling/ray.js";
import { Vector3 } from "@babylonjs/core/Maths/math.vector.js";
import type { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import { Scene } from "@babylonjs/core/scene.js";
import { SUB_TILE, type StreamAnts, type StreamFlyer, type StreamQueen } from "../../src/live/format.ts";
import { TICK_MS } from "../../src/live/snapshot.ts";
import { BITE_CONTACT_MS } from "../../web/src/bite.ts";
import { Frame } from "../../web/src/buffer.ts";
import { Ants3D } from "../../web/src/board3d/ants3d.ts";
import { Battles3D } from "../../web/src/board3d/effects3d.ts";
import { COLONY_RGB, Ground } from "../../web/src/board3d/ground.ts";
import { Nests } from "../../web/src/board3d/nests.ts";

// Constructed frames and queens only, never a generated match: on the 3D board an ant on a nest stands on its mound.
let engine: NullEngine, scene: Scene;
beforeEach(() => { engine = new NullEngine(); scene = new Scene(engine); });
afterEach(() => { scene.dispose(); engine.dispose(); });

const SCALE = 2, MAP = 48, L = 0.5;
// Two mounds that overlap (as at a colony's two nests) and one apart; tiles.
const sites: [number, number][] = [[16.5, 20.5], [16.5, 16.5], [36.5, 36.5]];
const queens = (lost: (number | null)[] = [null, null, null]): StreamQueen[] => sites.map(([x, y], i) => ({
  id: i === 2 ? 0 : i, colony: (i === 2 ? 1 : 0) as 0 | 1, x: x * SUB_TILE, y: y * SUB_TILE, foundedTick: 0, lostTick: lost[i]!, overrun: 0,
}));

function board() {
  const ground = new Ground(scene, MAP, MAP, SCALE);
  const ants = new Ants3D(scene, ground, L, COLONY_RGB);
  const nests = new Nests(scene, ground, { queens: [[sites[0]![0] * SUB_TILE, sites[0]![1] * SUB_TILE], [sites[2]![0] * SUB_TILE, sites[2]![1] * SUB_TILE]] }, L, COLONY_RGB);
  nests.update(queens());
  return { ground, ants, nests };
}

/** The drawn mound meshes' highest surface (world y) under tile tx, ty, by a ray cast down onto the meshes themselves; -Infinity off every mound. */
function moundTop(ground: Ground, tx: number, ty: number): number {
  const ray = new Ray(new Vector3(tx, 100, ground.mapH - ty), new Vector3(0, -1, 0), 200);
  let top = -Infinity;
  for (const mesh of scene.meshes) {
    if (!mesh.name.startsWith("mound") || !mesh.isEnabled()) continue;
    const hit = ray.intersectsMesh(mesh as Mesh);
    if (hit.hit) top = Math.max(top, hit.pickedPoint!.y);
  }
  return top;
}

/** The highest drawn mound surface anywhere under a body of horizontal half-extent reach at tx, ty. */
function footprintTop(ground: Ground, tx: number, ty: number, reach: number): number {
  let top = moundTop(ground, tx, ty);
  for (const r of [reach / 2, reach]) for (let a = 0; a < 16; a++) {
    top = Math.max(top, moundTop(ground, tx + r * Math.cos(a * Math.PI / 8), ty + r * Math.sin(a * Math.PI / 8)));
  }
  return top;
}

function frameOf(points: readonly (readonly [number, number, 0 | 1])[]): Frame {
  const frame = new Frame(); frame.ensure(points.length); frame.count = points.length;
  points.forEach(([x, y, caste], i) => {
    frame.id[i] = i + 1; frame.x[i] = x; frame.y[i] = y; frame.rotation[i] = i * 0.7;
    frame.alpha[i] = 1; frame.agent[i] = -1; frame.colony[i] = 1; frame.caste[i] = caste;
  });
  return frame;
}

/** Each drawn instance's height (world y), read from the herd's live matrix buffer. */
function heights(name: string): number[] {
  const mesh = scene.getMeshByName(name) as Mesh, data = mesh._thinInstanceDataStorage.matrixData!;
  return Array.from({ length: mesh.thinInstanceCount }, (_, k) => data[k * 16 + 13]!);
}

// On the nest centre, mid-slope, near the rim, in the two mounds' overlap.
const onMound: [number, number][] = [[16.5, 20.5], [17.5, 20.5], [16.5, 23.4], [19.6, 21.5], [16.5, 18.5], [17.4, 18.4]];
const offMound: [number, number][] = [[4, 4], [30, 10], [10, 40]];

describe("a nest on the board's edge", () => {
  // Queens half a tile from the west side, and in the south-east corner.
  const edge = [[0.5, 20.5], [MAP - 1, MAP - 0.5]].map(([x, y], colony) => ({ id: 0, colony, x: x! * SUB_TILE, y: y! * SUB_TILE, foundedTick: 0, lostTick: null, overrun: 0 })) as StreamQueen[];

  it("is cut flush with the board's side: mound, soil, stones and entrance", () => {
    const ground = new Ground(scene, MAP, MAP, SCALE);
    const nests = new Nests(scene, ground, { queens: edge.map(q => [q.x, q.y]) }, L, COLONY_RGB);
    nests.update(edge);
    for (const colony of [0, 1]) for (const part of ["mound", "spoil", "rim", "entrance"]) {
      const mesh = scene.getMeshByName(`${part}${colony}`) as Mesh, at = mesh.getVerticesData("position")!;
      const xs = at.filter((_, i) => i % 3 === 0).map(x => x + mesh.position.x), zs = at.filter((_, i) => i % 3 === 2).map(z => z + mesh.position.z);
      expect(Math.min(...xs, ...zs), `${part}${colony}`).toBeGreaterThan(-1e-4);
      expect(Math.max(...xs, ...zs), `${part}${colony}`).toBeLessThan(MAP + 1e-4);
    }
    // The cut is closed by a wall down the board's side, from the mound's surface to under the relief.
    const mound = scene.getMeshByName("mound0") as Mesh, at = mound.getVerticesData("position")!;
    const side = at.filter((_, i) => i % 3 === 1 && Math.abs(at[i - 1]! + mound.position.x) < 1e-4);
    expect(Math.max(...side) - Math.min(...side)).toBeGreaterThan(0.4 * SCALE);
  });

  it("keeps its whole ring of stones away from the edge", () => {
    board();
    const rim = scene.getMeshByName("rim0") as Mesh;
    // 44 stones of 18 triangles each.
    expect(rim.getTotalVertices()).toBe(44 * 6 * 9);
  });
});

describe("3D ants on nest mounds", () => {
  it("draws workers and soldiers on a nest with their whole body on the mound's surface, and off a nest exactly as before", () => {
    const { ground, ants } = board();
    const points = [...onMound, ...offMound];
    ants.update(frameOf([...points.map(([x, y]) => [x, y, 0] as const), ...points.map(([x, y]) => [x, y, 1] as const)]));
    for (const [name, size] of [["ants1", L], ["soldiers1", L * 2]] as const) {
      const ys = heights(name);
      expect(ys).toHaveLength(points.length);
      onMound.forEach(([x, y], i) => {
        const top = footprintTop(ground, x, y, size * 0.55);
        expect(top, `mound under ${x},${y}`).toBeGreaterThan(ground.heightAt(x, y));
        expect(ys[i]!, `${name} at ${x},${y}`).toBeGreaterThanOrEqual(top);
        // On the surface, not floating: within the mesh's facet error of the highest point under the body.
        expect(ys[i]! - top, `${name} at ${x},${y}`).toBeLessThan(0.15 * SCALE);
      });
      offMound.forEach(([x, y], j) => {
        expect(moundTop(ground, x, y)).toBe(-Infinity);
        expect(ys[onMound.length + j]).toBeCloseTo(ground.heightAt(x, y) + 0.02, 5);
      });
    }
  });

  it("lays a corpse on a nest above the mound's surface", () => {
    const { ground, ants } = board();
    const frame = frameOf([]);
    frame.corpses = onMound.map(([x, y], i) => ({ antId: 100 + i, colony: 1 as const, x, y, heading: 0, ageMs: 0 }));
    ants.update(frame);
    heights("corpses1").forEach((y, i) => {
      const [x, z] = onMound[i]!;
      expect(y).toBeGreaterThanOrEqual(footprintTop(ground, x, z, L * 0.55) + L * 0.36);
    });
  });

  it("keeps ants on a lost queen's nest, which stays drawn, and drops a nest no longer listed", () => {
    const { ground, ants, nests } = board();
    const at = [[36.5, 36.5, 0], [16.5, 20.5, 0]] as const;
    nests.update(queens([null, null, 900]));
    ants.update(frameOf(at));
    expect(heights("ants1")[0]!).toBeGreaterThanOrEqual(footprintTop(ground, 36.5, 36.5, L * 0.55));
    nests.update(queens().slice(0, 2));
    ants.update(frameOf(at));
    expect(heights("ants1")[0]).toBeCloseTo(ground.heightAt(36.5, 36.5) + 0.02, 5);
    expect(heights("ants1")[1]!).toBeGreaterThanOrEqual(footprintTop(ground, 16.5, 20.5, L * 0.55));
    nests.update(queens());
    ants.update(frameOf(at));
    expect(heights("ants1")[0]!).toBeGreaterThanOrEqual(footprintTop(ground, 36.5, 36.5, L * 0.55));
  });

  it("lays a soft shadow on the surface under its middle and sides, on a mound, across two, at one's foot and on open ground", () => {
    const { ground } = board(), reach = L / 2;
    for (const [x, y] of [[36.5, 36], [16.5, 18.5], [18.1, 18.4], [39.9, 36.5], [40.1, 36.5], [6, 6]] as const) {
      const at = (dx: number, dy: number) => ground.standAt(x + dx * reach, y + dy * reach);
      const east = at(1, 0), west = at(-1, 0), north = at(0, -1), south = at(0, 1), [height, riseX, riseZ] = ground.lieAt(x, y, reach);
      // Measured where it is over a mound, read between the relief's vertices elsewhere.
      const digits = Math.hypot(x - 6, y - 6) < 1 ? 1 : 5;
      expect(height).toBeCloseTo(Math.max(at(0, 0), (east + west) / 2, (north + south) / 2), digits);
      expect(riseX).toBeCloseTo((east - west) / (2 * reach), digits);
      expect(riseZ).toBeCloseTo((north - south) / (2 * reach), digits);
    }
  });

  it("leaves the mound meshes and the relief query unchanged", () => {
    const { ground, nests } = board();
    const mound = scene.getMeshByName("mound0") as Mesh;
    const box = mound.getBoundingInfo().boundingBox;
    expect(box.maximumWorld.x - box.minimumWorld.x).toBeCloseTo(1.7 * 2 * SCALE, 3);
    expect(box.maximumWorld.y - mound.position.y).toBeCloseTo(0.55 * SCALE, 3);
    expect(mound.position.y).toBeCloseTo(ground.heightAt(16.5, 20.5) - 0.05 * SCALE, 5);
    const before = ground.heightAt(16.5, 20.5);
    nests.update(queens());
    expect(ground.heightAt(16.5, 20.5)).toBe(before);
    expect(ground.standAt(16.5, 20.5)).toBeCloseTo(before - 0.05 * SCALE + 0.55 * SCALE, 5);
  });
});

/**
 * One biting pair, colony 0 at x, y and colony 1 a tile below, at the bite's contact moment; both hovering when air.
 * Tick 10, as the 3D air fights' frames (air-fights.test.ts boardFrame).
 */
function fightFrame(x: number, y: number, air = false): Frame {
  const renderMs = 10 * TICK_MS + BITE_CONTACT_MS;
  const f = new Frame(); f.ensure(2); f.count = 2;
  f.tick = Math.floor(renderMs / TICK_MS); f.renderMs = renderMs;
  f.id.set([81, 17]); f.x.set([x, x]); f.y.set([y, y + 1]);
  f.alpha.fill(1); f.agent.fill(-1); f.colony.set([0, 1]);
  f.engagements = [{ a: 81, b: 17, tick: 10 }, { a: 17, b: 81, tick: 10 }];
  f.fights = [{ a: 81, b: 17, x, y: y + 0.5, tick: 10, ageMs: 0 }, { a: 17, b: 81, x, y: y + 0.5, tick: 10, ageMs: 0 }];
  const hover: StreamFlyer = { state: "hovering", destX: 0, destY: 0 };
  const ants: StreamAnts = {
    count: 2, id: Uint32Array.from([81, 17]), x: new Uint16Array(2), y: new Uint16Array(2), heading: new Uint8Array(2),
    colony: Uint8Array.from([0, 1]), agent: new Int16Array(2).fill(-1), flyers: air ? [hover, hover] : [null, null],
  };
  f.ants = ants;
  return f;
}

/** Every drawn instance of the named meshes: position (world) and scale. */
function instances(prefix: string): { x: number; y: number; z: number; s: number }[] {
  const out: { x: number; y: number; z: number; s: number }[] = [];
  for (const mesh of scene.meshes as Mesh[]) {
    if (!mesh.name.startsWith(prefix) || !mesh.isEnabled() || !mesh.thinInstanceCount) continue;
    const data = mesh._thinInstanceDataStorage.matrixData!;
    for (let k = 0; k < mesh.thinInstanceCount; k++) out.push({ x: data[k * 16 + 12]!, y: data[k * 16 + 13]!, z: data[k * 16 + 14]!, s: data[k * 16]! });
  }
  return out;
}

describe("3D fight effects on and beside nest mounds", () => {
  // On the lone mound's centre and mid-slope, just outside its rim with the bodies reaching onto it, and on open ground.
  const cases = [["on the mound", 36.5, 36], ["mid-slope", 38.5, 36], ["beside the mound", 40, 36], ["off every mound", 6, 6]] as const;

  /** The pair's drawn bodies (ground workers or hovering flyers), the spark and the air ring after one draw. */
  function draw(x: number, y: number, air: boolean) {
    const { ground, ants } = board();
    const battles = new Battles3D(scene, ground);
    const frame = fightFrame(x, y, air);
    ants.update(frame);
    battles.update(frame, 10);
    const bodies = instances(air ? "flyers-" : "ants");
    expect(bodies).toHaveLength(2);
    const sparks = instances("fight-sparks");
    expect(sparks).toHaveLength(1);
    return { ground, bodies, spark: sparks[0]!, rings: instances("air-fight-ring") };
  }
  /** A body's drawn height above the relief under it, less the 0.02 every standing body is drawn above its ground. */
  const rise = (ground: Ground, b: { x: number; y: number; z: number }, standing: number) => b.y - standing - ground.heightAt(b.x, ground.mapH - b.z);

  for (const [where, x, y] of cases) {
    it(`draws a ground fight's spark at its fighters' drawn height ${where}, its size unchanged`, () => {
      const { ground, bodies, spark, rings } = draw(x, y, false);
      const contactY = ground.mapH - spark.z;
      const mean = (rise(ground, bodies[0]!, 0.02) + rise(ground, bodies[1]!, 0.02)) / 2;
      expect(spark.y).toBeCloseTo(ground.heightAt(spark.x, contactY) + 0.09 + mean, 5);
      // At the bodies' drawn height: within the relief's change between the bodies and their contact.
      expect(Math.abs(spark.y - 0.09 - ((bodies[0]!.y + bodies[1]!.y) / 2 - 0.02))).toBeLessThan(0.02);
      expect(spark.s).toBeCloseTo(0.035, 6);
      expect(rings).toHaveLength(0);
      if (where === "off every mound") {
        expect(mean).toBeCloseTo(0, 6);
        expect(spark.y).toBeCloseTo(ground.heightAt(spark.x, contactY) + 0.09, 6);
      } else {
        // Beside the rim only the bodies' nearer edge reaches onto the mound, so they stand a little up its foot.
        expect(mean, where).toBeGreaterThan(where === "beside the mound" ? 0.005 : 0.3);
        if (where !== "beside the mound") expect(spark.y).toBeGreaterThan(moundTop(ground, spark.x, contactY));
      }
    });
  }

  for (const [where, x, y] of [cases[0], cases[3]]) {
    it(`draws an air fight's spark and ring ${where} at its flyers' drawn height: the mound's rise and the flight`, () => {
      const { ground, bodies, spark, rings } = draw(x, y, true);
      const mean = (rise(ground, bodies[0]!, 0) + rise(ground, bodies[1]!, 0)) / 2;
      expect(spark.y).toBeCloseTo(ground.heightAt(spark.x, ground.mapH - spark.z) + 0.09 + mean, 5);
      expect(spark.s).toBeCloseTo(0.05, 6);
      expect(rings).toHaveLength(1);
      expect(rings[0]!.y).toBeCloseTo(ground.heightAt(rings[0]!.x, ground.mapH - rings[0]!.z) + 0.09 + mean, 2);
      if (where === "on the mound") expect(spark.y).toBeGreaterThan(moundTop(ground, spark.x, ground.mapH - spark.z) + 0.2);
    });
  }
});
