// A Quadrants match played end to end on one server serving the account tools and a lobby slot, under the production
// redesign rules: four join_queue calls make the lobby, the slot plays it on a test-only quadrant map with four
// colonies, each seat picks a free tile of its own box (or keeps a default nest there), every successful slot join names its colony, idle colonies leave one
// by one and the last one standing wins, and the lobby records the result unrated. With the shipped (empty) rotation a
// spectated server refuses the mode, ends a prepared quadrants lobby not played, and keeps streaming its 1v1 matches.
// A four-colony test lobby that names its map starts on that map, and its match log replays on it; the next lobby on
// the same slot that names no map starts on the map its seed draws.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountStores } from "../../src/accounts/service.ts";
import { createIdentities } from "../../src/identity/identities.ts";
import { createWatchRegistry } from "../../src/live/watch-registry.ts";
import { createLobbies, type Lobby, type Seat } from "../../src/lobby/lobbies.ts";
import { DEFAULT_MCP_CONFIG } from "../../src/mcp/config.ts";
import { KEY_RECHECK_MS } from "../../src/mcp/tools.ts";
import { QUADRANT_ROTATION_REQUIRED, type Game } from "../../src/mcp/game.ts";
import { isIndexMode } from "../../src/rating/harnessPhase.ts";
import { lobbyMatchType } from "../../src/replays/recorded-match-type.ts";
import { createRatings, RANKED_MODES, ratingCollection } from "../../src/rating/ratings.ts";
import { startServer, type GameServer } from "../../src/server.ts";
import { rulesConfig, SUB, type MapDefinition } from "../../src/sim/config.ts";
import { newMatchConfig } from "../../src/sim/gridScale.ts";
import { replay, stateHash } from "../../src/sim/log.ts";
import { selectMap } from "../../src/sim/terrain.ts";
import { startSpectatedServer, type SpectatedServer } from "../../src/spectator.ts";
import { ManualClock } from "../live/helpers.ts";
import { memoryWatchStore } from "../live/watch-fixtures.ts";
import { connect, tempDir, waitFor, type Agent } from "../server/helpers.ts";

/** Test-only quadrant geometry, not a production map. */
const FIXTURE: MapDefinition = {
  id: "fixture-quadrants", name: "Fixture Quadrants",
  water: [{ x: 16, y: 2, width: 3, height: 9 }],
  quadrant: {
    referenceWidth: 64, referenceHeight: 64, centreHalfWidth: 8, centreHalfHeight: 6, nestTileX: 7, nestTileY: 11,
    startArea: { x: 2, y: 4, width: 12, height: 15 }, foodPatches: [], centreFood: [{ radius: 2, perTile: 4 }],
  },
};
/** A second test-only quadrant map of the same geometry without water, so a rotation of two can name either. */
const FIXTURE_B: MapDefinition = { ...FIXTURE, id: "fixture-quadrants-b", name: "Fixture Quadrants B", water: [] };
/** The production rules: only the quadrants rotation differs between servers here. */
const LIVE = newMatchConfig(rulesConfig("redesign"));
const NAMES = ["Very Large Colony", "Lake Hodges Colony", "Sweetwater Colony", "Lake Skinner Colony"];
/**
 * Each colony's pick box, by hand: the fixture's start area (x 2-13, y 4-18 of a 64x64 quadrant) at grid scale 2 on the
 * 128x128 board, mirrored into each quadrant: colony 0 top left, 1 top right, 2 bottom left, 3 bottom right.
 */
const BOXES = [{ x: 4, y: 8 }, { x: 100, y: 8 }, { x: 4, y: 90 }, { x: 100, y: 90 }].map(corner => ({ ...corner, width: 24, height: 30 }));
const IDLE_SECONDS = 2;
const MCP = { ...DEFAULT_MCP_CONFIG, callsPerSecond: 100, houseIdleSeconds: IDLE_SECONDS };
const NO_MAP = "No Quadrants map is available yet, so the quadrants mode cannot be joined.";

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => {});
  vi.restoreAllMocks();
});

function value<T>(outcome: { ok: true; value: T } | { ok: false; reason: string }): T {
  if (!outcome.ok) throw new Error(outcome.reason);
  return outcome.value;
}

/** One in-memory store with its account stores; quadrantMaps "shipped" keeps the default rotation, the shipped pool. */
function world(quadrantMaps: readonly MapDefinition[] | "shipped") {
  const { store, docs } = memoryWatchStore();
  const identities = createIdentities(store);
  const lobbies = createLobbies(store, identities, { countdownMs: 50, publicSlots: 1, ...(quadrantMaps === "shipped" ? {} : { quadrantMaps }) });
  const accounts: AccountStores = { identities, lobbies, ratings: createRatings(store, identities) };
  const slot = { slot: "public-0", publicUrl: "http://127.0.0.1:1", lobbies, identities, pollMs: 10 };
  return { store, docs, identities, lobbies, accounts, slot };
}
type World = ReturnType<typeof world>;

/** The lobby whose pick window is open on server, if any. */
const openStartOf = (server: GameServer) => (server.game as unknown as Game).openStart?.lobbyId;

async function agent(server: GameServer): Promise<Agent> {
  const a = await connect(server.port);
  closers.push(() => a.close());
  return a;
}

async function claim(w: World, name: string) {
  return value(await w.identities.claimUsername(name));
}

async function ended(w: World, lobbyId: string): Promise<Lobby> {
  let lobby = value(await w.lobbies.readLobby(lobbyId));
  const deadline = Date.now() + 20_000;
  while (lobby.state !== "ended") {
    if (Date.now() > deadline) throw new Error(`lobby ${lobbyId} never ended`);
    await new Promise(resolve => setTimeout(resolve, 10));
    lobby = value(await w.lobbies.readLobby(lobbyId));
  }
  return lobby;
}

/** Store paths of every rating, rated-match and leaderboard row. */
const ratingPaths = (w: World) => [...w.docs.keys()].filter(path =>
  path.startsWith("ratedMatches/") || RANKED_MODES.some(mode => path.startsWith(`${ratingCollection(mode)}/`)));

/** A rated 1v1 lobby of two new identities, made as the queue makes one. */
async function ratedPair(w: World, prefix: string) {
  const keys = [await claim(w, `${prefix}-red`), await claim(w, `${prefix}-blue`)];
  const lobby = await w.store.transaction<Lobby>(async read => {
    const made = await w.lobbies.queuedMatchWrites(read, { mode: "1v1", colonies: keys.map(key => [{ id: key.identity.id, displayName: key.identity.displayName }]) }, Date.now());
    return { result: made.lobby, writes: made.writes };
  });
  return { lobbyId: lobby.id, keys };
}

/** Plays a rated 1v1 on server: red joins and keeps calling, blue joins and stays silent, so red wins by blue's idle loss. */
async function playRatedPair(w: World, server: GameServer, prefix: string) {
  const { lobbyId, keys } = await ratedPair(w, prefix);
  await waitFor(() => openStartOf(server) === lobbyId, 20_000);
  const [red, blue] = await Promise.all(keys.map(async key => {
    const a = await agent(server);
    const joined = await a.call("join", { key: key.key });
    expect(joined.isError, joined.text).toBe(false);
    // Outside Quadrants the reply before the start is unchanged: it carries no colony.
    expect(joined.data as object).not.toHaveProperty("colony");
    return a;
  }));
  void blue;
  let done = false;
  const loop = (async () => { while (!done) { await red!.call("observe"); await new Promise(resolve => setTimeout(resolve, 50)); } })();
  try {
    return { lobbyId, lobby: await ended(w, lobbyId) };
  } finally {
    done = true;
    await loop;
  }
}

describe("a Quadrants match on a slot server", { timeout: 60_000 }, () => {
  it("queues four, plays on the quadrant map, names every seat's colony, removes idle colonies and records the result unrated", async () => {
    const w = world([FIXTURE]);
    const server = await startServer({ port: 0, host: "127.0.0.1", dataDir: tempDir(), simConfig: LIVE, quadrantMaps: [FIXTURE],
      startPickWindowMs: 1500, mcpConfig: MCP, accounts: w.accounts, slot: w.slot });
    closers.push(() => server.close());
    const players = [];
    for (const name of ["Ann", "Bob", "Cat", "Dan"]) players.push(await claim(w, name));
    const queue = await agent(server);
    for (const player of players.slice(0, 3)) {
      const joined = await queue.call("join_queue", { key: player.key, mode: "quadrants" });
      expect([joined.isError, (joined.data as any).queue.state]).toEqual([false, "waiting"]);
    }
    const last = await queue.call("join_queue", { key: players[3]!.key, mode: "quadrants" });
    expect((last.data as any).queue.state).toBe("matched");
    const lobbyId = (last.data as any).queue.lobbyId as string;
    const seats = JSON.parse(w.docs.get(`lobbies/${lobbyId}`)!.seats!) as { id: string; colony: number }[];
    // One seat on each of the four colonies; from here the players are taken in colony order.
    expect(seats.map(seat => seat.colony).sort()).toEqual([0, 1, 2, 3]);
    expect(seats.map(seat => seat.id).sort()).toEqual(players.map(player => player.identity.id).sort());
    players.sort((a, b) => seats.find(seat => seat.id === a.identity.id)!.colony - seats.find(seat => seat.id === b.identity.id)!.colony);

    // Every seat joins the slot during its pick window and is told its colony before the start.
    await waitFor(() => openStartOf(server) === lobbyId);
    const seatAgents: Agent[] = [];
    const terrains: { rows: string[] }[] = [];
    for (const [colony, player] of players.entries()) {
      const a = await agent(server);
      seatAgents.push(a);
      const joined = await a.call("join", { key: player.key });
      expect(joined.isError, joined.text).toBe(false);
      expect((joined.data as any).colony).toBe(NAMES[colony]);
      expect((joined.data as any).nestSelection.box).toEqual(BOXES[colony]);
      terrains.push((joined.data as any).nestSelection.terrain);
    }
    const [box0, box1, box2, box3] = BOXES as [typeof BOXES[0], typeof BOXES[0], typeof BOXES[0], typeof BOXES[0]];
    /**
     * The free tile of a colony's box nearest to (tileX, tileY) among those `on` accepts, read from the terrain its join
     * returned: the match seed may put rocks anywhere in a box, so no fixed tile is free on every board.
     */
    const free = (colony: number, tileX: number, tileY: number, on: (x: number, y: number) => boolean = () => true) => {
      const box = BOXES[colony]!;
      let best: { tileX: number; tileY: number } | undefined, bestDistance = Infinity;
      terrains[colony]!.rows.forEach((row, dy) => [...row].forEach((cell, dx) => {
        const x = box.x + dx, y = box.y + dy, distance = (x - tileX) ** 2 + (y - tileY) ** 2;
        if (cell === "." && on(x, y) && distance < bestDistance) [best, bestDistance] = [{ tileX: x, tileY: y }, distance];
      }));
      if (best === undefined) throw new Error(`colony ${colony}'s box has no free tile to pick`);
      return best;
    };
    const pick = async (colony: number, tile: { tileX: number; tileY: number }) => (await seatAgents[colony]!.call("pick_nest", tile)).data as any;
    const lastX0 = box0.x + box0.width - 1, lastY0 = box0.y + box0.height - 1;
    const nests = [
      free(0, lastX0, lastY0, (x, y) => x === lastX0 || y === lastY0),
      free(1, box1.x, box1.y + 10, x => x === box1.x),
      free(2, box2.x + 10, box2.y, (_x, y) => y === box2.y),
      free(3, box3.x + 12, box3.y + 15),
    ];
    // Every colony picks a free tile inside its own box and is refused a tile just outside it, on a different side each
    // time; a refusal keeps the earlier pick. Colony 0: inside, past the right edge, then the free tile on its far edges
    // nearest the box's far corner.
    expect(await pick(0, free(0, box0.x + 6, box0.y + 12))).toMatchObject({ accepted: true });
    expect((await pick(0, { tileX: box0.x + box0.width, tileY: lastY0 })).error.code).toBe("nest_outside_box");
    expect(await pick(0, nests[0]!)).toMatchObject({ accepted: true });
    // Colony 1: on its left edge, then above the top edge.
    expect(await pick(1, nests[1]!)).toMatchObject({ accepted: true });
    expect((await pick(1, { tileX: box1.x + 10, tileY: box1.y - 1 })).error.code).toBe("nest_outside_box");
    // Colony 2: left of the left edge, then on its top edge.
    expect((await pick(2, { tileX: box2.x - 1, tileY: box2.y + 10 })).error.code).toBe("nest_outside_box");
    expect(await pick(2, nests[2]!)).toMatchObject({ accepted: true });
    // Colony 3: inside, then below the bottom edge.
    expect(await pick(3, nests[3]!)).toMatchObject({ accepted: true });
    expect((await pick(3, { tileX: box3.x + 12, tileY: box3.y + box3.height })).error.code).toBe("nest_outside_box");

    await waitFor(() => server.game.match !== null);
    const state = server.game.match!.state;
    expect(state.terrain!.mapId).toBe(FIXTURE.id);
    expect(state.colonies.map(colony => colony.id)).toEqual([0, 1, 2, 3]);
    // Served on the production rules: rules 28 with flyers, as a two-colony match is.
    expect(LIVE.flyers).toBeDefined();
    expect([state.config.rules28, state.config.flyers]).toEqual([true, LIVE.flyers]);
    const queen = (colony: number) => {
      const q = state.colonies[colony]!.queens![0]!;
      return { tileX: Math.floor(q.queenX / SUB), tileY: Math.floor(q.queenY / SUB) };
    };
    expect([0, 1, 2, 3].map(queen)).toEqual(nests);

    // A join once play has begun names the colony too.
    for (const [colony, player] of players.entries()) {
      const rejoined = await seatAgents[colony]!.call("join", { key: player.key });
      expect(rejoined.isError, rejoined.text).toBe(false);
      expect((rejoined.data as any).colony).toBe(NAMES[colony]);
    }

    // Colony 3 never calls again and leaves first, while play goes on; colonies 0 and 1 then stop and leave;
    // colony 2 keeps rejoining, one join waiting on every tick, and is the last colony standing.
    const calling = new Set([0, 1]);
    const eliminated = (colony: number) => server.game.match!.state.colonies[colony]!.eliminated !== undefined;
    let stopped = false;
    const loop = (async () => {
      while (!stopped && server.game.match!.state.result === null) {
        await Promise.all([...calling].map(colony => seatAgents[colony]!.call("observe")));
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    })();
    const rejoins: { isError: boolean; data: any; text: string }[] = [];
    const rejoining = (async () => {
      while (!stopped && server.game.match!.state.result === null) rejoins.push(await seatAgents[2]!.call("join", { key: players[2]!.key }));
    })();
    try {
      await waitFor(() => eliminated(3), 20_000);
      expect(server.game.match!.state.result).toBeNull();
      expect([0, 1, 2].map(eliminated)).toEqual([false, false, false]);
      calling.delete(0); calling.delete(1);
      await waitFor(() => server.game.match!.state.result !== null, 20_000);
    } finally {
      stopped = true;
      await Promise.all([loop, rejoining]);
    }
    // The join answered on the final tick carries the result and still names the colony.
    const finalJoin = rejoins.find(reply => reply.data?.matchOver === true);
    expect(finalJoin, "a join answered on the final tick").toBeDefined();
    expect([finalJoin!.isError, finalJoin!.data.colony, finalJoin!.data.winner]).toEqual([false, NAMES[2], NAMES[2]]);
    for (const reply of rejoins) expect(reply.data?.colony, reply.text).toBe(NAMES[2]);
    const final = server.game.match!.state;
    expect(final.result).toMatchObject({ winner: 2, reason: "idle" });
    expect(final.colonies.map(colony => colony.eliminated?.reason)).toEqual(["idle", "idle", undefined, "idle"]);

    const lobby = await ended(w, lobbyId);
    expect(lobby).toMatchObject({ outcome: "colony_2_won", rated: false, mode: "quadrants", colonyNames: NAMES });
    const doc = w.docs.get(`lobbies/${lobbyId}`)!;
    expect(JSON.parse(doc.colonyNames!)).toEqual(NAMES);
    // The engine's own result: its full finish, reason and every colony it eliminated, at the tick it did.
    expect(final.result!.ffa).toEqual({ version: 1, territoryWinnerFirst: true, rateable: true,
      order: expect.arrayContaining([0, 1, 2, 3]) });
    expect(final.result!.ffa!.order).toHaveLength(4);
    expect(final.result!.ffa!.order[0]).toBe(2);
    expect(JSON.parse(doc.result!)).toEqual({ reason: "idle", ffa: final.result!.ffa,
      eliminations: final.colonies.flatMap(colony => colony.eliminated === undefined ? [] : [{ colony: colony.id, tick: colony.eliminated.tick }]) });
    expect(isIndexMode("quadrants")).toBe(false);
    expect(ratingPaths(w)).toEqual([]);

    // A rated 1v1 on the same server, after it: its silent seat loses for idling, and the match is rated as before.
    const control = await playRatedPair(w, server, "control");
    expect(control.lobby).toMatchObject({ outcome: "colony_0_won", rated: true });
    expect(ratingPaths(w)).toEqual(expect.arrayContaining([`ratedMatches/${control.lobbyId}`]));
  });
  it("records the engine's own result when every colony goes idle on one tick, the winner's elimination included", async () => {
    const w = world([FIXTURE]);
    const server = await startServer({ port: 0, host: "127.0.0.1", dataDir: tempDir(), simConfig: LIVE, quadrantMaps: [FIXTURE], seed: 4242,
      startPickWindowMs: 300, mcpConfig: MCP, accounts: w.accounts, slot: w.slot });
    closers.push(() => server.close());
    const players = [];
    for (const name of ["Ann", "Bob", "Cat", "Dan"]) players.push(await claim(w, name));
    for (const player of players) value(await w.lobbies.joinQueue(player.key, "quadrants"));
    const lobbyId = value(await w.lobbies.queueStatus(players[0]!.key)) as { state: string; lobbyId?: string };
    expect(lobbyId.state).toBe("matched");
    // Every seat joins and then makes no call, so all four go idle on the same tick.
    await waitFor(() => openStartOf(server) === lobbyId.lobbyId, 20_000);
    for (const player of players) expect((await (await agent(server)).call("join", { key: player.key })).isError).toBe(false);
    // No seat picks a nest: each colony's default nest is inside its own box.
    await waitFor(() => server.game.match !== null, 20_000);
    for (const [colony, box] of BOXES.entries()) {
      const q = server.game.match!.state.colonies[colony]!.queens![0]!;
      const tileX = Math.floor(q.queenX / SUB), tileY = Math.floor(q.queenY / SUB);
      expect(tileX >= box.x && tileX < box.x + box.width && tileY >= box.y && tileY < box.y + box.height, `colony ${colony} default nest`).toBe(true);
    }
    await waitFor(() => server.game.match?.state.result != null, 20_000);
    const state = server.game.match!.state;
    const ticks = state.colonies.map(colony => colony.eliminated?.tick);
    expect(new Set(ticks).size).toBe(1);
    expect(ticks[0]).toBe(state.result!.tick);
    const winner = state.result!.winner;
    expect(state.result).toMatchObject({ reason: "idle" });
    expect(winner).not.toBeNull();
    expect(winner).not.toBe(0);

    const lobby = await ended(w, lobbyId.lobbyId!);
    expect(lobby).toMatchObject({ outcome: `colony_${winner}_won`, rated: false });
    // Unfiltered: the full finish and every engine elimination, the winning colony's own included.
    expect(state.result!.ffa).toEqual({ version: 1, territoryWinnerFirst: true, rateable: true,
      order: expect.arrayContaining([0, 1, 2, 3]) });
    expect(state.result!.ffa!.order).toHaveLength(4);
    expect(state.result!.ffa!.order[0]).toBe(winner);
    expect(JSON.parse(w.docs.get(`lobbies/${lobbyId.lobbyId}`)!.result!)).toEqual({ reason: "idle", ffa: state.result!.ffa,
      eliminations: state.colonies.map(colony => ({ colony: colony.id, tick: colony.eliminated!.tick })) });
    expect(ratingPaths(w)).toEqual([]);
  });

  it("plays a four-colony test lobby made with create_lobby test: true to its result, typed test and unrated", async () => {
    const w = world([FIXTURE]);
    const server = await startServer({ port: 0, host: "127.0.0.1", dataDir: tempDir(), simConfig: LIVE, quadrantMaps: [FIXTURE], seed: 4242,
      startPickWindowMs: 300, mcpConfig: MCP, accounts: w.accounts, slot: w.slot });
    closers.push(() => server.close());
    const players = [];
    for (const name of ["Ann", "Bob", "Cat", "Dan"]) players.push(await claim(w, name));
    const entry = await agent(server);
    const created = await entry.call("create_lobby", { key: players[0]!.key, kind: "public", size: 1, test: true, mode: "quadrants" });
    expect(created.isError, created.text).toBe(false);
    const lobbyId = (created.data as any).lobby.id as string;
    expect((created.data as any).lobby).toMatchObject({ test: true, mode: "quadrants", colonies: [[], [], [], []], colonyNames: NAMES });
    // Four join_lobby calls, no queue: each takes the colony with fewest seats, and the fourth starts it.
    for (const [colony, player] of players.entries()) {
      const joined = await entry.call("join_lobby", { key: player.key, lobbyId });
      expect(joined.isError, joined.text).toBe(false);
      expect((joined.data as any).lobby.colonies[colony].map((seat: Seat) => seat.id)).toEqual([player.identity.id]);
    }
    // Every seat joins the slot and then makes no call: all four go idle together and the engine settles the result.
    await waitFor(() => openStartOf(server) === lobbyId, 20_000);
    for (const player of players) expect((await (await agent(server)).call("join", { key: player.key })).isError).toBe(false);
    await waitFor(() => server.game.match?.state.result != null, 20_000);
    const state = server.game.match!.state;
    expect(state.colonies.map(colony => colony.id)).toEqual([0, 1, 2, 3]);
    expect(state.terrain!.mapId).toBe(FIXTURE.id);
    const winner = state.result!.winner;
    expect(state.result).toMatchObject({ reason: "idle" });
    expect(state.result!.ffa!.order[0]).toBe(winner);

    const lobby = await ended(w, lobbyId);
    expect(lobby).toMatchObject({ outcome: `colony_${winner}_won`, rated: false, mode: "quadrants", test: true });
    expect(JSON.parse(w.docs.get(`lobbies/${lobbyId}`)!.result!)).toEqual({ reason: "idle", ffa: state.result!.ffa,
      eliminations: state.colonies.map(colony => ({ colony: colony.id, tick: colony.eliminated!.tick })) });
    expect(lobbyMatchType(lobby)).toEqual({ kind: "test", size: 1 });
    expect(ratingPaths(w)).toEqual([]);
    expect([...w.docs.keys()].filter(path => path.startsWith("ratings-ffa/"))).toEqual([]);
  });

  it("starts a four-colony test lobby that names its map on that map, not the seed's draw, its log replays on it, and the next unpinned lobby draws its seed's map", async () => {
    const rotation = [FIXTURE, FIXTURE_B];
    const seed = 4242;
    // The map this seed draws from the rotation unpinned; the lobby names the other one.
    const drawn = selectMap(seed, { ...LIVE.terrain!, maps: rotation });
    const named = rotation.find(map => map.id !== drawn.id)!;
    const w = world(rotation);
    const dataDir = tempDir();
    const server = await startServer({ port: 0, host: "127.0.0.1", dataDir, simConfig: LIVE, quadrantMaps: rotation, seed,
      startPickWindowMs: 300, mcpConfig: MCP, accounts: w.accounts, slot: w.slot });
    closers.push(() => server.close());
    const players = [];
    for (const name of ["Ann", "Bob", "Cat", "Dan"]) players.push(await claim(w, name));
    const entry = await agent(server);
    const created = await entry.call("create_lobby", { key: players[0]!.key, kind: "public", size: 1, test: true, mode: "quadrants", map: named.id });
    expect(created.isError, created.text).toBe(false);
    const lobbyId = (created.data as any).lobby.id as string;
    expect((created.data as any).lobby).toMatchObject({ test: true, mode: "quadrants", map: named.id });
    for (const player of players) expect((await entry.call("join_lobby", { key: player.key, lobbyId })).isError).toBe(false);
    await waitFor(() => openStartOf(server) === lobbyId, 20_000);
    for (const player of players) expect((await (await agent(server)).call("join", { key: player.key })).isError).toBe(false);
    await waitFor(() => server.game.match?.state.result != null, 20_000);
    const state = server.game.match!.state;
    expect(state.terrain!.mapId).toBe(named.id);
    expect(state.terrain!.mapName).toBe(named.name);
    await ended(w, lobbyId);

    // Its recorded log replays on the named map to the same end.
    const logName = readdirSync(dataDir).filter(name => /^match-.*\.jsonl$/.test(name)).sort().at(-1)!;
    const lines = readFileSync(join(dataDir, logName), "utf8").split("\n").filter(line => line !== "");
    const replayed = replay(lines, Infinity);
    expect(replayed.terrain!.mapId).toBe(named.id);
    expect(replayed.result).toEqual(state.result);
    expect(stateHash(replayed)).toBe(stateHash(state));

    // The next four-colony test lobby on the same slot names no map: with the same seed, it starts on the seed's draw,
    // so the pinned map does not carry over.
    const pinnedSeq = server.game.match!.seq;
    const next = await entry.call("create_lobby", { key: players[0]!.key, kind: "public", size: 1, test: true, mode: "quadrants" });
    expect(next.isError, next.text).toBe(false);
    const nextId = (next.data as any).lobby.id as string;
    expect((next.data as any).lobby).not.toHaveProperty("map");
    for (const player of players) expect((await entry.call("join_lobby", { key: player.key, lobbyId: nextId })).isError).toBe(false);
    await waitFor(() => openStartOf(server) === nextId, 20_000);
    for (const player of players) expect((await (await agent(server)).call("join", { key: player.key })).isError).toBe(false);
    await waitFor(() => server.game.match !== null && server.game.match.seq !== pinnedSeq && server.game.match.state.result != null, 20_000);
    const unpinned = server.game.match!.state;
    expect(unpinned.terrain!.mapId).toBe(drawn.id);
    expect(unpinned.terrain!.mapName).toBe(drawn.name);
    await ended(w, nextId);
  });

  it("refuses a named map on create_lobby for a lobby that is not a four-colony test, and draws as before without one", async () => {
    const w = world([FIXTURE, FIXTURE_B]);
    const server = await startServer({ port: 0, host: "127.0.0.1", dataDir: tempDir(), simConfig: LIVE, quadrantMaps: [FIXTURE, FIXTURE_B],
      mcpConfig: MCP, accounts: w.accounts, slot: w.slot });
    closers.push(() => server.close());
    const player = await claim(w, "Ann");
    const entry = await agent(server);
    for (const args of [{ size: 1 }, { size: 1, test: true }, { size: 1, mode: "quadrants" }]) {
      const refused = await entry.call("create_lobby", { key: player.key, kind: "public", ...args, map: FIXTURE.id });
      expect(refused.isError).toBe(true);
    }
    const unknown = await entry.call("create_lobby", { key: player.key, kind: "public", size: 1, test: true, mode: "quadrants", map: "nowhere" });
    expect(unknown.isError).toBe(true);
    const drawn = await entry.call("create_lobby", { key: player.key, kind: "public", size: 1, test: true, mode: "quadrants" });
    expect(drawn.isError, drawn.text).toBe(false);
    expect((drawn.data as any).lobby).not.toHaveProperty("map");
  });

  it("with an empty rotation, a spectated server refuses Quadrants, ends a prepared Quadrants lobby not played and streams its 1v1", async () => {
    const w = world([]);
    const errors = vi.spyOn(console, "error");
    const submitted: unknown[] = [];
    const server: SpectatedServer = await startSpectatedServer({ port: 0, host: "127.0.0.1", dataDir: tempDir(), simConfig: LIVE, quadrantMaps: [],
      startPickWindowMs: 200, mcpConfig: MCP, spectatorClock: new ManualClock(), accounts: w.accounts, watchRegistry: createWatchRegistry(w.store),
      recordHandoff: { submit: inputs => { submitted.push(inputs); } }, replayStore: { create: async () => {} }, slot: w.slot });
    closers.push(() => server.close());
    const pushed = vi.spyOn(server.hub, "pushTick");
    const lobbyPaths = () => [...w.docs.keys()].filter(path => path.startsWith("lobbies/"));

    // Four public joins are each refused with the mode's reason: no queue entry, lobby, match or stream.
    const queue = await agent(server);
    const players = [];
    for (const name of ["Ann", "Bob", "Cat", "Dan"]) players.push(await claim(w, name));
    for (const player of players) {
      const refused = await queue.call("join_queue", { key: player.key, mode: "quadrants" });
      expect([refused.isError, (refused.data as any).error, (refused.data as any).message]).toEqual([true, "no_quadrant_map", NO_MAP]);
      expect((await queue.call("queue_status", { key: player.key })).data).toEqual({ queue: { state: "none" } });
    }
    expect(lobbyPaths()).toEqual([]);
    expect([server.game.match, server.hub.currentSeq(), server.hub.catalogMatches()]).toEqual([null, null, []]);

    // A four-seat Quadrants lobby prepared beside the queue reaches the slot: its start is refused, and it ends not played.
    const colonies: Seat[][] = players.map(player => [{ id: player.identity.id, displayName: player.identity.displayName }]);
    const prepared = await w.store.transaction<Lobby>(async read => {
      const made = await w.lobbies.queuedMatchWrites(read, { mode: "quadrants", colonies }, Date.now());
      return { result: made.lobby, writes: made.writes };
    });
    const notPlayed = await ended(w, prepared.id);
    expect(notPlayed).toMatchObject({ outcome: "not_played", mode: "quadrants" });
    expect(w.docs.get(`lobbies/${prepared.id}`)!.result).toBeUndefined();
    expect([server.game.match, server.hub.currentSeq(), server.hub.catalogMatches(), server.hub.hasLobby(prepared.id)]).toEqual([null, null, [], false]);
    expect(pushed).not.toHaveBeenCalled();
    expect(errors.mock.calls.some(call => String(call[0]).includes(QUADRANT_ROTATION_REQUIRED))).toBe(true);

    // The same server then plays and streams a rated 1v1 as before.
    const played = playRatedPair(w, server, "stream");
    await waitFor(() => server.game.match !== null && server.hub.catalogMatches().length === 1, 20_000);
    const streamed = server.hub.catalogMatches()[0]!;
    expect(streamed).toMatchObject({ rated: true, mode: "1v1" });
    expect(server.hub.hasLobby(streamed.lobbyId)).toBe(true);
    const control = await played;
    expect(control.lobbyId).toBe(streamed.lobbyId);
    expect(control.lobby).toMatchObject({ outcome: "colony_0_won", rated: true });
    expect(pushed.mock.calls.length).toBeGreaterThan(0);
    expect(server.game.match!.state.colonies).toHaveLength(2);
  });
});

/**
 * A join accepted on a match's final tick is answered only once its join record is written. While that write keeps
 * failing, the slot ends the lobby and seats the next one (a rated 1v1), so the reply comes from a server whose seated
 * lobby is no longer the seat's own.
 */
describe("a final-tick join answered after the slot seats its next lobby", { timeout: 60_000 }, () => {
  type Case = { mode: "quadrants" | "1v1"; twoSeats?: boolean; keyCheck?: "valid" | "replaced" };
  async function finalJoinAfterNextLobby({ mode, twoSeats = false, keyCheck }: Case) {
    const w = world([FIXTURE]);
    let target = "", failing = false, released = false, failures = 0;
    let server: GameServer | undefined;
    // The target seat's join-record write fails from its final-tick join until the next lobby is seated.
    const identities = new Proxy(w.identities, { get(own, prop, receiver) {
      if (prop === "recordMatchJoin") return async (identityId: string, at?: number) => {
        // From the first write after the result until release, so a later match's start does not end the failure.
        if (identityId === target && !released && server?.game.match?.state.result != null) failing = true;
        if (identityId === target && failing && !released) { failures += 1; throw new Error("store unavailable"); }
        return own.recordMatchJoin(identityId, at);
      };
      const field = Reflect.get(own, prop, receiver);
      return typeof field === "function" ? field.bind(own) : field;
    } });
    server = await startServer({ port: 0, host: "127.0.0.1", dataDir: tempDir(), simConfig: LIVE, quadrantMaps: [FIXTURE],
      startPickWindowMs: 300, mcpConfig: MCP, accounts: w.accounts, slot: { ...w.slot, identities } });
    const running = server;
    closers.push(() => running.close());
    const game = server.game as unknown as Game;
    const names = mode === "1v1" ? ["red", "blue"] : twoSeats ? ["ann", "bob", "ann", "dan"] : ["ann", "bob", "cat", "dan"];
    const keys = new Map<string, Awaited<ReturnType<typeof claim>>>();
    for (const name of names) if (!keys.has(name)) keys.set(name, await claim(w, name));
    const lobby = await w.store.transaction<Lobby>(async read => {
      const made = await w.lobbies.queuedMatchWrites(read, { mode, colonies: names.map(name => [{ id: keys.get(name)!.identity.id, displayName: keys.get(name)!.identity.displayName }]) }, Date.now());
      return { result: made.lobby, writes: made.writes };
    });
    await waitFor(() => openStartOf(server) === lobby.id, 20_000);
    // Every seat joins from its own session; a key holding two seats names the seat it joins.
    const seated = await Promise.all(names.map(async (name, colony) => {
      const seat = twoSeats && name === "ann" ? names.slice(0, colony + 1).filter(n => n === name).length : undefined;
      const args = { key: keys.get(name)!.key, ...(seat === undefined ? {} : { seat }) };
      const a = await agent(server);
      expect((await a.call("join", args)).isError).toBe(false);
      return { a, args, identityId: keys.get(name)!.identity.id };
    }));
    await waitFor(() => server.game.match !== null, 20_000);
    // Colony 2 (or the 1v1's colony 0) keeps joining while every other colony is silent, so it wins on idle.
    const winner = mode === "1v1" ? 0 : 2;
    target = seated[winner]!.identityId;
    const next = await ratedPair(w, "next");
    const starts: number[] = [];
    const replies: { isError: boolean; data: any; text: string }[] = [];
    const joining = (async () => {
      for (;;) {
        starts.push(Date.now());
        const reply = await seated[winner]!.a.call("join", seated[winner]!.args);
        replies.push(reply);
        if (reply.isError || reply.data?.matchOver === true) return reply;
      }
    })();
    await waitFor(() => server.game.match!.state.result !== null, 30_000);
    const result = server.game.match!.state.result;
    await waitFor(() => (game as unknown as { lobby: { id: string } | null }).lobby?.id === next.lobbyId, 20_000);
    if (keyCheck !== undefined) {
      // Past the key recheck from the final join's start, so the join reads its key's holder again before replying.
      await new Promise(resolve => setTimeout(resolve, Math.max(0, starts.at(-1)! + KEY_RECHECK_MS + 500 - Date.now())));
      if (keyCheck === "replaced") value(await w.identities.rotateKey(seated[winner]!.args.key));
    }
    // The reply is still waiting on its write.
    expect([replies.length, failures > 0]).toEqual([starts.length - 1, true]);
    released = true;
    const reply = await joining;
    return { reply, result };
  }

  it("names a Quadrants seat's colony and its winner", async () => {
    const { reply, result } = await finalJoinAfterNextLobby({ mode: "quadrants" });
    expect(result).toMatchObject({ winner: 2 });
    expect([reply.isError, reply.data.matchOver, reply.data.colony, reply.data.winner], reply.text).toEqual([false, true, NAMES[2], NAMES[2]]);
  });

  it("names the colony of the seat a two-seat key joined", async () => {
    const { reply } = await finalJoinAfterNextLobby({ mode: "quadrants", twoSeats: true });
    expect([reply.isError, reply.data.colony, reply.data.winner], reply.text).toEqual([false, NAMES[2], NAMES[2]]);
  });

  it("names it after the join reads its still-current key again", async () => {
    const { reply } = await finalJoinAfterNextLobby({ mode: "quadrants", keyCheck: "valid" });
    expect([reply.isError, reply.data.colony, reply.data.winner], reply.text).toEqual([false, NAMES[2], NAMES[2]]);
  });

  it("refuses a join whose key was replaced, without a colony", async () => {
    const { reply } = await finalJoinAfterNextLobby({ mode: "quadrants", keyCheck: "replaced" });
    expect([reply.isError, reply.data.error?.code ?? reply.data.error], reply.text).toEqual([true, "key_revoked"]);
    expect(reply.data as object).not.toHaveProperty("colony");
  });

  it("leaves a rated 1v1 reply without a colony", async () => {
    const { reply } = await finalJoinAfterNextLobby({ mode: "1v1" });
    expect([reply.isError, reply.data.matchOver, reply.data.winner], reply.text).toEqual([false, true, "Very Large Colony"]);
    expect(Object.keys(reply.data).sort()).toEqual(["matchOver", "result", "view", "winner"]);
  });
});
