import { expect, it } from "vitest";
import { encodePublicMessage } from "../../src/live/format.ts";
import { SpectatorRecorder } from "../../src/live/model.ts";
import { Game } from "../../src/mcp/game.ts";
import { rulesConfig } from "../../src/sim/config.ts";
import { newMatchConfig } from "../../src/sim/gridScale.ts";
import { headerLine, replay, stateHash, tickLine } from "../../src/sim/log.ts";
import { cloneState, createMatch } from "../../src/sim/map.ts";
import { step } from "../../src/sim/step.ts";
import { quadrantMatchMaps } from "../../src/sim/mapShapes.ts";

const simConfig = { ...newMatchConfig(rulesConfig("redesign")), ffaTerritoryWinnerFirst: true };
// Captured before board reuse, with the default nests and no joined agents. Includes RNG and config order.
const cases = [
  ["open-field", 8, "547f88faf0807f0f", "7b5193220ad97fb1"],
  ["three-crossings-v2", 15, "c19b27e248604b59", "2bfccc332b2fc642"],
  ["central-lake-v2", 1, "5cbf03fbf6eae78c", "9408a04b894fc46a"],
  ["isthmus", 2, "6270ec458c28adfc", "d1bd1d7023ec58e7"],
  ["twin-shields", 7, "891550697ebaf8e2", "beb0850c8148c131"],
  ["four-lanes", 6, "4fced8a802c15dfb", "a609a98e2c6de145"],
  ["wide-plain", 4, "4bbceed43f1a5f8b", "6daf584f1cc2c02a"],
  ["four-coves", 1, "349f6f753049904c", "812952f1509d6df4"],
  ["crossroads", 2, "0af79aa99b64db8c", "d5adc7ee3aebbb77"],
  ["strait", 6, "171b41c96e8e09b6", "a9446268c8fb4433"],
] as const;

it.each(cases)("plays the original board and first tick on %s", (map, seed, initial, first) => {
  const logs: string[] = [];
  let now = 0;
  const game = new Game({ simConfig, now: () => now, onLogLine: line => logs.push(line),
    slot: { identityOf: async () => undefined, locate: async () => undefined } });
  const four = quadrantMatchMaps().some(m => m.id === map);
  game.seatLobby("start", Array.from({ length: four ? 4 : 2 }, (_, colony) => ({ identityId: `s${colony}`, displayName: `seat ${colony}`, colony })),
    four ? "quadrants" : null);
  const draw = game.drawLobbyBoard(seed);
  let next = draw.next();
  while (!next.done) next = draw.next();
  now = next.value();
  const start = game.prepareStart(seed, true);
  let prepared = start.next();
  while (!prepared.done) prepared = start.next();
  prepared.value();
  const state = game.match!.state;
  expect(state.terrain!.mapId).toBe(map);
  expect(stateHash(state)).toBe(initial);
  expect(stateHash(createMatch(seed, state.config))).toBe(initial);
  expect(stateHash(game.tick()!.state)).toBe(first);
  expect(stateHash(replay(logs, 1))).toBe(first);
});

it.each([[2, 4], [4, 6]])("replays the ordered joins, including a join during preparation (%i colonies)", async (count, seed) => {
  let now = 0;
  const logs: string[] = [];
  const options = { simConfig, now: () => now, slot: { identityOf: async () => undefined, locate: async () => undefined } };
  const game = new Game({ ...options, onLogLine: line => logs.push(line) });
  const roster = Array.from({ length: count }, (_, colony) => ({ identityId: `s${colony}`, displayName: `seat ${colony}`, colony }));
  game.seatLobby("start", roster, count === 4 ? "quadrants" : null);
  const deadline = game.beginLobbyStart(seed);
  const ids: string[] = [];
  async function join(i: number) {
    const joined = (await game.joinSeated(`s${i}`))!;
    expect(joined.outcome.kind).toBe("queued");
    ids.push(joined.agentId!);
  }
  for (let i = 0; i < count - 1; i++) await join(i);
  const { terrain, box } = game.nestSelection(ids[0]!, true)!;
  const row = terrain!.rows.findIndex(text => text.includes("."));
  const x = box.x + terrain!.rows[row]!.indexOf("."), y = box.y + row;
  expect(game.pickNest(ids[0]!, x, y)).toEqual({ ok: true });
  now = deadline;
  const start = game.prepareStart(seed, true);
  expect(start.next().done).toBe(false);
  expect(start.next().done).toBe(false); // First set of join inputs captured.
  expect(game.pickNest(ids[0]!, x, y)).toEqual({ ok: false, reason: "window_closed" });
  await join(count - 1);
  const saved = game.saveMatch();
  expect(saved).toMatchObject({ phase: "start", start: { remainingMs: 0, picks: [["s0", x, y]] } });
  let next = start.next();
  while (!next.done) {
    expect(game.match).toBeNull();
    expect(logs).toEqual([]);
    next = start.next();
  }
  next.value();
  const initial = game.match!.state;
  const restored = new Game(options);
  restored.resumeMatch(saved);
  now = restored.activateResumedStart()!.closesAt;
  restored.finishLobbyStart();
  const reference = createMatch(seed, initial.config);
  expect(stateHash(initial)).toBe(stateHash(reference));
  const inputs = ids.map((agentId, placement) => ({ type: "join" as const, agentId, placement, queenId: 0 }));
  const actualStream = new SpectatorRecorder(initial), expectedStream = new SpectatorRecorder(reference);
  const actual = game.tick()!, expected = step(cloneState(reference), inputs, undefined, undefined, undefined, false, true);
  expect(logs).toEqual([headerLine(seed, initial.config), tickLine(0, inputs, false, true)]);
  expect(actual.results).toEqual(expected.results);
  expect(actual.events).toEqual(expected.events);
  expect(encodePublicMessage({ ...actualStream.record(actual), full: null }))
    .toEqual(encodePublicMessage({ ...expectedStream.record(expected), full: null }));
  expect(stateHash(actual.state)).toBe(stateHash(expected.state));
  expect(stateHash(restored.tick()!.state)).toBe(stateHash(expected.state));
  game.tick();
  expect(stateHash(game.match!.state)).toBe(stateHash(replay(logs, 2)));
}, 15_000);
