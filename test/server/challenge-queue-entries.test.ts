// A house challenge seat never touches a queue entry. The challenged handle waits in its rated house queue and a
// second identity waits in the rated 1v1 queue; through admission, a failed launch, the held seat's join, a match the
// house never joins and a match played to a result, every stored queue entry and waiting list, and both identities'
// queue status, stay exactly as they were. Runs the real slot server on an in-memory store.
import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createIdentities } from "../../src/identity/identities.js";
import { createLobbies } from "../../src/lobby/lobbies.js";
import { DEFAULT_MCP_CONFIG } from "../../src/mcp/config.js";
import { createRatings } from "../../src/rating/ratings.js";
import { PUBLIC_CONFIG as TEMPLATE_PUBLIC_CONFIG } from "../../src/sim/config.js";
import { startSpectatedServer } from "../../src/spectator.js";
import { createWatchRegistry } from "../../src/live/watch-registry.js";
import { ManualClock } from "../live/helpers.js";
import { memoryWatchStore } from "../live/watch-fixtures.js";
import { playable } from "../playable.js";
import { connect, tempDir, waitFor, type Agent } from "./helpers.js";

// Every match plays at grid scale 2: main's template is built through the one constructor.
const PUBLIC_CONFIG = playable(TEMPLATE_PUBLIC_CONFIG);
const HANDLE = "glm-5-4-max";

function value<T>(outcome: { ok: true; value: T } | { ok: false; reason: string }): T {
  if (!outcome.ok) throw new Error(outcome.reason);
  return outcome.value;
}

function world() {
  const memory = memoryWatchStore();
  const identities = createIdentities(memory.store);
  return { ...memory, identities, lobbies: createLobbies(memory.store, identities, { countdownMs: 5, publicSlots: 1 }) };
}
type World = ReturnType<typeof world>;

/**
 * Plays a seated lobby's match on a real slot server with a 1 s idle limit: only the keys in `joining` join the match,
 * and none makes a further call. `whilePlaying` runs once the match has ticked. Resolves once the lobby has ended.
 */
async function playLobby(w: World, lobbyId: string, joining: readonly string[], whilePlaying: () => Promise<void>) {
  const config = { ...PUBLIC_CONFIG, startAnts: 0, commandIdleTicks: 1800 };
  const dir = tempDir(), clock = new ManualClock();
  const server = await startSpectatedServer({ port: 0, host: "127.0.0.1", dataDir: dir, simConfig: config, seed: 433,
    startPickWindowMs: 200, mcpConfig: { ...DEFAULT_MCP_CONFIG, callsPerSecond: 100, houseIdleSeconds: 1 }, spectatorClock: clock,
    accounts: { identities: w.identities, lobbies: w.lobbies, ratings: createRatings(w.store, w.identities) }, watchRegistry: createWatchRegistry(w.store),
    recordHandoff: { submit: () => {} }, replayStore: { create: async () => {} },
    slot: { slot: "public-0", publicUrl: "http://127.0.0.1:1", lobbies: w.lobbies, identities: w.identities, pollMs: 10 } });
  const clients: Agent[] = [];
  try {
    await waitFor(() => server.game.nextStart?.kind === "scheduled");
    for (const key of joining) {
      const client = await connect(server.port);
      clients.push(client);
      expect((await client.call("join", { key })).isError).toBe(false);
    }
    await waitFor(() => server.game.match !== null && server.game.match.state.tick > 0);
    await whilePlaying();
    await waitFor(() => server.game.match?.state.result !== null && server.game.match?.state.result !== undefined);
    let ended = value(await w.lobbies.readLobby(lobbyId));
    for (let n = 0; n < 100 && ended.state !== "ended"; n++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      ended = value(await w.lobbies.readLobby(lobbyId));
    }
    expect(ended.state).toBe("ended");
    return ended;
  } finally {
    for (const client of clients) await client.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("a house challenge seat and the queue", () => {
  it("leaves every queue entry unchanged, the challenged handle's and another identity's waiting rated entries included, through failure, startup and teardown", async () => {
    const w = world();
    const house = value(await w.identities.claimUsername("antwars"));
    const handle = value(await w.identities.createHandle(house.key, HANDLE));
    const rival = value(await w.identities.claimUsername("rated-rival"));
    let builders = 0;
    /** A fresh builder's challenge to the handle, admitted. */
    const admit = async () => {
      const builderKey = value(await w.identities.claimUsername(`builder-${builders++}`)).key;
      return { ...value(await w.lobbies.requestChallenge(builderKey, `antwars/${HANDLE}`)), builderKey };
    };

    // Both identities wait in a rated queue: the handle in house-1v1, the second identity in 1v1.
    expect(value(await w.lobbies.joinQueue(handle.key, "house-1v1")).state).toBe("waiting");
    expect(value(await w.lobbies.joinQueue(rival.key, "1v1")).state).toBe("waiting");

    /** Every stored queue document, by path, and one identity's queue status. */
    const queueDocs = () => Object.fromEntries([...w.docs].filter(([path]) => /^queue(Entries|Waiting)\//.test(path))
      .sort(([a], [b]) => a.localeCompare(b)).map(([path, fields]) => [path, { ...fields }]));
    const identityQueue = async (id: string, key: string) => ({
      entry: { ...w.docs.get(`queueEntries/${id}`) }, status: value(await w.lobbies.queueStatus(key)),
    });
    const handleQueue = () => identityQueue(handle.identity.id, handle.key);
    const rivalQueue = () => identityQueue(rival.identity.id, rival.key);
    const allBase = queueDocs();
    const handleBase = await handleQueue();
    const rivalBase = await rivalQueue();
    // Live and listed, so the comparisons below compare something.
    expect(Object.keys(allBase)).toEqual([`queueEntries/${handle.identity.id}`, `queueEntries/${rival.identity.id}`, "queueWaiting/1v1", "queueWaiting/house-1v1"].sort());
    expect(handleBase.entry).toMatchObject({ mode: "house-1v1", state: "waiting" });
    expect(handleBase.status).toMatchObject({ state: "waiting", mode: "house-1v1" });
    expect(allBase["queueWaiting/house-1v1"]!.entries!.split(" ")).toContain(handle.identity.id);
    expect(rivalBase.entry).toMatchObject({ mode: "1v1", state: "waiting" });
    expect(rivalBase.status).toMatchObject({ state: "waiting", mode: "1v1" });
    expect(allBase["queueWaiting/1v1"]!.entries!.split(" ")).toContain(rival.identity.id);
    const unchanged = async (step: string) => {
      expect(await handleQueue(), `challenged handle's queue after ${step}`).toEqual(handleBase);
      expect(await rivalQueue(), `second identity's queue after ${step}`).toEqual(rivalBase);
      expect(queueDocs(), `every queue document after ${step}`).toEqual(allBase);
    };

    // A failed launch: admitted, reported failed before the held seat joins, then the handle marked available again.
    const failed = await admit();
    await unchanged("admission of the failed challenge");
    expect(value(await w.lobbies.reportChallengeLaunch(house.key, failed.requestId, "failed", "synthetic launch failure"))).toMatchObject({ state: "house_unavailable" });
    await unchanged("the failed launch report");
    value(await w.lobbies.setChallengeAvailability(house.key, `antwars/${HANDLE}`, true));
    await unchanged("marking the handle available");

    // Seat failure: the handle takes the held seat and is reported launched, but never joins the match.
    const absent = await admit();
    await unchanged("admission of the no-show challenge");
    expect(value(await w.lobbies.join(absent.lobbyId, handle.key)).state).toBe("holding");
    await unchanged("the held seat's join");
    value(await w.lobbies.reportChallengeLaunch(house.key, absent.requestId, "launched"));
    await unchanged("the launched report");
    const abandoned = await playLobby(w, absent.lobbyId, [absent.builderKey], () => unchanged("the no-show match's start"));
    expect(abandoned).toMatchObject({ outcome: "abandoned", rated: false });
    expect(w.docs.get(`lobbies/${absent.lobbyId}`)!.heldAbsent).toBe("true");
    await unchanged("the no-show match's end");

    // Startup and teardown: the handle joins its seat and the match, which plays to a result.
    const played = await admit();
    await unchanged("admission of the played challenge");
    expect(value(await w.lobbies.join(played.lobbyId, handle.key)).state).toBe("holding");
    value(await w.lobbies.reportChallengeLaunch(house.key, played.requestId, "launched"));
    await unchanged("the played challenge's seat join and launched report");
    const ended = await playLobby(w, played.lobbyId, [handle.key, played.builderKey], async () => {
      expect(value(await w.lobbies.challengeStatus(house.key, played.requestId)).state).toBe("playing");
      await unchanged("the played match's start");
    });
    expect(ended.outcome).not.toBe("abandoned");
    expect(value(await w.lobbies.challengeStatus(house.key, played.requestId)).state).toBe("finished");
    await unchanged("the played match's end");

    // Positive controls, one identity at a time: only that identity's own leave changes its queue.
    value(await w.lobbies.leaveQueue(rival.key));
    const rivalLeft = await rivalQueue();
    expect(rivalLeft, "second identity's queue after its own leave").not.toEqual(rivalBase);
    expect(await handleQueue(), "challenged handle's queue after the second identity's leave").toEqual(handleBase);
    value(await w.lobbies.leaveQueue(handle.key));
    expect(await handleQueue(), "challenged handle's queue after its own leave").not.toEqual(handleBase);
    expect(await rivalQueue(), "second identity's queue after the handle's leave").toEqual(rivalLeft);
  }, 60_000);
});
