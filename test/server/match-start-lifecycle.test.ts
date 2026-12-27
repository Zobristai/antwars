import { rmSync } from "node:fs";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { expect, it } from "vitest";
import type { MatchSave } from "../../src/handover/saveStore.ts";
import { Game } from "../../src/mcp/game.ts";
import { startServer } from "../../src/server.ts";
import { memorySlot, tempDir } from "./helpers.ts";

it.each(["shutdown", "close"])("%s during private tick 1 prevents publication", async action => {
  const world = memorySlot(), dataDir = tempDir();
  const saved: MatchSave[] = [], feed: number[] = [];
  const ending = Promise.withResolvers<void>();
  const server = await startServer({ port: 0, host: "127.0.0.1", dataDir, seed: 8, startPickWindowMs: 300,
    feed: { matchStarted: (_, state) => feed.push(state.tick), ticked: (_, out) => feed.push(out.state.tick) },
    slot: { ...world.slot, revision: "test", saves: {
      async write(save) { saved.push(save); }, async read() { return null; }, async settle() { return null; },
      async endInterim() { setImmediate(ending.resolve); },
    } },
  });
  try {
    const { lobbyId } = await world.seatLobby();
    await ending.promise;
    // endInterim resolved, but the private first tick has not been published.
    const game = server.game as Game;
    expect(game.openStart?.lobbyId).toBe(lobbyId);
    expect(game.match).toBeNull();
    if (action === "shutdown") await server.shutdown(5000);
    else await server.close();
    await yieldTurn();
    expect(feed).toEqual([]);
    expect(game.match).toBeNull();
    const final = saved.filter(save => !save.interim);
    if (action === "shutdown") {
      expect(final).toHaveLength(1);
      expect(final[0]).toMatchObject({ lobbyId, tick: 0, spectator: null, game: { phase: "start", start: { remainingMs: 0 } } });
    } else expect(final).toEqual([]);
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 10_000);

it("discards an abandoned start instead of installing it in a reused slot", () => {
  let now = 0;
  const logs: string[] = [];
  const game = new Game({ now: () => now, onLogLine: line => logs.push(line),
    slot: { identityOf: async () => undefined, locate: async () => undefined } });
  const seats = [0, 1].map(colony => ({ colony, identityId: String(colony), displayName: String(colony) }));
  game.seatLobby("old", seats);
  now = game.beginLobbyStart(8);
  const steps = game.prepareStart(8, true);
  expect(steps.next().done).toBe(false);
  game.endNotPlayed();
  game.seatLobby("new", seats);
  game.beginLobbyStart(8);
  expect(() => Array.from(steps)).toThrow("Match changed");
  expect(game.openStart?.lobbyId).toBe("new");
  expect(game.match).toBeNull();
  expect(logs).toEqual([]);
});
