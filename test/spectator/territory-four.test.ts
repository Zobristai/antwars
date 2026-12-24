/**
 * A recorded four-colony match reaches the ground's territory texture through the stream as the page plays it: recorder,
 * wire encoding and decoding, playback. Each colony's tiles hold its own level, and an eliminated colony's former tiles
 * are neutral. ground3d-four-colonies.test.ts checks the levels, edges and shader themselves.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine.js";
import type { RawTexture } from "@babylonjs/core/Materials/Textures/rawTexture.js";
import { Scene } from "@babylonjs/core/scene.js";
import { decodeMessage, encodePublicMessage, type StreamMessage } from "../../src/live/format.ts";
import { SpectatorRecorder } from "../../src/live/model.ts";
import { TICK_MS } from "../../src/live/snapshot.ts";
import { rulesConfig, SUB, type MapDefinition, type SimConfig } from "../../src/sim/config.ts";
import { newMatchConfig } from "../../src/sim/gridScale.ts";
import { createMatch } from "../../src/sim/map.ts";
import { advance } from "../../src/sim/step.ts";
import type { SimInput, SimState } from "../../src/sim/types.ts";
import { addAnt } from "../sim/fixtures.ts";
import { Frame, Playback, RENDER_DELAY_MS } from "../../web/src/buffer.ts";
import { Ground } from "../../web/src/board3d/ground.ts";
import { COLONY_LEVEL, NEUTRAL_LEVEL, laterColonies } from "../../web/src/board3d/owner-levels.ts";

let engine: NullEngine, scene: Scene;
beforeEach(() => { engine = new NullEngine(); scene = new Scene(engine); });
afterEach(() => { vi.restoreAllMocks(); scene.dispose(); engine.dispose(); });

/** Test-only quadrant geometry (as in test/live/four-colony-recorder.test.ts). */
const QUADRANTS: MapDefinition = {
  id: "fixture-quadrants", name: "Fixture Quadrants",
  water: [{ x: 16, y: 2, width: 3, height: 9 }, { x: 4, y: 24, width: 10, height: 2 }],
  quadrant: {
    referenceWidth: 64, referenceHeight: 64, centreHalfWidth: 8, centreHalfHeight: 6, nestTileX: 7, nestTileY: 11,
    startArea: { x: 2, y: 4, width: 12, height: 15 },
    foodPatches: [{ tileX: 10, tileY: 20, radius: 2, perTile: 3 }, { tileX: 20, tileY: 14, radius: 1, perTile: 5 }],
    centreFood: [{ radius: 2, perTile: 4 }, { radius: 1, perTile: 2 }],
  },
};
const LIVE = newMatchConfig(rulesConfig("redesign"));
const CONFIG: SimConfig = { ...LIVE, combatGraceTicks: 0, queenHp: { ...LIVE.queenHp!, shieldTicks: 0 }, terrain: { ...LIVE.terrain!, maps: [QUADRANTS] } };
const JOINS: SimInput[] = [0, 1, 2, 3].map(c => ({ type: "join", agentId: `a${c}`, modelLabel: `model ${c}` }));

/** A four-colony match whose every message crosses the wire into the page's playback, as a recording plays. */
function recorded(state: SimState) {
  const recorder = new SpectatorRecorder(state);
  const wire = (m: StreamMessage) => decodeMessage(encodePublicMessage(m));
  const playback = new Playback();
  playback.push(wire({ ...recorder.initial(), full: recorder.initialFull() }), state.tick * TICK_MS);
  const play = (inputs: readonly SimInput[] = []) => {
    const rec = recorder.record(advance(state, inputs, undefined, undefined, undefined, false, true));
    playback.push(wire({ tick: rec.tick, ants: rec.ants, full: null, events: rec.events }), rec.tick * TICK_MS);
  };
  const shown = () => {
    const f = new Frame();
    expect(playback.sample(state.tick * TICK_MS + RENDER_DELAY_MS, f)).toBe(true);
    return f;
  };
  return { play, shown };
}

// Simulates and streams a whole match, which can outrun vitest's default 5 s on a busy machine.
it("gives the ground every colony's own level in a recorded four-colony match, and its eliminated colony's ground as neutral", () => {
  const state = createMatch(404, CONFIG);
  const { play, shown } = recorded(state);
  for (let t = 0; t < 200; t++) play(t === 0 ? JOINS : []);
  const before = shown();
  const { mapW, mapH } = before.board!.setup;
  expect(before.board!.setup.queens).toHaveLength(4);
  expect(new Set(before.territoryA)).toEqual(new Set([0, 1, 2, 3, 4]));
  const ground = new Ground(scene, mapW, mapH);
  const uploads = [ground.plugin.textures.a, ground.plugin.textures.b].map(texture => vi.spyOn(texture as RawTexture, "update"));
  /** Each tile's level and owned coverage as last uploaded for the frame's two bracketing ticks, and what its owners give. */
  const uploaded = () => uploads.map(upload => { const bytes = upload.mock.calls.at(-1)![0] as Uint8Array; return Array.from({ length: mapW * mapH }, (_, i) => [bytes[i * 4]!, bytes[i * 4 + 2]!]); });
  const expected = (f: Frame) => [f.territoryA, f.territoryB].map(owners => Array.from(owners, o => (o === 0 ? [NEUTRAL_LEVEL, 0] : [COLONY_LEVEL[o - 1]!, 255])));
  const levels = () => uploaded().map(tiles => new Set(tiles.map(([level]) => level)));
  ground.update(before, 0);
  expect(uploaded()).toEqual(expected(before));
  for (const shown of levels()) expect(shown).toEqual(new Set([NEUTRAL_LEVEL, ...COLONY_LEVEL]));
  // The recorded setup's four queens also give the ground its four-colony code.
  expect(ground.plugin.getCustomCode("fragment")!.CUSTOM_FRAGMENT_DEFINITIONS).toContain(laterColonies("uC2", "uC3"));
  // Colony 1's only queen, one bite from death, with colony 0's ants on her tile (as the recorder test eliminates it).
  const queen = state.colonies[1]!.queens![0]!;
  const [qx, qy] = [Math.floor(queen.queenX / SUB), Math.floor(queen.queenY / SUB)];
  queen.hp = 1;
  state.ants = state.ants.filter(a => a.colony !== 1 || Math.abs(Math.floor(a.x / SUB) - qx) > 8 || Math.abs(Math.floor(a.y / SUB) - qy) > 8);
  for (let i = 0; i < 4; i++) addAnt(state, 0, qx, qy, { hp: 100_000 });
  for (let k = 0; k < 6; k++) play();
  expect(state.colonies[1]!.eliminated).toMatchObject({ reason: "queens_killed" });
  const after = shown();
  for (const owners of [after.territoryA, after.territoryB]) expect(owners.includes(2)).toBe(false);
  ground.update(after, 16);
  expect(uploaded()).toEqual(expected(after));
  for (const shown of levels()) expect(shown).toEqual(new Set([NEUTRAL_LEVEL, ...[0, 2, 3].map(c => COLONY_LEVEL[c]!)]));
}, 30_000);
