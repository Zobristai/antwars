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
  const preparing = Promise.withResolvers<void>();
  let ended = false;
  const server = await startServer({ port: 0, host: "127.0.0.1", dataDir, seed: 8, startPickWindowMs: 300,
    feed: { matchStarted: (_, state) => feed.push(state.tick), ticked: (_, out) => feed.push(out.state.tick) },
    slot: { ...world.slot, revision: "test", saves: {
      async write(save) { saved.push(save); }, async read() { return null; }, async settle() { return null; },
      async endInterim() { ended = true; },
    } },
  });
  try {
    const game = server.game as Game;
    const prepare = game.prepareStart.bind(game);
    game.prepareStart = function* (...args) {
      const steps = prepare(...args);
      for (;;) {
        const next = steps.next();
        if (next.done) return next.value;
        if (next.value === "tick") setImmediate(preparing.resolve);
        yield next.value;
      }
    };
    const { lobbyId } = await world.seatLobby();
    await preparing.promise;
    expect(ended).toBe(false);
    expect(saved.at(-1)).toMatchObject({ lobbyId, interim: true, game: { phase: "start" } });
    expect(game.openStart?.lobbyId).toBe(lobbyId);
    expect(game.match).toBeNull();
    if (action === "shutdown") await server.shutdown(5000);
    else await server.close();
    await yieldTurn();
    expect(feed).toEqual([]);
    expect(ended).toBe(false);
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

it("a join at the ownership fence cannot invalidate the prepared first tick", async () => {
  const world = memorySlot(), dataDir = tempDir();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const feed: number[] = [];
  const server = await startServer({ port: 0, host: "127.0.0.1", dataDir, seed: 8, startPickWindowMs: 300,
    feed: { matchStarted: () => feed.push(0), ticked: (_, out) => feed.push(out.state.agents.length) },
    slot: { ...world.slot, revision: "test", saves: {
      async write() {}, async read() { return null; }, async settle() { return null; },
      async endInterim() { entered.resolve(); await release.promise; },
    } },
  });
  try {
    const { keys } = await world.seatLobby();
    await entered.promise;
    const game = server.game as Game;
    const seat = await world.slot.identities.resolveKey(keys[0]!);
    if (!seat.ok) throw new Error("missing seat");
    const joined = game.joinSeated(seat.value.id);
    expect(game.match).toBeNull();
    expect(feed).toEqual([]);
    release.resolve();
    await yieldTurn();
    expect(feed).toEqual([0, 0]);
    expect((await joined)?.agentId).not.toBeNull();
    expect(feed.slice(0, 3)).toEqual([0, 0, 1]);
  } finally {
    release.resolve();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 10_000);
