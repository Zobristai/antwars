import { expect, it } from "vitest";
import { Game } from "../../src/mcp/game.ts";
import { rulesConfig } from "../../src/sim/config.ts";
import { newMatchConfig } from "../../src/sim/gridScale.ts";
import { replay, stateHash } from "../../src/sim/log.ts";
import { createMatch } from "../../src/sim/map.ts";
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
  game.finishLobbyStart();
  const state = game.match!.state;
  expect(state.terrain!.mapId).toBe(map);
  expect(stateHash(state)).toBe(initial);
  expect(stateHash(createMatch(seed, state.config))).toBe(initial);
  expect(stateHash(game.tick()!.state)).toBe(first);
  expect(stateHash(replay(logs, 1))).toBe(first);
});
