/**
 * Flyers' take-offs and landings show as moments where they happen, on the delayed clock: in recorded playback, in live
 * (worker-prepared) playback at the same playback time, after a seek (a fresh playback fed from the start, as a replay
 * seek is) and when joining while flyers are already airborne; a colony's view keeps its own moments and the ones it sees.
 */
import { describe, expect, it } from "vitest";
import { Texture, type Renderer } from "pixi.js";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine.js";
import { Scene } from "@babylonjs/core/scene.js";
import type { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import { Ants } from "../../web/src/ants.ts";
import { Ants3D } from "../../web/src/board3d/ants3d.ts";
import { COLONY_RGB, Ground } from "../../web/src/board3d/ground.ts";
import { SUB_TILE, type StreamAnts, type StreamEvent, type StreamFlyer, type StreamFull, type StreamMessage, type StreamSetup } from "../../src/live/format.ts";
import { TICK_MS } from "../../src/live/snapshot.ts";
import { FLIGHT_MOMENT_MS, Frame, Playback, RENDER_DELAY_MS, TickPreparation, type Flight, type StreamFlightEvent } from "../../web/src/buffer.ts";
import { FlightPoses } from "../../web/src/flyer-lift.ts";
import { TeamView } from "../../web/src/team-view.ts";

/** Every stream plays at grid scale 2: the scene is laid out in original tiles and placed at t(tile) fine tiles. */
const t = (tile: number) => tile * 2;
const W = t(40), H = t(20);
const sub = (tile: number) => tile * SUB_TILE + SUB_TILE / 2;
const setup = { mapW: W, mapH: H, gridScale: 2, ticksPerSecond: 10, matchTicks: 7200, idleTicks: 300, overrunRadiusTiles: 2,
  queens: [[sub(t(2)), sub(t(5))], [sub(t(38)), sub(t(5))]] } as StreamSetup;
const full = (): StreamFull => ({ match: 7, setup, territory: new Uint8Array(W * H), marks: [], agents: [], overrun: [0, 0], overrunRequired: 100, deaths: [0, 0], result: null });

/** Ant 1 (colony 0) is a flyer on the ground at join; ant 2 (colony 1) is a flyer already airborne at join; ant 3 is a worker. */
const ANT = { 1: [t(5), t(5)], 2: [t(30), t(5)], 3: [t(6), t(6)] } as const;
type State = StreamFlyer["state"];
function ants(one: State, two: State): StreamAnts {
  const flyer = (state: State): StreamFlyer => (state === "flying" ? { state, destX: sub(t(20)), destY: sub(t(10)) } : { state });
  return {
    count: 3,
    id: Uint32Array.from([1, 2, 3]),
    x: Uint16Array.from([sub(ANT[1][0]), sub(ANT[2][0]), sub(ANT[3][0])]),
    y: Uint16Array.from([sub(ANT[1][1]), sub(ANT[2][1]), sub(ANT[3][1])]),
    heading: new Uint8Array(3),
    colony: Uint8Array.from([0, 1, 0]),
    agent: Int16Array.from([-1, -1, -1]),
    flyers: [flyer(one), flyer(two), null],
  };
}

const TAKEOFF = 105, LANDING_2 = 112, LANDING_1 = 130, LAST = 150;
/** The agreed stream events, carried in messages as the stream will carry them. */
const flight = (e: StreamFlightEvent) => e as unknown as StreamEvent;
const takeoff = (antId: 1 | 2, colony: 0 | 1, at: readonly [number, number]) => flight({ kind: "takeoff", antId, colony, x: sub(at[0]), y: sub(at[1]) });
const landing = (antId: 1 | 2, colony: 0 | 1, at: readonly [number, number]) => flight({ kind: "landing", antId, colony, x: sub(at[0]), y: sub(at[1]) });

/** The match from join (tick 100) to LAST: ant 1 takes off at TAKEOFF and lands at LANDING_1; ant 2, airborne at join, lands at LANDING_2. */
function match(): StreamMessage[] {
  const out: StreamMessage[] = [];
  for (let tick = 100; tick <= LAST; tick++) {
    const one: State = tick < TAKEOFF ? "grounded" : tick < LANDING_1 ? "flying" : "lockedOut";
    const two: State = tick < LANDING_2 ? "flying" : "lockedOut";
    const events: StreamEvent[] = [];
    if (tick === TAKEOFF) events.push(takeoff(1, 0, ANT[1]));
    if (tick === LANDING_2) events.push(landing(2, 1, ANT[2]));
    if (tick === LANDING_1) events.push(landing(1, 0, [t(9), t(5)]));
    out.push({ tick, ants: ants(one, two), full: tick === 100 ? full() : null, events });
  }
  return out;
}

/** Recorded playback: every message arriving on time, sampled so playback shows exactly tick `at` (plus `extraMs`). */
function recordedAt(messages: readonly StreamMessage[], at: number, extraMs = 0): Frame {
  const p = new Playback();
  for (const m of messages) p.push(m, m.tick * TICK_MS);
  const f = new Frame();
  p.sample(at * TICK_MS + RENDER_DELAY_MS + extraMs, f);
  return f;
}

const moments = (f: Pick<Frame, "flights">) => f.flights.map((m) => `${m.kind} ${m.antId} @${m.x},${m.y} +${Math.round(m.ageMs)}`);
const at = (tile: readonly [number, number]) => `${tile[0] + 0.5},${tile[1] + 0.5}`;

describe("take-off and landing moments in playback", () => {
  const messages = match();

  it("shows each take-off and landing from the tick its message carries, at its ground point, for FLIGHT_MOMENT_MS", () => {
    const span = FLIGHT_MOMENT_MS / TICK_MS;
    expect(moments(recordedAt(messages, TAKEOFF - 1))).toEqual([]);
    expect(moments(recordedAt(messages, TAKEOFF))).toEqual([`takeoff 1 @${at(ANT[1])} +0`]);
    expect(moments(recordedAt(messages, TAKEOFF, 50))).toEqual([`takeoff 1 @${at(ANT[1])} +50`]);
    expect(moments(recordedAt(messages, LANDING_2))).toEqual([`takeoff 1 @${at(ANT[1])} +${(LANDING_2 - TAKEOFF) * TICK_MS}`, `landing 2 @${at(ANT[2])} +0`]);
    expect(moments(recordedAt(messages, TAKEOFF + span))).toEqual([`landing 2 @${at(ANT[2])} +${(TAKEOFF + span - LANDING_2) * TICK_MS}`]);
    expect(moments(recordedAt(messages, LANDING_2 + span))).toEqual([]);
    expect(moments(recordedAt(messages, LANDING_1 + 3))).toEqual([`landing 1 @${at([t(9), t(5)])} +300`]);
    expect(moments(recordedAt(messages, LANDING_1 + span))).toEqual([]);
    const f = recordedAt(messages, LANDING_1);
    expect(f.flights[0]).toEqual({ antId: 1, kind: "landing", colony: 0, x: t(9) + 0.5, y: t(5) + 0.5, ageMs: 0 } satisfies Flight);
  });

  it("joining while flyers are airborne shows no take-off for them, and their landings as they come", () => {
    // From the join to just before the first landing, the only moment is ant 1's own take-off, after the join.
    for (let tick = 100; tick < LANDING_2; tick++) expect(recordedAt(messages, tick).flights.every((m) => m.antId === 1 && m.kind === "takeoff")).toBe(true);
    // Joining later, with both flyers airborne (ant 1 since TAKEOFF): nothing is shown until a landing.
    const late = messages.slice(TAKEOFF + 10 - 100);
    late[0] = { ...late[0]!, full: full() };
    expect(moments(recordedAt(late, TAKEOFF + 10))).toEqual([]);
    expect(moments(recordedAt(late, LANDING_1))).toEqual([`landing 1 @${at([t(9), t(5)])} +0`]);
  });

  it("after a seek, a fresh playback fed from the start shows the moments continuous playback shows there", () => {
    for (const target of [TAKEOFF + 3, LANDING_2 + 2, LANDING_2 + 9, LANDING_1 + 4]) {
      const fed = messages.filter((m) => m.tick <= target);
      expect(moments(recordedAt(fed, target))).toEqual(moments(recordedAt(messages, target)));
    }
    expect(moments(recordedAt(messages.filter((m) => m.tick <= TAKEOFF + 3), TAKEOFF + 3))).toEqual([`takeoff 1 @${at(ANT[1])} +300`]);
  });

  it("a reconnect's full snapshot clears moments already shown, as it does fights", () => {
    const p = new Playback(), f = new Frame();
    for (const m of messages.filter((m) => m.tick <= TAKEOFF + 2)) p.push(m, m.tick * TICK_MS);
    p.push({ ...messages[TAKEOFF + 3 - 100]!, full: full() }, (TAKEOFF + 3) * TICK_MS);
    p.sample((TAKEOFF + 3) * TICK_MS + RENDER_DELAY_MS, f);
    expect(f.flights).toEqual([]);
  });

  it("live, worker-prepared playback shows the same moments as recorded playback at the same playback time", () => {
    const live = new Playback({ live: true }), worker = new TickPreparation();
    for (const m of messages) {
      // The worker's output crosses a structured clone to the page (intake.worker.ts).
      const prepared = worker.prepare(m);
      if (prepared) live.pushPrepared(structuredClone(prepared), m.tick * TICK_MS);
    }
    const recorded = new Playback();
    for (const m of messages) recorded.push(m, m.tick * TICK_MS);
    const a = new Frame(), b = new Frame();
    const seen = new Set<string>();
    for (let now = LAST * TICK_MS; now <= LAST * TICK_MS + 6000; now += 16) {
      if (!live.sample(now, a)) continue;
      recorded.sample(a.renderMs + RENDER_DELAY_MS, b);
      expect(b.renderMs).toBe(a.renderMs);
      expect(moments(a)).toEqual(moments(b));
      for (const m of a.flights) seen.add(`${m.kind} ${m.antId}`);
    }
    expect([...seen].sort()).toEqual(["landing 1", "landing 2", "takeoff 1"]);
  });

  it("a message with no take-off or landing leaves the frame's moments empty", () => {
    const quiet = messages.map((m) => ({ ...m, events: m.events.filter((e) => !["takeoff", "landing"].includes((e as { kind: string }).kind)) }));
    for (let tick = 100; tick <= LAST; tick++) expect(recordedAt(quiet, tick).flights).toEqual([]);
  });

  it("a colony's view keeps its own flyers' moments and the others' only where it sees", () => {
    const f = recordedAt(messages, LANDING_2);
    expect(moments(f).map((m) => m.split(" @")[0])).toEqual(["takeoff 1", "landing 2"]);
    const view = new TeamView();
    view.choice = 0;
    expect(view.apply(f).flights.map((m) => m.antId)).toEqual([1]);
    view.choice = 1;
    expect(view.apply(f).flights.map((m) => m.antId)).toEqual([2]);
    view.choice = "full";
    expect(view.apply(f).flights.map((m) => m.antId)).toEqual([1, 2]);
  });
});

/** Read the 2D particle offset and 3D instance elevation for ant 1. */
function flyerHeights(scene: Scene) {
  const board2d = new Ants({ resolution: 1, generateTexture: () => Texture.WHITE } as unknown as Renderer, 20, 10);
  const board3d = new Ants3D(scene, new Ground(scene, W, H), 0.5, COLONY_RGB);
  return (f: Frame) => {
    board2d.update(f); board3d.update(f);
    // Ant 1 is the only flyer of colony 0; its wing pose can change during descent.
    const herd = ["flyers-landed0", "flyers-flying0"].map(name => scene.getMeshByName(name) as Mesh).find(m => m.thinInstanceCount > 0)!;
    return [f.y[0]! - board2d.antLayer.particleChildren[0]!.y, herd._thinInstanceDataStorage.matrixData![13]!] as const;
  };
}

describe("the body uses flight events to rise and settle", () => {
  it.each([0, 1, 2])("landing %i ticks into a rise settles from the reached height on both boards, including after a seek", (ticks) => {
    const landTick = TAKEOFF + ticks;
    const messages = match().map(m => m.tick < landTick ? m : {
      ...m, ants: ants("lockedOut", "flying"), events: [
        ...m.events.filter(e => e.kind === "takeoff"),
        ...(m.tick === landTick ? [landing(1, 0, ANT[1])] : []),
      ],
    });
    const engine = new NullEngine(), scene = new Scene(engine);
    try {
      const heights = flyerHeights(scene);
      const ground = heights(recordedAt(messages, TAKEOFF - 1));
      // The uninterrupted flight supplies the actual height (bob included) at the instant of landing.
      const reached = heights(recordedAt(match(), landTick));
      const pb = new Playback();
      for (const m of messages) pb.push(m, m.tick * TICK_MS);
      const remaining = 300 - ticks * TICK_MS;
      const half = remaining / 2, f = new Frame();
      let previous = reached;
      for (const age of [0, 1, half, remaining, remaining + 100]) {
        expect(pb.sample(landTick * TICK_MS + age + RENDER_DELAY_MS, f)).toBe(true);
        const drawn = heights(f);
        for (const i of [0, 1] as const) {
          expect(drawn[i]).toBeLessThanOrEqual(previous[i] + 1e-6);
          if (age === 0) expect(drawn[i]).toBeCloseTo(reached[i], 5);
          if (age === half) expect(drawn[i]).toBeCloseTo((ground[i] + reached[i]) / 2, 5);
          if (age >= remaining) expect(drawn[i]).toBeCloseTo(ground[i], 5);
        }
        previous = drawn;
      }
      // Seek back into the descent: fresh playback fed from the start, with no intervening draws.
      const sought = heights(recordedAt(messages.filter(m => m.tick <= landTick + Math.ceil(half / TICK_MS)), landTick, half));
      for (const i of [0, 1] as const) expect(sought[i]).toBeCloseTo((ground[i] + reached[i]) / 2, 5);
    } finally { scene.dispose(); engine.dispose(); }
  });

  it("keeps a visible enemy's descent when its take-off tile leaves sight, including after a seek", () => {
    const land = TAKEOFF + 1, row = 10;
    const messages = match().map(m => {
      const at = m.tick, a = ants(at < TAKEOFF ? "grounded" : at < land ? "flying" : "lockedOut", "grounded");
      // Colony 1's observer sees 12 tiles: first both event tiles, then only the landing, then neither.
      a.x.set([sub(at < land ? 20 : 21), sub(at < land + 1 ? 32 : at <= land + 2 ? 33 : 34), sub(5)]);
      a.y.fill(sub(row));
      const events = at === TAKEOFF ? [takeoff(1, 0, [20, row])] : at === land ? [landing(1, 0, [21, row])] : [];
      return { ...m, ants: a, events };
    });
    const engine = new NullEngine(), scene = new Scene(engine);
    try {
      const heights = flyerHeights(scene), view = new TeamView(); view.choice = 1;
      const pb = new Playback(), f = new Frame();
      for (const m of messages) pb.push(m, m.tick * TICK_MS);
      const check = (frame: Frame, age: number) => {
        const expected = heights(frame), shown = view.apply(frame);
        expect(Array.from(shown.id.subarray(0, shown.count))).toEqual([1, 2]);
        // Pin the original colony-view output: no take-off location appears after the observer moves.
        expect(shown.flights).toEqual([
          ...(age < 100 ? [{ kind: "takeoff", colony: 0, antId: 1, x: 20.5, y: row + 0.5, ageMs: age + TICK_MS }] : []),
          { kind: "landing", colony: 0, antId: 1, x: 21.5, y: row + 0.5, ageMs: age },
        ]);
        expect([...shown.flightTiming]).toStrictEqual([[1, { takeoffAgeMs: age + TICK_MS, landingAgeMs: age }]]);
        expect(heights(shown)).toEqual(expected);
      };
      for (const age of [0, 99, 100, 150, 200]) {
        expect(pb.sample(land * TICK_MS + age + RENDER_DELAY_MS, f)).toBe(true);
        check(f, age);
      }
      const hidden = view.apply(recordedAt(messages, land + 3));
      expect(Array.from(hidden.id.subarray(0, hidden.count))).toEqual([2]);
      expect(hidden.flights).toEqual([]);
      expect([...hidden.flightTiming]).toEqual([]);
      check(recordedAt(messages.filter(m => m.tick <= land + 2), land, 150), 150);
    } finally { scene.dispose(); engine.dispose(); }
  });

  it.each([false, true])("at 0, 150 and 300 ms (reduced: %s)", (reduced) => {
    const poses = new FlightPoses(), messages = match();
    for (const [age, fraction] of [[0, 0], [150, 0.5], [300, 1]]) {
      for (const [tick, state] of [[TAKEOFF, "flying"], [LANDING_1, "lockedOut"]] as const) {
        poses.update(recordedAt(messages, tick + Math.floor(age! / 100), age! % 100), reduced);
        const pose = poses.forFlyer(1, state);
        const rise = reduced ? 1 : fraction!;
        expect(pose.height).toBeCloseTo(state === "flying" ? rise : 1 - rise);
        if (reduced) expect(pose.bob).toBe(0);
      }
    }
  });
});
