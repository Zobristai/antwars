import { rm } from "node:fs/promises";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import type { HistorySource } from "../../src/replays/history-source.ts";
import { startSpectatedServer, type SpectatedServer, type SpectatedServerOptions } from "../../src/spectator.ts";
import { comparison, memorySlot, shortConfig, startComparisonMatch, tempDir, TEST_MCP_CONFIG, waitFor } from "../server/helpers.ts";
import { playable } from "../playable.ts";

const cleanup: (() => Promise<void>)[] = [];
const servers = new Map<string, SpectatedServer>();
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function start(scan: NonNullable<HistorySource["scan"]>, mode: "entry" | "slot" | "comparison", usersPolicy?: SpectatedServerOptions["usersPolicy"]) {
  const dataDir = tempDir();
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const { accounts, watchRegistry, slot } = memorySlot();
  const server = await startSpectatedServer({ port: 0, host: "127.0.0.1", dataDir, accounts, watchRegistry, usersPolicy,
    slot: mode === "slot" ? slot : undefined, ...(mode === "comparison" && comparison(2)),
    currentRosterSeats: async () => new Map(),
    historySource: { scan, list: async () => ({ matches: [], nextPageToken: null }), open: async () => null },
  });
  cleanup.push(() => server.close());
  const origin = `http://127.0.0.1:${server.port}`;
  servers.set(origin, server);
  return origin;
}

it("starts one scan before any request, serves other routes, and shares the scan with a visitor", async () => {
  const release = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const scan = vi.fn(async function* () { await release.promise; yield []; });
  // The request reads its policy when it joins; the scanner is still blocked then.
  const policy = () => { if (scan.mock.calls.length) entered.resolve(); return { digest: "public" }; };
  const origin = await start(scan, "entry", policy);
  try {
    await nextTurn();
    expect(scan).toHaveBeenCalledTimes(1);
    expect((await fetch(origin + "/matches")).status).toBe(200);
    const first = fetch(origin + "/matches/users");
    await entered.promise; release.resolve();
    for (const response of [await first, await fetch(origin + "/matches/users")]) {
      expect(response.status).toBe(200); expect(await response.json()).toEqual({ users: [] });
    }
    expect(scan).toHaveBeenCalledTimes(1);
  } finally { release.resolve(); }
});

it.each(["slot", "comparison"] as const)("keeps the %s listing lazy", async mode => {
  const scan = vi.fn(async function* () { yield []; });
  const origin = await start(scan, mode);
  await nextTurn();
  expect(scan).not.toHaveBeenCalled();
  expect((await fetch(origin + "/matches/users")).status).toBe(200);
  expect(scan).toHaveBeenCalledTimes(1);
});

it("keeps serving if the startup policy cannot be read", async () => {
  const scan = vi.fn(async function* () { yield []; });
  const policy = vi.fn(() => ({ digest: "public" })).mockImplementationOnce(() => { throw Error("policy unavailable"); });
  const origin = await start(scan, "entry", policy);
  await nextTurn();
  expect(policy).toHaveBeenCalledTimes(1);
  expect(scan).not.toHaveBeenCalled();
  expect((await fetch(origin + "/matches/users")).status).toBe(200);
  expect(scan).toHaveBeenCalledTimes(1);
});

it.each(["close", "shutdown"] as const)("stops the startup build on %s, and reads no more of the listing after", async stop => {
  const entered = Promise.withResolvers<AbortSignal>();
  let reads = 0;
  // A history that never ends: each storage window is read until the build's signal stops it.
  const scan = vi.fn(async function* (signal: AbortSignal) {
    for (;;) {
      signal.throwIfAborted();
      reads++; entered.resolve(signal);
      await sleep(5, undefined, { signal });
      yield [];
    }
  });
  const origin = await start(scan, "entry");
  const signal = await entered.promise;
  const server = servers.get(origin)!;
  await (stop === "close" ? server.close() : server.shutdown(1000));
  expect(signal.aborted).toBe(true);
  const closedAt = reads;
  await sleep(50);
  expect(reads).toBe(closedAt);
  expect(scan).toHaveBeenCalledTimes(1);
});

it("stops a running match's ticks at close without waiting for the Users listing's reads to end", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  // A storage read that ends only when released, whatever its signal: the listing's cleanup stays open until then.
  const scan = vi.fn(async function* () { entered.resolve(); await release.promise; yield []; });
  const dataDir = tempDir();
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const { accounts, watchRegistry } = memorySlot();
  const server = await startSpectatedServer({ port: 0, host: "127.0.0.1", dataDir, accounts, watchRegistry, ...comparison(0),
    simConfig: playable(shortConfig(100_000)), mcpConfig: TEST_MCP_CONFIG, currentRosterSeats: async () => new Map(),
    historySource: { scan, list: async () => ({ matches: [], nextPageToken: null }), open: async () => null },
  });
  let closing: Promise<void> | undefined;
  cleanup.push(async () => { release.resolve(); await (closing ?? server.close()); });
  const reader = fetch(`http://127.0.0.1:${server.port}/matches/users`).catch(() => undefined);
  await entered.promise;
  await startComparisonMatch(server, 0);
  await waitFor(() => server.game.match!.state.tick > 0);
  let closed = false;
  closing = server.close().then(() => { closed = true; });
  const stoppedAt = server.game.match!.state.tick;
  await sleep(350); // more than three tick periods
  expect(closed).toBe(false);
  expect(server.game.match!.state.tick).toBe(stoppedAt);
  release.resolve();
  await closing;
  await reader;
  expect(scan).toHaveBeenCalledTimes(1);
});
