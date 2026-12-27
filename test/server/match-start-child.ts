// One start per process: no warmed map, route fields or JIT from another match.
import { rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { DEFAULT_LIVE_CONFIG } from "../../src/live/config.ts";
import type { Game } from "../../src/mcp/game.ts";
import { rulesConfig } from "../../src/sim/config.ts";
import { newMatchConfig } from "../../src/sim/gridScale.ts";
import { quadrantMatchMaps } from "../../src/sim/mapShapes.ts";
import { selectMap } from "../../src/sim/terrain.ts";
import { startSpectatedServer } from "../../src/spectator.ts";
import { comparison, connect, memorySlot, startComparisonMatch, tempDir, waitFor, type Agent } from "./helpers.ts";

const [, , map, mode] = process.argv;
const held = mode === "held", joined = mode === "joined";
const config = newMatchConfig({ ...rulesConfig("redesign"), ...(held && { startAnts: 256, colonyCap: 512 }) });
const four = quadrantMatchMaps().some(m => m.id === map);
const terrain = four ? { ...config.terrain!, maps: quadrantMatchMaps() } : config.terrain!;
let seed = 1;
while (selectMap(seed, terrain).id !== map) if (++seed > 10_000) throw new Error(`No seed for ${map}`);
const world = memorySlot(), dataDir = tempDir();
let tickMs: number | undefined;
const server = await startSpectatedServer({ port: 0, host: "127.0.0.1", dataDir, seed,
  simConfig: { ...config, ffaTerritoryWinnerFirst: true }, startPickWindowMs: joined ? 1500 : 250,
  ...(held ? comparison(0) : { slot: world.slot, accounts: world.accounts, watchRegistry: world.watchRegistry, replayStore: { async create() {} } }),
  onTickTiming: sample => { if (sample.tick === 1) tickMs = sample.workMs; }, tickReport: { log() {} },
}, DEFAULT_LIVE_CONFIG);
const game = server.game as Game, clients: Agent[] = [];
const beats: number[] = [];
let last = performance.now();
const heartbeat = setInterval(() => {
  const now = performance.now();
  beats.push(now - last);
  last = now;
}, 1);
try {
  if (held) await startComparisonMatch(server, 0);
  else {
    const keys: string[] = [];
    if (four) {
      for (let i = 0; i < 4; i++) {
        const claim = await world.accounts.identities.claimUsername(`Member${i}`);
        if (!claim.ok) throw new Error(claim.reason);
        keys.push(claim.value.key);
        const queued = await world.accounts.lobbies.joinQueue(claim.value.key, "quadrants");
        if (!queued.ok) throw new Error(queued.reason);
      }
    } else keys.push(...(await world.seatLobby()).keys);
    await waitFor(() => game.openStart !== null);
    if (joined) for (const key of keys) {
      const client = await connect(server.port);
      clients.push(client);
      if ((await client.call("join", { key })).isError || (await client.call("observe")).isError) throw new Error("Seat not ready");
    }
  }
  await waitFor(() => tickMs !== undefined);
  await sleep(5); // Include the pending heartbeat after the first feed push.
  const state = game.match!.state;
  console.log(JSON.stringify({ map: state.terrain?.mapId, mode, scale: state.config.gridScale, agents: state.agents.length,
    maxBlockingMs: Math.max(...beats), tickMs }));
} finally {
  clearInterval(heartbeat);
  for (const client of clients) await client.close();
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
}
