/**
 * The page on a live match stream, in real time: a scripted match runs on the
 * real sim and is pushed tick by tick into src/live/hub.ts, served over real SSE
 * beside the built client (web/dist) by one local HTTP server.
 *
 *   node web/capture/live-check.ts --serve [--size large|default] [--delay S] [--port N]
 *       serve a scripted match and the client until stopped; open the printed URL
 *
 * It also holds the page helpers the live capture scripts share (watch.ts).
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { parseArgs } from "node:util";
import type { Browser, Page } from "playwright-core";
import type { SimConfig } from "../../src/sim/config.ts";
import { createMatch } from "../../src/sim/map.ts";
import { step } from "../../src/sim/step.ts";
import { asTwoColony, type SimInput, type SimState } from "../../src/sim/types.ts";
import { DEFAULT_LIVE_CONFIG, type LiveConfig } from "../../src/live/config.ts";
import { LiveHub } from "../../src/live/hub.ts";
import { LARGE_CONFIG, RECORD_CONFIG, scriptedInputs, type ScriptOptions } from "../../src/live/record.ts";
import type { MatchAccess } from "../../src/live/match-access.ts";
import { matchWatchStatus, publicMatchCatalog, type PublicColonies, type PublicSeat } from "../../src/live/match-catalog.ts";
import type { RecordHandoff } from "../../src/records/handoff.ts";
import { historyBytes, type MatchRecord } from "../../src/replays/history.ts";
import type { HistorySummary } from "../../src/replays/history-source.ts";
import type { ReplayStore } from "../../src/replays/store.ts";
import { tickLine } from "../../src/sim/log.ts";
import { requireBoard } from "./board-page.ts";
import { WEB_DIR, addCaptureReaders, checkRenderer, launchBrowser } from "./browser.ts";
import type { ClientInfo, FrameResult } from "../src/main.ts";

const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };
const TICK_MS = 100;
/** An agent that joins and never calls again, so the roster shows it idle after 90 s. */
export const LAZY_AGENT = "agent-lazy";

export interface LiveMatch {
  seq: number;
  /** The public lobby the match is watched and listed under (/watch/*). */
  lobbyId: string;
  script: ScriptOptions;
  state: SimState;
  /** Set when the sim reports a result: the final tick. */
  finalTick: number | null;
}

/** A scripted match pushed in real time into a hub served with the client. */
export class LiveServer {
  readonly hub: LiveHub;
  private server: Server;
  private timer: NodeJS.Timeout | null = null;
  port = 0;
  match: LiveMatch | null = null;
  /** Fired after every pushed tick. */
  onTick: ((m: LiveMatch) => void) | null = null;
  /** Every lobby this server has played, with its access; matches still held by the hub, for their seats. */
  private readonly lobbies = new Map<string, MatchAccess>();
  // Instant browser fixtures use unclassified local streams, not a queue mode.
  private readonly local = new Map<string, { seq: number; startedAt: number }>();
  private readonly live = new Map<string, LiveMatch>();
  /** What the hub saved of each finished match, by replay id: its recording (gzip) and its built record. */
  private readonly replays = new Map<string, Uint8Array>();
  private readonly records = new Map<string, { record: MatchRecord; body: Uint8Array }>();
  private readonly building = new Set<NodeJS.Timeout>();

  constructor(config: LiveConfig) {
    // Recorded as a slot server records: the hub's replay upload and match-end inputs land here,
    // and each record is built by the record service's own builder once match end plus the delay has passed.
    const replayStore: ReplayStore = { create: async (o) => { if (o.name.endsWith(".bin")) this.replays.set(o.name.slice(0, -4), o.body); } };
    const recordHandoff: RecordHandoff = {
      submit: (inputs) => {
        const timer = setTimeout(() => {
          this.building.delete(timer);
          void historyBytes({ id: inputs.id, binary: inputs.binary, logLines: inputs.logLines, endedAt: inputs.endedAt }).then((body) => {
            this.records.set(inputs.id, { record: JSON.parse(new TextDecoder().decode(body)) as MatchRecord, body });
          }, (error: unknown) => console.error(`match record ${inputs.id} not built: ${error instanceof Error ? error.message : String(error)}`));
        }, Math.max(0, (inputs.publishAfter ?? 0) - Date.now()));
        this.building.add(timer);
      },
    };
    this.hub = new LiveHub({ config, replayStore, recordHandoff, captureMatchLogs: true });
    this.server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;
      if (path.startsWith("/watch/live/")) {
        const local = this.local.get(path.slice("/watch/live/".length));
        if (local) req.url = `/live/${local.seq}${url.search}`;
      }
      if (path.startsWith("/live/") || path.startsWith("/watch/live/")) {
        this.hub.handle(req, res);
        return;
      }
      if (path.startsWith("/watch/") || path === "/matches" || path.startsWith("/matches/") || path.startsWith("/replays/")) {
        this.routes(path, res);
        return;
      }
      const file = join(WEB_DIR, normalize(path === "/" ? "/index.html" : path));
      try {
        const body = readFileSync(file);
        res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(body);
      } catch {
        res.writeHead(404).end();
      }
    });
  }

  /** The game server's /watch/* and /matches answers (src/live/watch-routes.ts, src/replays/history-routes.ts) from what this server played. */
  private routes(path: string, res: ServerResponse): void {
    const json = (status: number, value?: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(value === undefined ? undefined : JSON.stringify(value));
    };
    if (path === "/watch/catalog") {
      if (this.local.size) {
        const matches = [...this.live.values()].filter(m => m.finalTick === null).map(m => ({
          lobbyId: m.lobbyId, startedAt: this.local.get(m.lobbyId)!.startedAt, rated: false,
          delaySeconds: 0, colonies: seats(m.state), matchType: null,
        }));
        return json(200, { matches, lobbies: [] });
      }
      const matches = this.hub.catalogMatches();
      for (const lobbyId of this.live.keys()) if (!matches.some((m) => m.lobbyId === lobbyId)) this.live.delete(lobbyId);
      const players = new Map([...this.live].map(([lobbyId, m]) => [lobbyId, seats(m.state)] as const));
      return json(200, publicMatchCatalog(matches, [], players));
    }
    if (path === "/matches") {
      const recorded = [...this.records.values()].sort((a, b) => (a.record.id < b.record.id ? 1 : -1));
      return json(200, { matches: recorded.map(({ record }) => summary(record)), nextPageToken: null });
    }
    const status = /^\/watch\/status\/([^/]+)$/.exec(path);
    if (status) {
      const lobbyId = decodeURIComponent(status[1]!);
      if (this.local.has(lobbyId)) return json(200, { lobbyId, started: true, playbackFinished: !this.live.has(lobbyId), delaySeconds: 0 });
      const access = this.lobbies.get(lobbyId);
      // A lobby no longer held by the hub has finished its delayed playback.
      return access ? json(200, this.hub.watchStatus(lobbyId) ?? matchWatchStatus(access, "finished")) : json(404);
    }
    const ratings = /^\/watch\/ratings\/([^/]+)$/.exec(path);
    // Scripted matches are unrated: a recorded one has no stored rating changes.
    if (ratings) return this.records.has(decodeURIComponent(ratings[1]!)) ? json(200, { ratings: [] }) : json(404);
    const record = /^\/matches\/([^/]+)$/.exec(path);
    const stored = record && this.records.get(decodeURIComponent(record[1]!));
    if (stored) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(stored.body);
      return;
    }
    const replay = /^\/replays\/([^/]+)$/.exec(path);
    const bytes = replay && this.replays.get(decodeURIComponent(replay[1]!));
    if (bytes) {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-encoding": "gzip", "cache-control": "no-store" }).end(bytes);
      return;
    }
    json(404);
  }

  async listen(port = 0): Promise<string> {
    await new Promise<void>((r) => this.server.listen(port, "127.0.0.1", r));
    this.port = (this.server.address() as AddressInfo).port;
    return `http://127.0.0.1:${this.port}`;
  }

  /** Start a match now, one tick every 100 ms of real time; the lazy agent joins with the scripted ones, or at the tick given. */
  start(seq: number, script: ScriptOptions, lazy: boolean | number = false): LiveMatch {
    let state = createMatch(script.seed, script.config);
    const lobbyId = randomUUID();
    const access: MatchAccess = { lobbyId, visibility: "public", rated: false };
    if (this.hub.config.delaySeconds === 0) {
      this.local.set(lobbyId, { seq, startedAt: Date.now() });
      this.hub.startMatch(seq, state);
    } else {
      this.hub.startMatch(seq, state, access);
    }
    const m: LiveMatch = { seq, lobbyId, script, state, finalTick: null };
    this.lobbies.set(lobbyId, access);
    this.live.set(lobbyId, m);
    this.match = m;
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (state.result !== null) return;
      const inputs: SimInput[] = scriptedInputs(state, script);
      if (state.tick === (lazy === true ? 0 : lazy)) inputs.push({ type: "join", agentId: LAZY_AGENT, modelLabel: "lazy-model" });
      this.hub.appendLog(seq, tickLine(state.tick, inputs));
      const out = step(state, inputs);
      state = out.state;
      m.state = state;
      this.hub.pushTick(seq, out);
      if (state.result !== null) {
        m.finalTick = state.tick;
        if (this.local.has(lobbyId)) this.live.delete(lobbyId);
      }
      this.onTick?.(m);
    }, TICK_MS);
    return m;
  }

  /** Drop every open stream connection, as a network interruption would. */
  interrupt(): void {
    this.server.closeAllConnections();
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const timer of this.building) clearTimeout(timer);
    this.hub.close();
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}
/** A running match's seats by colony as the Matches page's Live now row names them: each agent's model label, unrated. */
function seats(state: SimState): PublicColonies {
  const colonies: [PublicSeat[], PublicSeat[]] = [[], []];
  for (const agent of [...state.agents].sort((a, b) => a.joinSeq - b.joinSeq)) {
    colonies[agent.colony].push({ displayName: agent.modelLabel || agent.id, rating: null, rd: null, ratedMatches: null });
  }
  return colonies;
}

/** The public summary /matches lists for a built record (src/replays/history-source.ts HistorySummary). */
function summary(r: MatchRecord): HistorySummary {
  return {
    id: r.id, startedAt: r.startedAt, endedAt: r.endedAt, simulationEndedAt: r.simulationEndedAt,
    winner: r.result?.winner ?? null, reason: r.result?.reason ?? null, decidedBy: r.result?.decidedBy ?? null,
    seats: r.seats.map(({ seat, colony, modelLabel, thinkingLevel, serviceTier, handle }) => ({ seat, colony: asTwoColony(colony), modelLabel, thinkingLevel, serviceTier, handle })),
    status: r.status, unavailable: r.unavailable,
  };
}

export function scripts(size: string): ScriptOptions {
  const large = size === "large";
  const config: SimConfig = large ? LARGE_CONFIG : RECORD_CONFIG;
  return { seed: 6006, config, agents: large ? 50 : 10, ticks: config.matchTicks, attack: true };
}

async function serve(size: string, delay: number, port: number) {
  const server = new LiveServer({ ...DEFAULT_LIVE_CONFIG, delaySeconds: delay });
  const url = await server.listen(port);
  let seq = 1;
  const run = () => {
    const m = server.start(seq, scripts(size), true);
    server.onTick = (x) => {
      if (x.finalTick === null || x !== m) return;
      server.hub.setNextStart(seq, null);
      seq++;
      setTimeout(run, delay * 1000 + 30_000);
    };
  };
  run();
  // Zero selects a local stream; a public unrated fixture has the ordinary 60-second floor.
  console.log(`serving a scripted ${size} match at ${url}/index.html (delay ${delay === 0 ? 0 : Math.max(delay, 60)} s); Ctrl-C to stop`);
}

// ------------------------------------------------------------------ page helpers

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function openPage(base: string, width: number, height: number, query: string): Promise<{ page: Page; info: ClientInfo; browser: Browser; close(): Promise<void> }> {
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  await addCaptureReaders(context);
  // The page times its update and render against this (web/src/timing.ts).
  await context.addInitScript(() => { window.__antwarRealNow = performance.now.bind(performance); });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.error(`[page] ${e.message}`));
  await page.goto(`${base}/index.html?${new URLSearchParams(query)}`);
  await page.waitForFunction(() => window.__antwar !== undefined);
  // The client reloads itself once when a delayed live match goes live (web/src/source.ts).
  // The server can serve an older client, which may be on its 2D board.
  const info = await acrossOneReload(page, () => requireBoard(page)).catch(async (e: unknown) => {
    await browser.close();
    throw e;
  });
  const mismatch = checkRenderer(info.rendererString);
  if (mismatch) {
    await browser.close();
    throw mismatch;
  }
  return { page, info, browser, close: () => browser.close() };
}

/** Run read; if the client's own one reload destroys its context, wait for the reloaded page and run it once more. */
async function acrossOneReload<T>(page: Page, read: () => Promise<T>): Promise<T> {
  return read().catch(async (e: unknown) => {
    if (!String(e).includes("Execution context was destroyed")) throw e;
    await page.waitForLoadState("load");
    await page.waitForFunction(() => window.__antwar !== undefined);
    await page.evaluate(() => window.__antwar.ready);
    return read();
  });
}

async function waitFor<T>(page: Page, what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs: number): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
    void page;
  }
}

/** Step the page to now and draw; render false updates without drawing. */
const frameOf = (page: Page, render = true) => page.evaluate((draw) => window.__antwar.frame(draw), render) as Promise<FrameResult>;

/** One look at the page's result panel: the playback tick, whether the result shows, its text, and whether "wins" is anywhere on the page. */
export interface ResultPoll {
  tick: number;
  final: number | null;
  shown: boolean;
  text: string;
  wins: boolean;
}

/**
 * Poll the page every 250 ms until its result panel shows, recording each poll with
 * the final tick the caller knows at that moment (from the match, never the page).
 * The caller judges the polls. A poll updates the page without drawing the board, so anything that draws the
 * board and captures it goes in afterPoll: it runs after each poll without a result, and the next poll waits for it.
 */
export async function pollResult(page: Page, finalTick: () => number | null, timeoutMs: number, afterPoll?: () => Promise<void>): Promise<ResultPoll[]> {
  const polls: ResultPoll[] = [];
  await waitFor(page, "the result", async () => {
    const r = await page.evaluate(() => {
      const f = window.__antwar.frame(false);
      const res = document.querySelector(".d1-result") as HTMLElement;
      return { tick: f.playbackTick, shown: !res.hidden, text: res.innerText, wins: /\bwins\b/.test(document.body.innerText) };
    });
    polls.push({ ...r, final: finalTick() });
    if (r.shown) return r;
    await afterPoll?.();
    return null;
  }, timeoutMs);
  return polls;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      serve: { type: "boolean", default: false },
      size: { type: "string", default: "large" },
      delay: { type: "string", default: "0" },
      port: { type: "string", default: "4719" },
    },
  });
  if (!values.serve) throw new Error("live-check needs --serve");
  await serve(values.size!, Number(values.delay), Number(values.port));
}

export { openPage, waitFor, frameOf };
