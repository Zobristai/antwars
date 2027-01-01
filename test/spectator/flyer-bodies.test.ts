/**
 * Flyers through the stream's own bytes: a flyer has its own look on the ground (grounded or locked out), flying and
 * hovering; an airborne flyer is drawn above its position with its shadow left on the ground there. Constructed stream
 * messages, through live and recorded Playback, both in memory and encoded and decoded as the live stream and a
 * recording carry them, joining while flyers are airborne and starting again from a later snapshot as a seek does; no
 * match is simulated. flyers3d.test.ts checks each look's own mesh and wing beats.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine.js";
import type { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import { Scene } from "@babylonjs/core/scene.js";
import {
  FLYER_STREAM_VERSION, SUB_TILE, decodeMessage, encodePublicMessage, encodeReplayMessage, type StreamAnts, type StreamFlyer,
  type StreamMessage,
} from "../../src/live/format.ts";
import { TICK_MS } from "../../src/live/snapshot.ts";
import { Frame, Playback, RENDER_DELAY_MS, WALK_FRAME_MS } from "../../web/src/buffer.ts";
import { Ants3D } from "../../web/src/board3d/ants3d.ts";
import { COLONY_RGB, Ground } from "../../web/src/board3d/ground.ts";
import { flyerOf } from "../../web/src/flyer-state.ts";
import { AIR_LIFT_3D_TILES } from "../../web/src/flyer-lift.ts";
import { TeamView } from "../../web/src/team-view.ts";
import { scale2Packets } from "../../web/capture/scale2-recording.ts";

const full = decodeMessage(scale2Packets(1)[0]!).full!;
/** A worker's drawn length in tiles. */
const LENGTH = 0.5;
/** The tick from which the cast's second set of states holds (flyerState). */
const CHANGE = 40;

type State = StreamFlyer["state"];
interface Cast { id: number; x: number; y: number; colony: 0 | 1; soldier?: true; flyer?: (tick: number) => State }
/**
 * A worker and a soldier beside flyers in every state; a far worker of colony 1 that colony 0 cannot see.
 * From CHANGE the grounded flyer takes off, the flyer flying stops to hover and the hoverer lands.
 */
const CAST: readonly Cast[] = [
  { id: 1, x: 70, y: 60, colony: 1 },
  { id: 2, x: 4, y: 4, colony: 0 },
  { id: 3, x: 6, y: 4, colony: 1, soldier: true },
  { id: 4, x: 8, y: 4, colony: 0, flyer: (t) => t < CHANGE ? "grounded" : "flying" },
  { id: 5, x: 10, y: 4, colony: 1, flyer: () => "lockedOut" },
  { id: 6, x: 4, y: 8, colony: 0, flyer: (t) => t < CHANGE ? "flying" : "hovering" },
  { id: 7, x: 10, y: 8, colony: 1, flyer: (t) => t < CHANGE ? "hovering" : "grounded" },
];
/** What each ant should look like at a tick. */
type Look = "worker" | "soldier" | "ground" | "flying" | "hovering";
function expected(tick: number): Map<number, Look> {
  return new Map(CAST.map((a) => {
    const state = a.flyer?.(tick);
    return [a.id, state === undefined ? (a.soldier ? "soldier" : "worker") : state === "flying" ? "flying" : state === "hovering" ? "hovering" : "ground"];
  }));
}

function castFlyer(a: Cast, tick: number): StreamFlyer | null {
  const state = a.flyer?.(tick);
  if (state === undefined) return null;
  if (state === "lockedOut") return { state, takeOffTick: tick + 20 };
  if (state === "flying" || state === "hovering") return { state, destX: 30 * SUB_TILE, destY: 20 * SUB_TILE };
  return { state };
}

/** The cast at one tick; the airborne ants drift a little so playback interpolates them. */
function message(tick: number, snapshot: boolean, flyers = true): StreamMessage {
  const n = CAST.length;
  const drift = (a: Cast) => a.flyer?.(tick) === "flying" ? 0.05 * tick : 0;
  const ants: StreamAnts = {
    count: n, id: Uint32Array.from(CAST.map((a) => a.id)),
    x: Uint16Array.from(CAST.map((a) => Math.round((a.x + drift(a)) * SUB_TILE))),
    y: Uint16Array.from(CAST.map((a) => Math.round(a.y * SUB_TILE))),
    heading: Uint8Array.from(CAST.map((a) => 32 * a.id)), colony: Uint8Array.from(CAST.map((a) => a.colony)), agent: new Int16Array(n).fill(-1),
    caste: Uint8Array.from(CAST.map((a) => (a.soldier ? 1 : 0))), carrying: new Uint8Array(n),
    ...(flyers ? { flyers: CAST.map((a) => castFlyer(a, tick)) } : {}),
  };
  return { tick, full: snapshot ? structuredClone(full) : null, ants, events: [] };
}

/** How a message reaches Playback: as built, or encoded as the live stream or a recording carries it and decoded. */
type Path = "in memory" | "live bytes" | "recorded bytes";
/** A flyer-bearing message on the wire is the flyer stream version; decoding gives back every ant's flyer state. */
function carry(m: StreamMessage, path: Path): StreamMessage {
  if (path === "in memory") return m;
  const bytes = path === "live bytes" ? encodePublicMessage(m) : encodeReplayMessage(m);
  expect(bytes[2]).toBe(FLYER_STREAM_VERSION);
  const decoded = decodeMessage(bytes);
  expect(decoded.ants.flyers).toEqual(m.ants.flyers);
  return decoded;
}

/** Messages from tick `from` to `to`, the first a full snapshot (a join, or where a seek starts again). */
function messages(from: number, to: number, path: Path = "in memory"): StreamMessage[] {
  return Array.from({ length: to - from + 1 }, (_, k) => carry(message(from + k, k === 0), path));
}

let engine: NullEngine, scene: Scene, ground: Ground;
/** A copy of each instance buffer as last uploaded, not the array the board writes to. */
const uploads = new Map<unknown, Float32Array>();
beforeEach(() => {
  engine = new NullEngine(); uploads.clear();
  vi.spyOn(engine, "updateDynamicVertexBuffer").mockImplementation((buffer, data) => { uploads.set(buffer, Float32Array.from(data as Float32Array)); });
  scene = new Scene(engine); ground = new Ground(scene, full.setup.mapW, full.setup.mapH);
});
afterEach(() => { scene.dispose(); engine.dispose(); });
const board = () => new Ants3D(scene, ground, LENGTH, COLONY_RGB);
/** Draws a frame, forgetting earlier uploads. */
const draw = (ants: Ants3D, frame: Frame) => { uploads.clear(); ants.update(frame); };

const HERD: Record<Look, string> = { worker: "ants", soldier: "soldiers", ground: "flyers-landed", flying: "flyers-flying", hovering: "flyers-hovering" };
const LOOKS = Object.keys(HERD) as Look[];
const mesh = (name: string) => scene.getMeshByName(name) as Mesh;
/** Instance k's numbers, size of them, as the last draw uploaded them. */
function uploaded(name: string, buffer: { getBuffer(): unknown }, k: number, size: number): number[] {
  const data = uploads.get(buffer.getBuffer());
  expect(data, `${name} uploaded`).toBeDefined();
  return Array.from(data!.subarray(k * size, (k + 1) * size));
}
/** Each instance of a herd as uploaded: its place in tiles, its height above the ground there and its whole matrix. */
function drawn(name: string) {
  return Array.from({ length: mesh(name).thinInstanceCount }, (_, k) => {
    const matrix = uploaded(name, mesh(name)._thinInstanceDataStorage.matrixBuffer!, k, 16), x = matrix[12]!, y = ground.mapH - matrix[14]!;
    return { x, y, lift: matrix[13]! - ground.heightAt(x, y), rotation: -Math.atan2(matrix[2]!, matrix[0]!), matrix };
  });
}

/** An instance's lengths along its own x, y and z axes as seen from straight above: a shadow lies tilted with the ground. */
const planOf = (m: readonly number[]) => [0, 4, 8].map((o) => Math.hypot(m[o]!, m[o + 2]!));
/** The look whose wings a herd's own mesh has: spread, raised or folded, by their reach in ant lengths. */
function wings(name: string): string {
  const at = mesh(name).getVerticesData("position")!, part = mesh(name).getVerticesData("aLeg")!;
  let aside = 0, up = 0;
  for (let v = 0; v < at.length / 3; v++) if (part[v * 2] === -6) [aside, up] = [Math.max(aside, Math.abs(at[v * 3 + 2]!)), Math.max(up, at[v * 3 + 1]!)];
  return up === 0 ? "none" : aside > 0.5 ? "hovering" : up > 0.45 ? "flying" : aside < 0.2 ? "ground" : "other";
}
const turn = (a: number, b: number) => Math.atan2(Math.sin(b - a), Math.cos(b - a));

function sample(pb: Playback, nowMs: number): Frame {
  const frame = new Frame();
  expect(pb.sample(nowMs, frame)).toBe(true);
  return frame;
}

/** Draws a frame and checks it against the cast at its tick: each ant in its look's herd with that look's wings, only the airborne raised over their shadows. */
function check(ants: Ants3D, frame: Frame): Set<Look> {
  draw(ants, frame);
  const want = expected(frame.tick), looks = new Set<Look>(), airborne: [number, ReturnType<typeof drawn>[number]][] = [], next = new Map<string, number>();
  for (let i = 0; i < frame.count; i++) {
    const look = want.get(frame.id[i]!)!, herd = `${HERD[look]}${frame.colony[i]}`, k = next.get(herd) ?? 0;
    next.set(herd, k + 1);
    const p = drawn(herd)[k], what = `ant ${frame.id[i]} (${look}) at tick ${frame.tick}`;
    expect(p, what).toBeDefined();
    expect(p!.x, what).toBeCloseTo(frame.drawX?.[i] ?? frame.x[i]!, 4);
    expect(p!.y, what).toBeCloseTo(frame.drawY?.[i] ?? frame.y[i]!, 4);
    expect(turn(p!.rotation, frame.drawRotation?.[i] ?? frame.rotation[i]!), what).toBeCloseTo(0, 4);
    expect(wings(herd), what).toBe(look === "worker" || look === "soldier" ? "none" : look);
    if (look === "flying" || look === "hovering") {
      expect(Math.abs(p!.lift - AIR_LIFT_3D_TILES), what).toBeLessThan(LENGTH * 2 / 28 + 1e-5);
      airborne.push([i, p!]);
    } else expect(p!.lift, what).toBeCloseTo(0.02, 4);
    looks.add(look);
  }
  for (const herd of LOOKS.flatMap((look) => [`${HERD[look]}0`, `${HERD[look]}1`])) expect(mesh(herd).thinInstanceCount, herd).toBe(next.get(herd) ?? 0);
  // One shadow for each airborne flyer, on the ground there, with its body's heading and size.
  const shadows = drawn("flyer-shadows");
  expect(shadows).toHaveLength(airborne.length);
  airborne.forEach(([i, body], k) => {
    const shadow = shadows[k]!;
    expect(shadow.x).toBeCloseTo(frame.x[i]!, 4); expect(shadow.y).toBeCloseTo(frame.y[i]!, 4);
    expect(shadow.lift).toBeGreaterThan(0); expect(shadow.lift).toBeLessThan(AIR_LIFT_3D_TILES / 3);
    expect(turn(shadow.rotation, body.rotation)).toBeCloseTo(0, 5);
    planOf(shadow.matrix).forEach((size, axis) => expect(size).toBeCloseTo(planOf(body.matrix)[axis]!, 5));
  });
  return looks;
}

describe("flyers on the board", () => {
  for (const [mode, path] of [["live", "in memory"], ["recorded", "in memory"], ["live", "live bytes"], ["recorded", "recorded bytes"]] as const) {
    it(`${mode}, ${path}: tells landed, flying and hovering flyers apart from the first frame of a join while flyers are airborne, and follows each change of state`, () => {
      const pb = new Playback({ live: mode === "live" }), ants = board();
      let first: number | undefined;
      const seen = new Set<string>();
      for (const m of messages(0, 80, path)) {
        pb.push(m, m.tick * TICK_MS);
        const f = new Frame();
        if (!pb.sample(m.tick * TICK_MS, f)) continue;
        for (const look of check(ants, f)) seen.add(`${look}:${f.tick < CHANGE ? "before" : "after"}`);
        first ??= f.tick;
        // The hoverer, so its shadow too, faces along no axis.
        if (f.tick < CHANGE - 1) expect(Math.abs(Math.sin(2 * drawn("flyers-hovering1")[0]!.rotation))).toBeGreaterThan(0.9);
      }
      // The first frame drawn is of the snapshot the viewer joined on, flyers already in the air.
      expect(first).toBe(0);
      for (const look of LOOKS) for (const when of ["before", "after"]) expect(seen, look).toContain(`${look}:${when}`);
    });

    it(`${mode}, ${path}: starting again from a later snapshot, as a seek does, draws the states of that moment`, () => {
      const ants = board();
      for (const from of [10, CHANGE + 5]) {
        const pb = new Playback({ live: mode === "live" });
        for (const m of messages(from, from + 30, path)) pb.push(m, m.tick * TICK_MS);
        // The first frame drawn after the seek is of its own snapshot (live: once the buffer fills).
        const f = sample(pb, mode === "live" ? (from + 30) * TICK_MS : from * TICK_MS + RENDER_DELAY_MS);
        expect(f.tick).toBe(from);
        check(ants, f);
        check(ants, sample(pb, (from + 30) * TICK_MS + 60_000));
      }
    });
  }

  it("draws workers and soldiers exactly as a message without flyers draws them", () => {
    const pb = new Playback(), plain = new Playback();
    for (const m of messages(0, 30)) {
      pb.push(m, m.tick * TICK_MS);
      plain.push(message(m.tick, m.full !== null, false), m.tick * TICK_MS);
    }
    const f = sample(pb, 20 * TICK_MS + RENDER_DELAY_MS), g = sample(plain, 20 * TICK_MS + RENDER_DELAY_MS);
    const ants = board(), herds = ["ants0", "ants1", "soldiers0", "soldiers1"];
    const ids = new Set(CAST.filter((a) => !a.flyer).map((a) => a.id));
    // Without flyer states the stream's flyers are drawn as workers, so compare the cast's own workers and soldiers.
    const bodies = (frame: Frame) => {
      draw(ants, frame);
      const next = new Map<string, number>(), out: { id: number; matrix: number[]; colour: number[] }[] = [];
      for (let i = 0; i < frame.count; i++) {
        if (flyerOf(frame, i)) continue;
        const herd = `${frame.caste[i] === 1 ? "soldiers" : "ants"}${frame.colony[i]}`, k = next.get(herd) ?? 0;
        next.set(herd, k + 1);
        if (ids.has(frame.id[i]!)) out.push({ id: frame.id[i]!, matrix: drawn(herd)[k]!.matrix, colour: uploaded(herd, mesh(herd).getVertexBuffer("instanceColor")!, k, 4) });
      }
      return out;
    };
    const withFlyers = bodies(f);
    expect(mesh("flyer-shadows").thinInstanceCount).toBeGreaterThan(0);
    expect(withFlyers).toHaveLength(ids.size);
    expect(bodies(g)).toEqual(withFlyers);
    expect(mesh("flyer-shadows").thinInstanceCount).toBe(0);
    expect(herds.reduce((n, name) => n + mesh(name).thinInstanceCount, 0)).toBe(g.count);
  });

  it("bobs a flying and a hovering flyer above its place", () => {
    const pb = new Playback(), ants = board();
    for (const m of messages(0, 18)) pb.push(m, m.tick * TICK_MS);
    for (const herd of ["flyers-flying0", "flyers-hovering1"]) {
      // One whole bob: a 28th of its length up and down.
      const lifts: number[] = [];
      for (let ms = 900; ms < 900 + 3 * WALK_FRAME_MS; ms += 15) { draw(ants, sample(pb, ms + RENDER_DELAY_MS)); lifts.push(drawn(herd)[0]!.lift); }
      expect(Math.max(...lifts) - Math.min(...lifts), herd).toBeGreaterThan(0.9 * LENGTH * 2 / 28);
    }
  });

  it("finds each ant's flyer state by id in one colony's view, which leaves out the ants it cannot see", () => {
    const pb = new Playback();
    for (const m of messages(0, 30)) pb.push(m, m.tick * TICK_MS);
    const f = sample(pb, 20 * TICK_MS + RENDER_DELAY_MS);
    const view = new TeamView();
    view.choice = 0;
    const out = view.apply(f);
    // The far colony-1 worker, first in id order, is out of colony 0's sight: every later ant moves up one place.
    expect(out.count).toBe(f.count - 1);
    expect([...out.id.subarray(0, out.count)]).not.toContain(1);
    for (let i = 0; i < out.count; i++) expect(flyerOf(out, i)).toEqual(castFlyer(CAST.find((a) => a.id === out.id[i])!, f.tick));
    check(board(), out);
  });

  it("keeps a biting flyer's look and lift: its body is drawn above its position, its head biting", () => {
    // The flyer flying (colony 0) bites the hoverer (colony 1) beside it, each tick, in the air.
    const fight = (tick: number): StreamMessage => {
      const m = message(tick, tick === 0);
      const i = CAST.findIndex((a) => a.id === 6), j = CAST.findIndex((a) => a.id === 7);
      m.ants.x[i] = m.ants.x[j]! - SUB_TILE;
      m.ants.y[i] = m.ants.y[j]!;
      m.events = [{ kind: "fight", antId: 6, targetId: 7, colony: 0, tileX: Math.floor(m.ants.x[j]! / SUB_TILE), tileY: Math.floor(m.ants.y[j]! / SUB_TILE) }];
      return m;
    };
    const pb = new Playback();
    for (let t = 0; t < 30; t++) pb.push(fight(t), t * TICK_MS);
    const ants = board(), flying = mesh("flyers-flying0");
    let posed = 0;
    for (let at = 5 * TICK_MS; at < 25 * TICK_MS; at += 20) {
      const f = sample(pb, at + RENDER_DELAY_MS);
      draw(ants, f);
      const [body] = drawn("flyers-flying0");
      expect(flying.thinInstanceCount).toBe(1);
      const jaw = flying.getVertexBuffer("aBite")!.getFloatData(1, true)!, head = flying.getVertexBuffer("aHead")!.getFloatData(2, true)!;
      if ([jaw[0], head[0], head[1]].every((v) => v === 0)) continue;
      posed++;
      const i = [...f.id.subarray(0, f.count)].indexOf(6);
      const shadow = drawn("flyer-shadows").find((s) => Math.abs(s.x - f.x[i]!) < 1e-4 && Math.abs(s.y - f.y[i]!) < 1e-4);
      expect(shadow).toBeDefined();
      expect(body!.lift).toBeGreaterThan(shadow!.lift + AIR_LIFT_3D_TILES / 2);
    }
    expect(posed).toBeGreaterThan(0);
  });
});
