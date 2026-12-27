import { readFileSync } from "node:fs";
import { Worker as NodeWorker } from "node:worker_threads";
import { deflateRawSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { decodeMessage, encodeMessage } from "../../src/live/format.ts";
import { packMessages, unpackMessages } from "../../src/live/snapshot.ts";
import { Frame, Playback } from "../../web/src/buffer.ts";
import { ReplayFrames } from "../../web/src/replay-frame.ts";
import { RESUME_RETRY_MS } from "../../web/src/recording.ts";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine.js";
import type { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import { Scene } from "@babylonjs/core/scene.js";
import { Ants3D } from "../../web/src/board3d/ants3d.ts";
import { COLONY_RGB, Ground } from "../../web/src/board3d/ground.ts";
import { Waiting } from "../../web/src/waiting.ts";
import { INBOX_CAP } from "../../web/src/inbox.ts";
import type { IntakeReply, IntakeRequest, IntakeWorker } from "../../web/src/intake.ts";
import { FALLBACK_HANDOVER_KEY, FALLBACK_HANDOVER_MS, HANDOVER_KEY, REPLAY_POSITION_KEY, finishedLobbyReplay, knownMatch, openSource, type SpectatorSource } from "../../web/src/source.ts";
import type { EventSourceLike } from "../../web/src/stream.ts";
import { scale2Packets } from "../../web/capture/scale2-recording.ts";
import { mountResultModal } from "../../web/src/ui/deck/result-modal.ts";
import { dom, type ElementPort } from "./pages/dom.ts";

const packets = unpackMessages(packMessages(scale2Packets(20)));
const messages = packets.map(decodeMessage);
const active = new Set<BrowserWorker>();

/** Run the production browser worker entry in a second realm; adapt only the external Worker port. */
class BrowserWorker implements IntakeWorker {
  onmessage: IntakeWorker["onmessage"] = null;
  onerror: IntakeWorker["onerror"] = null;
  private readonly worker: NodeWorker;
  constructor(entry: URL) {
    const resolver = new URL("../../src/ts-resolve.mjs", import.meta.url).href;
    const bootstrap = `import { parentPort } from 'node:worker_threads';
      await import(${JSON.stringify(resolver)});
      globalThis.postMessage = (reply, transfers) => parentPort.postMessage(reply, transfers);
      await import(${JSON.stringify(entry.href)});
      parentPort.on('message', data => globalThis.onmessage({data}));`;
    this.worker = new NodeWorker(new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`), { execArgv: [] });
    this.worker.on("message", (data: IntakeReply) => this.onmessage?.({ data } as MessageEvent<IntakeReply>));
    this.worker.on("error", (error) => this.onerror?.({ message: error.message } as ErrorEvent));
    active.add(this);
  }
  postMessage(message: IntakeRequest) { this.worker.postMessage(message); }
  terminate() { active.delete(this); void this.worker.terminate(); }
}
class Source implements EventSourceLike {
  onopen: EventSourceLike["onopen"] = null;
  onmessage: EventSourceLike["onmessage"] = null;
  onerror: EventSourceLike["onerror"] = null;
  readyState = 1;
  emit(packet: Uint8Array) { this.onmessage?.({ data: deflateRawSync(packet).toString("base64") } as MessageEvent<string>); }
  close() { this.readyState = 2; }
}
function documentPort() {
  const listeners = new Map<string, () => void>();
  const doc = { title: "", getElementById: () => null, defaultView: {
    addEventListener: (name: string, fn: () => void) => listeners.set(name, fn),
  } } as unknown as Document;
  return { doc, listeners };
}
afterEach(() => {
  for (const worker of active) worker.terminate();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("routes the real shared live source through the worker, buffers playback, and closes both ports on pagehide", async () => {
  vi.stubGlobal("Worker", BrowserWorker);
  const { doc, listeners } = documentPort();
  const es = new Source(), reject = vi.fn();
  let now = 0;
  const opening = openSource(new URLSearchParams({ lobby: "12" }), { now: () => now }, doc, reject, {
    source: (path) => { expect(path).toBe("/watch/live/12?kills=1&queenKills=1&queenBites=1"); queueMicrotask(() => es.emit(packets[0]!)); return es; },
  });
  const source = (await opening)!;
  const playback = new Playback({ live: !source.recorded }), frame = new Frame();
  expect(source.recorded).toBe(false);
  expect(source.recording).toBeNull();
  expect(active.size).toBe(1);
  es.onopen?.(new Event("open"));
  expect(source.linkState()).toBe("open");
  const ticks: number[] = [];
  try {
    for (let i = 0; i < packets.length; i++) {
      now = i * 100;
      if (i > 0) es.emit(packets[i]!);
      await vi.waitFor(() => expect(source.feed!.inbox.size).toBe(1));
      const arrivals = source.take(now);
      expect(arrivals).toHaveLength(1);
      const arrival = arrivals[0]!;
      expect(arrival.kind).toBe("prepared");
      if (arrival.kind !== "prepared") throw new Error("Live source bypassed worker preparation");
      expect(arrival.prepared.m).toBe(arrival.m);
      expect(arrival.workerMs).toBeGreaterThanOrEqual(0);
      expect(arrival.deliveryMs).toBeGreaterThanOrEqual(0);
      expect(arrival.at).toBe(now);
      ticks.push(arrival.m.tick);
      playback.pushPrepared(arrival.prepared, arrival.at);
      expect(playback.sample(source.now(now), frame)).toBe(i >= 15);
    }
    expect(ticks).toEqual(messages.map((m) => m.tick));
    expect(playback.newestTick).toBe(messages.at(-1)!.tick);
    expect(reject).not.toHaveBeenCalled();
    listeners.get("pagehide")!();
    expect(es.readyState).toBe(2);
    expect(active.size).toBe(0);
  } finally { source.close(); }
}, 10_000);

it.each(["construction", "error event", "silent"])("%s startup failure falls back once and delivers live ticks to the board's actual ant drawing layer", async (failure) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let created = 0, terminated = 0;
  const lateError: { callback: IntakeWorker["onerror"] } = { callback: null };
  vi.stubGlobal("Worker", class implements IntakeWorker {
    onmessage: IntakeWorker["onmessage"] = null;
    onerror: IntakeWorker["onerror"] = null;
    constructor() { created++; if (failure === "construction") throw new Error("module worker refused"); }
    postMessage(request: IntakeRequest) {
      if (request.kind === "decode" && failure === "error event") {
        lateError.callback = this.onerror;
        queueMicrotask(() => this.onerror?.({ message: "module load refused" } as ErrorEvent));
      }
    }
    terminate() { terminated++; }
  });
  const { doc, listeners } = documentPort(), sources: Source[] = [], reject = vi.fn();
  let now = 0;
  if (failure === "silent") vi.useFakeTimers();
  const opening = openSource(new URLSearchParams({ lobby: "test" }), { now: () => now }, doc, reject, {
    source: () => { const es = new Source(); sources.push(es); queueMicrotask(() => es.emit(packets[0]!)); return es; },
  });
  if (failure === "silent") {
    await vi.advanceTimersByTimeAsync(2999);
    expect(created).toBe(1);
    expect(sources).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
  }
  const source = (await opening)!;
  const playback = new Playback({ live: !source.recorded }), frame = new Frame();
  const panel = { hidden: false }, waiting = new Waiting(panel);
  // NullEngine stands in for the graphics card only: the real Ants3D.update builds the board's actual instance
  // buffers from the decoded and sampled live ticks. Each is read as the last draw uploaded it.
  const { mapW, mapH } = messages[0]!.full!.setup;
  const engine = new NullEngine(), uploads = new Map<unknown, Float32Array>();
  vi.spyOn(engine, "updateDynamicVertexBuffer").mockImplementation((buffer, data) => { uploads.set(buffer, Float32Array.from(data as Float32Array)); });
  const scene = new Scene(engine), ants = new Ants3D(scene, new Ground(scene, mapW, mapH), 0.5, COLONY_RGB);
  /** Every drawn ant's place in tiles and its length along its own three axes, in the frame's order. */
  const drawnAnts = () => {
    const next = new Map<string, number>();
    const drawn = Array.from({ length: frame.count }, (_, j) => {
      const herd = `${frame.caste[j] === 1 ? "soldiers" : "ants"}${frame.colony[j]}`, k = next.get(herd) ?? 0;
      next.set(herd, k + 1);
      const data = uploads.get((scene.getMeshByName(herd) as Mesh)._thinInstanceDataStorage.matrixBuffer!.getBuffer());
      expect(data, `${herd} uploaded`).toBeDefined();
      const m = data!.subarray(k * 16, k * 16 + 16);
      return { x: m[12]!, y: mapH - m[14]!, size: [0, 4, 8].map((o) => Math.hypot(m[o]!, m[o + 1]!, m[o + 2]!)) };
    });
    // Each herd shows exactly its own ants, and a herd with none in the frame shows nothing: its mesh is off, because an
    // enabled mesh with no instances draws its base ant. The flags alone don't make ants visible, so check opacity too.
    const herds = ants.meshes.filter((mesh) => /^(ants|soldiers|flyers-\w+)\d$/.test(mesh.name));
    expect(herds.map((mesh) => mesh.name)).toEqual(expect.arrayContaining([...next.keys()]));
    for (const mesh of herds) {
      const count = next.get(mesh.name) ?? 0;
      expect(mesh.thinInstanceCount, mesh.name).toBe(count);
      expect(mesh.isEnabled(), `${mesh.name} enabled`).toBe(count > 0);
      if (count === 0) continue;
      expect(mesh.isVisible, `${mesh.name} shown`).toBe(true);
      expect(mesh.visibility, `${mesh.name} opacity`).toBeGreaterThan(0);
      expect(mesh.material!.alpha, `${mesh.name} material opacity`).toBeGreaterThan(0);
    }
    return drawn;
  };
  /** The meshes that would draw anything: those with instances, and any left enabled without them. */
  const drawing = () => ants.meshes.filter((mesh) => mesh.thinInstanceCount > 0 || mesh.isEnabled()).map((mesh) => mesh.name);
  try {
    expect(ants.meshes.length).toBeGreaterThan(0);
    expect(drawing(), "before the first frame").toEqual([]);
    expect(created).toBe(1);
    expect(terminated).toBe(failure === "construction" ? 0 : 1);
    expect(sources).toHaveLength(2);
    expect(sources[0]!.readyState).toBe(2);
    expect(source.recorded).toBe(false);
    const ticks: number[] = [];
    let firstDrawX: number[] = [];
    const haveBitten = new Set<number>();
    for (let i = 0; i < packets.length; i++) {
      now = i * 100;
      if (i > 0) sources[1]!.emit(packets[i]!);
      await vi.waitFor(() => expect(source.feed!.inbox.size).toBe(1));
      for (const arrival of source.take(now)) {
        expect(arrival.kind).toBe("inline");
        ticks.push(arrival.m.tick);
        if (arrival.kind === "prepared") playback.pushPrepared(arrival.prepared, arrival.at);
        else playback.push(arrival.m, arrival.at);
      }
      const drew = playback.sample(source.now(now), frame);
      waiting.frame(drew);
      uploads.clear();
      ants.update(frame);
      expect(drew).toBe(i >= 15);
      expect(panel.hidden).toBe(i >= 15);
      if (i < 15) {
        expect(frame.board).toBeNull();
        expect(drawing(), "before playback starts").toEqual([]);
      } else {
        expect(frame.board).not.toBeNull();
        expect(frame.count).toBeGreaterThan(0);
        const drawn = drawnAnts();
        for (const p of drawn) for (const size of p.size) expect(size).toBeGreaterThan(0);
        // An ant that has not bitten stands at its sampled position, or while it turns at the point playback gives for the
        // turn (frame.drawX); check every one as uploaded, and that some do stand at the sampled position itself.
        for (const e of frame.engagements) haveBitten.add(e.a);
        const ordinary = drawn.map((_, j) => j).filter((j) => !haveBitten.has(frame.id[j]!));
        expect(ordinary.length).toBeGreaterThan(0);
        for (const j of ordinary) {
          expect(drawn[j]!.x).toBeCloseTo(frame.drawX?.[j] ?? frame.x[j]!, 5);
          expect(drawn[j]!.y).toBeCloseTo(frame.drawY?.[j] ?? frame.y[j]!, 5);
        }
        expect(ordinary.some((j) => Math.hypot(drawn[j]!.x - frame.x[j]!, drawn[j]!.y - frame.y[j]!) < 1e-5)).toBe(true);
        if (i === 15) firstDrawX = drawn.map((p) => p.x);
        if (i === 19) expect(drawn.some((p, j) => Math.abs(p.x - firstDrawX[j]!) > 0.001)).toBe(true);
      }
    }
    expect(ticks).toEqual(messages.map((m) => m.tick));
    expect(playback.newestTick).toBe(messages.at(-1)!.tick);
    lateError.callback?.({ message: "late old worker error" } as ErrorEvent);
    sources[0]!.emit(packets[0]!); // Abandoned connection cannot reintroduce its full snapshot.
    expect(source.take(now)).toEqual([]);
    // The inline decoder still uses the production bounded admission and full-snapshot resync.
    for (let i = 0; i <= INBOX_CAP; i++) sources[1]!.emit(packets[1]!);
    expect(sources[1]!.readyState).toBe(2);
    expect(source.take(now)).toEqual([]); // The admitted prefix is still decoding.
    expect(sources).toHaveLength(2);
    await vi.waitFor(() => expect(source.feed!.inbox.size).toBe(INBOX_CAP));
    // Only now may a frame drain the accepted work and reopen for a fresh full.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(source.take(now).map(a => a.kind)).toEqual(Array(INBOX_CAP).fill("inline"));
    expect(sources).toHaveLength(3);
    await vi.waitFor(() => expect(source.feed!.inbox.size).toBe(1));
    expect(source.take(now).map((a) => a.kind)).toEqual(["inline"]);
    expect(created).toBe(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(reject).not.toHaveBeenCalled();
    listeners.get("pagehide")!();
    expect(sources[2]!.readyState).toBe(2);
    lateError.callback?.({ message: "late error after close" } as ErrorEvent);
    expect(sources).toHaveLength(3);
  } finally { source.close(); scene.dispose(); engine.dispose(); }
}, 10_000);

it("malformed fallback data is rejected without reopening or retrying the unavailable worker", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let created = 0;
  vi.stubGlobal("Worker", class { constructor() { created++; throw new Error("worker refused"); } });
  const sources: Source[] = [];
  const source = (await openSource(new URLSearchParams({ lobby: "test" }), { now: () => 0 }, documentPort().doc, vi.fn(), {
    source: () => { const es = new Source(); sources.push(es); queueMicrotask(() => es.emit(packets[0]!)); return es; },
  }))!;
  try {
    source.take(0);
    sources[1]!.onmessage!({ data: "invalid-base64!" } as MessageEvent<string>);
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2));
    expect(source.take(0)).toEqual([]);
    sources[1]!.emit(packets[1]!);
    await vi.waitFor(() => expect(source.feed!.inbox.size).toBe(1));
    expect(source.take(0).map((a) => [a.kind, a.m.tick])).toEqual([["inline", messages[1]!.tick]]);
    expect(created).toBe(1);
    expect(sources).toHaveLength(2);
  } finally { source.close(); }
});

it("retains legacy recording tick timestamps and direct clock without constructing a worker", async () => {
  vi.stubGlobal("Worker", class { constructor() { throw new Error("Recording used live worker"); } });
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (path: string) => { paths.push(path); return new Response(new Uint8Array(packMessages(packets))); });
  const reject = vi.fn();
  const onMatch = vi.fn();
  const source = (await openSource(new URLSearchParams({ recording: "bench" }), { now: () => 999 }, documentPort().doc, reject, { onMatch }))!;
  try {
    expect(source.recorded).toBe(true);
    expect(onMatch).not.toHaveBeenCalled();
    expect(source.feed).toBeNull();
    expect(source.take(750).map(({ kind, m, at }) => [kind, m.tick, at])).toEqual(messages.slice(0, 8).map((m, i) => ["recorded", m.tick, i * 100]));
    expect(source.now(750)).toBe(750);
    expect(source.take(750)).toEqual([]);
    expect(source.lastTick).toBe(messages.at(-1)!.tick);
    expect(paths).toEqual(["recordings/bench.bin"]);
    expect(reject).not.toHaveBeenCalled();
  } finally { source.close(); }
});

it("keeps incremental replay precedence, bounded catch-up and the recording clock, without a live worker", async () => {
  vi.stubGlobal("Worker", class { constructor() { throw new Error("Replay used live worker"); } });
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (path: string) => {
    paths.push(path);
    if (path.startsWith("/matches/")) return Response.json({ format: "antwar.match", version: 1, id: "2026-10-21T00-00-00-000Z-1", result: { tick: messages.at(-1)!.tick - 1 } });
    return new Response(new Uint8Array(packMessages(packets)));
  });
  const reject = vi.fn();
  const source = (await openSource(new URLSearchParams({ replay: "2026-10-21T00-00-00-000Z-1", recording: "ignored" }), { now: () => 999 }, documentPort().doc, reject))!;
  try {
    await vi.waitFor(() => expect(source.recording!.stats.messages).toBe(20));
    expect(source.recorded).toBe(true);
    expect(source.feed).toBeNull();
    expect(source.take(0).map((a) => a.kind)).toEqual(["recorded"]);
    const arrivals = source.take(10_000);
    expect(arrivals.map(({ m }) => m.tick)).toEqual(messages.slice(1, 3).map((m) => m.tick));
    expect(source.now(10_000)).toBe(250);
    expect(source.now(10_000)).toBe(source.recording!.time);
    // A full read-ahead queue has not observed EOF yet; draining admits the final read.
    await vi.waitFor(() => expect(source.recording!.complete).toBe(true));
    expect(source.lastTick).toBe(messages.at(-1)!.tick);
    // The rating-record read starts with the recording; its failure leaves the recording's figures. The stored end is
    // asked once playback has its read-ahead, then the scrubber marks' read follows (recording.ts).
    expect(paths).toEqual(["/watch/ratings/2026-10-21T00-00-00-000Z-1", "/replays/2026-10-21T00-00-00-000Z-1", "/matches/2026-10-21T00-00-00-000Z-1", "/replays/2026-10-21T00-00-00-000Z-1"]);
    expect(reject).not.toHaveBeenCalled();
  } finally { source.close(); }
});

it("the board and the page without one adopt prepared live arrivals and choose buffering from the resolved source", () => {
  const page = readFileSync(new URL("../../web/src/main.ts", import.meta.url), "utf8");
  const from = page.indexOf("async function startWithoutBoard(");
  expect(from).toBeGreaterThan(-1);
  const boardless = page.slice(from, page.indexOf("\n}\n", from));
  const relief = readFileSync(new URL("../../web/src/board3d/main3d.ts", import.meta.url), "utf8");
  for (const source of [boardless, relief]) {
    expect(source.match(/live: !input.recorded/g)).toHaveLength(1);
    expect(source.match(/const intake = frames\.take\(input, realMs, playback\);\s*playback = intake\.playback;/g)).toHaveLength(1);
    expect(source.match(/input.now\(realMs\)/g)).toHaveLength(1);
  }
  const intake = readFileSync(new URL("../../web/src/replay-frame.ts", import.meta.url), "utf8");
  expect(intake.match(/input\.take\(realMs\)/g)).toHaveLength(1);
  expect(intake.match(/playback\.pushPrepared\(arrival\.prepared, arrival\.at\)/g)).toHaveLength(1);
  expect(intake.match(/else playback\.push\(arrival\.m, arrival\.at, /g)).toHaveLength(1);
});

it.each([false, true])("explicit replay source preserves route authorization and supports seek/speed (private=%s)", async privateReplay => {
  const id = "2026-10-18T12-34-56-789Z-1";
  const path = privateReplay ? `/watch/replays/lobby-test/${id}` : `/replays/${id}`;
  const calls: { path: string; options: RequestInit | undefined }[] = [];
  vi.stubGlobal("fetch", async (input: string, options?: RequestInit) => {
    calls.push({ path: input, options });
    if (input === `/matches/${id}`) return Response.json({ format: "antwar.match", version: 1, id, result: { tick: messages.at(-1)!.tick - 1 } });
    expect(input).toBe(path);
    return new Response(new Uint8Array(packMessages(packets)));
  });
  const { doc } = documentPort();
  Object.assign(doc.defaultView!, { location: { hash: "#invite=private-token" } });
  const source = (await openSource(new URLSearchParams({ replay: id, ...(privateReplay ? { lobby: "lobby-test" } : {}) }), { now: () => 0 }, doc, vi.fn()))!;
  try {
    const r = source.recording!;
    await vi.waitFor(() => expect(r.duration).toBe(1900));
    expect(source.recorded).toBe(true);
    expect(source.feed).toBeNull();
    r.setRate(2);
    source.take(0); source.take(100);
    expect(source.now(100)).toBe(200);
    r.seek(1000);
    const p = new Playback(), f = new Frame();
    for (let i = 0; i < 50; i++) {
      await new Promise(resolve => setImmediate(resolve));
      for (const a of source.take(i * 16)) {
        expect(a.kind).toBe("recorded");
        p.push(a.m, a.at);
      }
      p.sample(source.now(i * 16), f);
      if (!r.seeking) break;
    }
    expect(r.seeking).toBe(false);
    expect(f.tick).toBe(messages[10]!.tick);
    for (const call of calls.filter(c => c.path === path)) {
      if (privateReplay) {
        expect(new Headers(call.options?.headers).get("x-antwar-invite")).toBe("private-token");
        expect(call.options).toMatchObject({ redirect: "error", credentials: "same-origin", referrerPolicy: "no-referrer" });
      }
    }
    expect(calls.filter(c => c.path === `/matches/${id}`)).toHaveLength(privateReplay ? 0 : 1);
    // An invite marks the match private: nothing to share.
    expect(source.share).toBeNull();
  } finally { source.close(); }
});

it("a public replay shares its own replay link; a lobby's recording shares none, even without an invite", async () => {
  const id = "2026-10-18T12-34-56-789Z-1";
  vi.stubGlobal("fetch", async (input: string) => input === `/matches/${id}`
    ? Response.json({ format: "antwar.match", version: 1, id, result: { tick: messages.at(-1)!.tick - 1 } })
    : new Response(new Uint8Array(packMessages(packets))));
  for (const [params, share] of [
    [{ replay: id }, `https://antwars.example/?replay=${encodeURIComponent(id)}`],
    [{ replay: id, lobby: "lobby-test" }, null],
  ] as const) {
    const { doc } = documentPort();
    Object.assign(doc.defaultView!, { location: { hash: "", origin: "https://antwars.example" } });
    const known: string[] = [];
    const source = (await openSource(new URLSearchParams(params), { now: () => 0 }, doc, vi.fn(), { onMatch: match => known.push(match) }))!;
    try { expect([source.share, new Set(known)]).toEqual([share, new Set([id])]); } finally { source.close(); }
  }
});


/** Real source/worker, with external storage, catalog and transport ports controlled by the test. */
const FINISHED_REPLAY = "2026-11-17T11-19-28-720Z-151356484549026";
function handoverClient(automatic: boolean, finishedSnapshotDelayMs = 0, defaultScreens = false, onMatch?: (id: string) => void) {
  vi.stubGlobal("Worker", BrowserWorker);
  const { doc, listeners } = documentPort();
  Object.assign(doc, { querySelector: () => null });
  const saved = new Map<string, string>();
  const location = { pathname: "/", hash: "", origin: "http://localhost", reload: vi.fn(), replace: vi.fn() };
  const sessionStorage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  };
  Object.assign(doc.defaultView!, { location, sessionStorage });
  let ended = false;
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/watch/catalog") return Response.json({ matches: ended ? [] : [{ lobbyId: "selected", startedAt: 1, rated: false, delaySeconds: 0 }], lobbies: [] });
    if (path.startsWith("/watch/status/")) return Response.json({ lobbyId: "selected", delaySeconds: 0, playbackFinished: ended });
    if (path === "/watch/recording/selected") return Response.json({ replayId: ended ? FINISHED_REPLAY : null });
    throw new Error(`Unexpected request ${path}`);
  });
  const leaderboard = vi.fn(), replay = vi.fn(), topMatches = vi.fn(() => vi.fn()), reject = vi.fn();
  const open = (isRecoveryReload = () => false) => openSource(new URLSearchParams(automatic ? {} : { lobby: "selected" }), { now: () => 0 }, doc, reject, {
    isRecoveryReload, onMatch,
    source: path => {
      paths.push(path);
      const es = new Source(), m = structuredClone(messages[0]!);
      m.tick = ended ? 100 : 0;
      m.full!.match = 42;
      m.full!.result = ended ? { tick: m.tick - 1, winner: 1, reason: "time_up", decidedBy: "kills", nextStartMs: null } : null;
      if (ended && finishedSnapshotDelayMs > 0) setTimeout(() => es.emit(encodeMessage(m)), finishedSnapshotDelayMs);
      else queueMicrotask(() => es.emit(encodeMessage(m)));
      return es;
    },
  }, defaultScreens ? undefined : { leaderboard, replay, topMatches });
  return { open, saved, sessionStorage, paths, leaderboard, replay, topMatches, location, reject, finish: () => { ended = true; }, cleanup: () => listeners.get("pagehide")?.() };
}

it.each([false, true])("preserves a finishing selected lobby through fallback, consumes it once, then retains normal idle behavior (automatic=%s)", async automatic => {
  const h = handoverClient(automatic);
  try {
    const first = (await h.open())!;
    expect(first.recorded).toBe(false);
    first.prepareFallback(); first.close(); h.finish();
    expect(h.saved.has(FALLBACK_HANDOVER_KEY)).toBe(true);
    const resumed = (await h.open())!;
    expect(resumed).not.toBeNull();
    expect(resumed.recorded).toBe(false);
    expect(resumed.head.full!.result?.winner).toBe(1);
    expect(h.paths).toEqual(["/watch/live/selected?kills=1&queenKills=1&queenBites=1", "/watch/live/selected?kills=1&queenKills=1&queenBites=1"]);
    expect(h.saved.has(FALLBACK_HANDOVER_KEY)).toBe(false);
    expect(h.leaderboard).not.toHaveBeenCalled();
    const playback = new Playback({ live: true }), frame = new Frame();
    for (const arrival of resumed.take(0)) {
      if (arrival.kind === "prepared") playback.pushPrepared(arrival.prepared, arrival.at);
      else playback.push(arrival.m, arrival.at);
    }
    expect(playback.sample(5000, frame)).toBe(true);
    expect(frame.board!.result?.winner).toBe(1);
    resumed.close();
    expect(await h.open()).toBeNull();
    // A later plain visit to the finished lobby's link opens that match's replay, not the Leaderboard; a later automatic
    // visit, with no live match, shows the top matches.
    if (!automatic) expect(h.replay).toHaveBeenCalledExactlyOnceWith(expect.anything(), FINISHED_REPLAY);
    else expect(h.topMatches).toHaveBeenCalledExactlyOnceWith(expect.anything(), "idle");
    expect(h.leaderboard).not.toHaveBeenCalled();
    expect(h.reject).not.toHaveBeenCalled();
  } finally { h.cleanup(); }
});

it("a page whose board fails again before its source opens hands the same live match on; an ordinary departure does not", async () => {
  for (const recovery of [true, false]) {
    const h = handoverClient(true);
    const first = (await h.open())!;
    first.prepareFallback(); first.close();
    const record = h.saved.get(FALLBACK_HANDOVER_KEY)!;
    expect(JSON.parse(record).lobbyId).toBe("selected");
    const second = h.open(() => recovery);
    expect(h.saved.has(FALLBACK_HANDOVER_KEY)).toBe(false);
    h.cleanup();
    expect(h.saved.has(FALLBACK_HANDOVER_KEY)).toBe(recovery);
    if (recovery) expect(JSON.parse(h.saved.get(FALLBACK_HANDOVER_KEY)!)).toEqual(JSON.parse(record));
    await second;
  }
});

it("tells the page Watch's match once chosen, before its first frame, and a reloaded page knows it before opening its source", async () => {
  const events: string[] = [];
  const h = handoverClient(true, 0, false, id => events.push(id));
  const known = () => knownMatch({ location: h.location, sessionStorage: h.sessionStorage } as unknown as Window, new URLSearchParams());
  try {
    expect(known()).toBeNull();
    const opening = h.open();
    await vi.waitFor(() => expect(h.paths).toHaveLength(1));
    expect(events).toEqual(["selected"]);
    const first = (await opening)!;
    first.prepareFallback(); first.close();
    // Reading it leaves it for the source to take.
    expect([known(), known()]).toEqual(["selected", "selected"]);
    (await h.open())!.close();
    expect(known()).toBeNull();
  } finally { h.cleanup(); }
});

it("a page knows its match before its source opens: a link's, the one a recovery reload keeps, or the one Watch reloaded to show", () => {
  const replay = "2026-10-18T12-34-56-789Z-1", saved = new Map<string, string>(), at = Date.now();
  const view = { location: { pathname: "/" }, sessionStorage: { getItem: (key: string) => saved.get(key) ?? null } } as unknown as Window;
  const known = (query: string) => knownMatch(view, new URLSearchParams(query));
  const links = () => ["lobby=one", `replay=${replay}`, `replay=${replay}&lobby=one`, "watch=1", "", "replay", "lobby", "recording=bench"].map(known);
  expect(links()).toEqual(["one", replay, replay, null, null, null, null, null]);
  saved.set(HANDOVER_KEY, "next");
  expect(links()).toEqual(["one", replay, replay, "next", "next", null, null, null]);
  saved.set(FALLBACK_HANDOVER_KEY, JSON.stringify({ lobbyId: "kept", route: "/?watch=1", at }));
  saved.set(REPLAY_POSITION_KEY, JSON.stringify({ route: "/?replay=", recordingId: replay, positionMs: 0, at }));
  expect(links()).toEqual(["one", replay, replay, "kept", "next", replay, null, null]);
  // Neither an old record nor blocked storage stops the page.
  saved.set(FALLBACK_HANDOVER_KEY, JSON.stringify({ lobbyId: "kept", route: "/?watch=1", at: at - FALLBACK_HANDOVER_MS - 1000 }));
  expect(known("watch=1")).toBe("next");
  const blocked = { location: { pathname: "/" }, get sessionStorage(): Storage { throw new Error("denied"); } } as unknown as Window;
  expect(["watch=1", "replay", "lobby=one"].map(query => knownMatch(blocked, new URLSearchParams(query)))).toEqual([null, null, "one"]);
});

it("waits for an explicit-lobby handover's final snapshot arriving after the normal connection timeout", async () => {
  const h = handoverClient(false, 3000);
  try {
    const first = (await h.open())!;
    first.prepareFallback(); first.close(); h.finish();
    const resumed = await h.open();
    expect(resumed).not.toBeNull();
    expect(h.leaderboard).not.toHaveBeenCalled();
    expect(resumed!.head.full!.result?.winner).toBe(1);
    const playback = new Playback({ live: true }), frame = new Frame();
    for (const arrival of resumed!.take(0)) {
      if (arrival.kind === "prepared") playback.pushPrepared(arrival.prepared, arrival.at);
      else playback.push(arrival.m, arrival.at);
    }
    expect(playback.sample(5000, frame)).toBe(true);
    expect(frame.board!.result?.winner).toBe(1);
    const port = dom(), result = mountResultModal(port.doc);
    const dialog = result.dialog as unknown as ElementPort;
    port.body.append(dialog);
    result.update(frame);
    expect(dialog.open).toBe(false);
    // The first terminal frame starts playback; the result follows its normal ending beat.
    expect(playback.sample(10_000, frame)).toBe(true);
    result.update(frame);
    expect(dialog.open).toBe(true);
    expect(dialog.byClass("d1-result-head")[0]!.textContent).toContain("wins");
    result.destroy();
    expect(h.reject).not.toHaveBeenCalled();
    resumed!.close();
  } finally { h.cleanup(); }
});

it.each(["expired", "future", "wrong route", "malformed"])("refuses a %s renderer handover without changing a normal finished-lobby visit", async invalid => {
  const h = handoverClient(false);
  try {
    const first = (await h.open())!;
    first.prepareFallback(); first.close(); h.finish();
    const saved = JSON.parse(h.saved.get(FALLBACK_HANDOVER_KEY)!);
    if (invalid === "expired") saved.at = Date.now() - FALLBACK_HANDOVER_MS - 1;
    if (invalid === "future") saved.at = Date.now() + 60_000;
    if (invalid === "wrong route") saved.route = "/?lobby=another";
    h.saved.set(FALLBACK_HANDOVER_KEY, invalid === "malformed" ? "{" : JSON.stringify(saved));
    expect(await h.open()).toBeNull();
    expect(h.replay).toHaveBeenCalledExactlyOnceWith(expect.anything(), FINISHED_REPLAY);
    expect(h.leaderboard).not.toHaveBeenCalled();
    expect(h.saved.has(FALLBACK_HANDOVER_KEY)).toBe(false);
  } finally { h.cleanup(); }
});

it("a local match's page plays /watch/live/local without the catalog, saying the match is starting until its first frame", async () => {
  vi.stubGlobal("Worker", BrowserWorker);
  const { doc, listeners } = documentPort();
  const line = { textContent: "Connecting…" };
  Object.assign(doc, { querySelector: (selector: string) => selector === 'meta[name="antwar-local-match"]' ? { getAttribute: () => "true" }
    : selector === ".aw-wait-state" ? line : null });
  const location = { pathname: "/", hash: "", origin: "http://127.0.0.1:8080", reload: vi.fn() };
  Object.assign(doc.defaultView!, { location });
  const request = vi.fn(async (path: string) => { throw new Error(`Unexpected request ${path}`); });
  vi.stubGlobal("fetch", request);
  const es = new Source(), paths: string[] = [], reject = vi.fn();
  // No agent has joined yet: the stream sends nothing past the connection wait.
  setTimeout(() => es.emit(packets[0]!), 2500);
  const onMatch = vi.fn();
  const opening = openSource(new URLSearchParams(), { now: () => 0 }, doc, reject, { onMatch, source: path => { paths.push(path); return es; } });
  await new Promise(resolve => setTimeout(resolve, 2200));
  expect(line.textContent).toBe("Live match starting");
  const source = (await opening)!;
  try {
    expect(paths).toEqual(["/watch/live/local?kills=1&queenKills=1&queenBites=1"]);
    expect(source.recorded).toBe(false);
    expect(source.head.full).not.toBeNull();
    expect(source.head.full!.result).toBeNull();
    expect(source.share).toBeNull();
    expect(onMatch).not.toHaveBeenCalled();
    // The one local match stays on screen: no move to another match.
    source.nextMatch();
    expect(location.reload).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
  } finally { source.close(); listeners.get("pagehide")?.(); }
});

it("a finished lobby's link replaces the page with that match's public replay link", async () => {
  const h = handoverClient(false, 0, true);
  try {
    h.finish();
    expect(await h.open()).toBeNull();
    expect(h.location.replace).toHaveBeenCalledExactlyOnceWith(`/?replay=${encodeURIComponent(FINISHED_REPLAY)}`);
    expect(h.location.reload).not.toHaveBeenCalled();
    expect(h.reject).not.toHaveBeenCalled();
  } finally { h.cleanup(); }
});

it("an old 2D link to a finished lobby opens its replay without the board choice", async () => {
  const h = handoverClient(false, 0, true);
  try {
    Object.assign(h.location, { search: "?lobby=selected&board=2d" });
    h.finish();
    expect(await h.open()).toBeNull();
    expect(h.location.replace).toHaveBeenCalledExactlyOnceWith(`/?replay=${encodeURIComponent(FINISHED_REPLAY)}`);
    expect(h.reject).not.toHaveBeenCalled();
  } finally { h.cleanup(); }
});

it("reads a finished lobby's replay id only when the server names a valid one", async () => {
  const answer = (response: Response | Error) => vi.fn(async () => { if (response instanceof Error) throw response; return response; }) as unknown as typeof fetch;
  const signal = new AbortController().signal;
  const request = answer(Response.json({ replayId: FINISHED_REPLAY }));
  expect(await finishedLobbyReplay("a b", signal, request)).toBe(FINISHED_REPLAY);
  expect(vi.mocked(request).mock.calls[0]![0]).toBe("/watch/recording/a%20b");
  expect(await finishedLobbyReplay("x", signal, answer(Response.json({ replayId: null })))).toBeNull();
  expect(await finishedLobbyReplay("x", signal, answer(Response.json({ replayId: "../x" })))).toBeNull();
  expect(await finishedLobbyReplay("x", signal, answer(Response.json([])))).toBeNull();
  expect(await finishedLobbyReplay("x", signal, answer(new Response(null, { status: 404 })))).toBeNull();
  expect(await finishedLobbyReplay("x", signal, answer(new Error("offline")))).toBeNull();
});

/** The page is being reloaded because its board failed. */
const RECOVERY = { isRecoveryReload: () => true };
/** A replay page with its own document over one tab's session storage, the external port a recovery reload keeps. */
function replayTab(latest?: () => string) {
  const id = "2026-10-18T12-34-56-789Z-1";
  vi.stubGlobal("fetch", async (input: string) => {
    if (latest && input === "/matches") return Response.json({ matches: [{ id: latest() }], nextPageToken: null });
    if (input.startsWith("/matches/")) return Response.json({ format: "antwar.match", version: 1,
      id: input.slice("/matches/".length), result: { tick: messages.at(-1)!.tick - 1 } });
    return new Response(new Uint8Array(packMessages(packets)));
  });
  const saved = new Map<string, string>();
  const tab = {
    location: { pathname: "/", hash: "", origin: "http://localhost" },
    sessionStorage: {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
      removeItem: (key: string) => saved.delete(key),
    },
  };
  const page = async (params: Record<string, string>, options: { isRecoveryReload?: () => boolean; onMatch?: (id: string) => void } = {}) => {
    const { doc, listeners } = documentPort();
    Object.assign(doc.defaultView!, tab);
    const source = (await openSource(new URLSearchParams(params), { now: () => 0 }, doc, vi.fn(), options))!;
    return { source, leave: () => listeners.get("pagehide")?.() };
  };
  /** Play at a steady clock until the length is known and any seek has landed. The seek replays from the start, so
   * only where it lands is checked, never how long it takes. */
  const settle = async (source: SpectatorSource) => {
    let p = new Playback(), f = new Frame();
    let generation = source.recording!.generation;
    for (let i = 0; i < 2000; i++) {
      await new Promise(resolve => setImmediate(resolve));
      const r = source.recording!;
      if (r.generation !== generation) { generation = r.generation; p = new Playback(); f = new Frame(); }
      for (const a of source.take(0)) p.push(a.m, a.at);
      p.sample(source.now(0), f);
      if (r.duration !== null && !r.seeking && i > 5) break;
    }
    return f;
  };
  return { id, saved, page, settle };
}

it("a replay reloaded because its board failed resumes at the position it had reached", async () => {
  const t = replayTab();
  const first = await t.page({ replay: t.id }, RECOVERY);
  await vi.waitFor(() => expect(first.source.recording!.duration).toBe(1900));
  first.source.recording!.seek(1000);
  const before = await t.settle(first.source);
  const reached = first.source.recording!.position;
  expect(reached).toBe(1000);
  first.leave();
  expect(t.saved.has(REPLAY_POSITION_KEY)).toBe(true);
  const second = await t.page({ replay: t.id });
  try {
    expect(t.saved.has(REPLAY_POSITION_KEY)).toBe(false);
    const after = await t.settle(second.source);
    expect(second.source.recording!.generation).toBe(1);
    expect(second.source.recording!.position).toBe(reached);
    expect(after.tick).toBe(before.tick);
  } finally { second.source.close(); }
});

it("an ordinary departure stores no position, so a refresh starts the replay from its beginning", async () => {
  const t = replayTab();
  const first = await t.page({ replay: t.id }, { isRecoveryReload: () => false });
  await vi.waitFor(() => expect(first.source.recording!.duration).toBe(1900));
  first.source.recording!.seek(1000);
  await t.settle(first.source);
  first.leave();
  expect(t.saved.has(REPLAY_POSITION_KEY)).toBe(false);
});

it.each(["for another replay", "expired", "future", "malformed"])("a position record that is %s leaves a replay at its start", async invalid => {
  const t = replayTab();
  const first = await t.page({ replay: t.id }, RECOVERY);
  await vi.waitFor(() => expect(first.source.recording!.duration).toBe(1900));
  first.source.recording!.seek(1000);
  await t.settle(first.source);
  first.leave();
  const record = JSON.parse(t.saved.get(REPLAY_POSITION_KEY)!);
  if (invalid === "for another replay") record.route = "/?replay=another";
  if (invalid === "expired") record.at = Date.now() - FALLBACK_HANDOVER_MS - 1;
  if (invalid === "future") record.at = Date.now() + 60_000;
  t.saved.set(REPLAY_POSITION_KEY, invalid === "malformed" ? "{" : JSON.stringify(record));
  const second = await t.page({ replay: t.id });
  try {
    expect(t.saved.has(REPLAY_POSITION_KEY)).toBe(false);
    await t.settle(second.source);
    expect(second.source.recording!.generation).toBe(0);
    expect(second.source.recording!.position).toBe(0);
  } finally { second.source.close(); }
});

it("leaving while a resumed position is still being reached passes that position on, not the start", async () => {
  const t = replayTab();
  const first = await t.page({ replay: t.id }, RECOVERY);
  await vi.waitFor(() => expect(first.source.recording!.duration).toBe(1900));
  first.source.recording!.seek(1000);
  await t.settle(first.source);
  first.leave();
  // The reloaded board starts reaching 1000 ms, and fails again before it gets there.
  const second = await t.page({ replay: t.id }, RECOVERY);
  const r = second.source.recording!;
  for (let i = 0; i < 2000 && r.generation === 0; i++) {
    await new Promise(resolve => setImmediate(resolve));
    second.source.take(0);
  }
  expect(r.generation).toBe(1);
  expect(r.seeking).toBe(true);
  expect(r.position).toBe(0);
  second.leave();
  expect(JSON.parse(t.saved.get(REPLAY_POSITION_KEY)!).positionMs).toBe(1000);
  const third = await t.page({ replay: t.id }, RECOVERY);
  try {
    await t.settle(third.source);
    expect(third.source.recording!.position).toBe(1000);
  } finally { third.source.close(); }
});

it.each(["recovery reload", "ordinary refresh"])("a bare replay link keeps its match and position only on a recovery reload: %s", async visit => {
  const refresh = visit === "ordinary refresh";
  const older = "2026-10-18T12-34-56-789Z-1", newer = "2026-10-18T12-35-56-789Z-2";
  let newest = older;
  const t = replayTab(() => newest);
  const known: string[] = [];
  const first = await t.page({ replay: "" }, { isRecoveryReload: () => !refresh, onMatch: id => known.push(id) });
  expect([first.source.storedId, known]).toEqual([older, [older]]);
  await vi.waitFor(() => expect(first.source.recording!.duration).toBe(1900));
  first.source.recording!.seek(1000);
  await t.settle(first.source);
  first.leave();
  newest = newer;
  const second = await t.page({ replay: "" });
  try {
    await t.settle(second.source);
    expect(second.source.storedId).toBe(refresh ? newer : older);
    expect(second.source.recording!.position).toBe(refresh ? 0 : 1000);
  } finally { second.source.close(); }
});

it.each([
  ["still loading", false], ["unavailable", true],
] as const)("a recovery reload starts rebuilding while the length is %s and hands on the actual position after landing", async (_, failed) => {
  const t = replayTab();
  let playback = true;
  vi.stubGlobal("fetch", async (input: string) => {
    if (input !== `/replays/${t.id}`) return new Response(null, { status: 404 });
    if (!playback && failed) return new Response(null, { status: 500 });
    playback = false;
    // Keep both downloads open so neither playback nor the scan can supply the length.
    return new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(packMessages(packets))); } }));
  });
  const first = await t.page({ replay: t.id }, RECOVERY);
  await vi.waitFor(() => expect(first.source.recording!.stats.bufferedMessages).toBe(packets.length));
  for (let ms = 0; ms <= 1250; ms += 250) first.source.take(ms);
  expect(first.source.recording!.duration).toBeNull();
  expect(first.source.recording!.position).toBe(1000);
  first.leave();
  playback = true;
  const second = await t.page({ replay: t.id }, RECOVERY);
  const r = second.source.recording!;
  try {
    await vi.waitFor(() => expect(r.stats.bufferedMessages).toBe(packets.length));
    if (failed) await vi.waitFor(() => expect(r.durationError).not.toBeNull());
    expect(r.duration).toBeNull();
    r.seek(500); // Ordinary seeks still require a known length.
    expect(r.seekTarget).toBe(1000);
    second.source.take(0);
    expect(r.position).toBe(1000);
    expect(r.seeking).toBe(false);
    second.source.take(250);
    expect(r.position).toBe(1250);
    second.leave();
    expect(JSON.parse(t.saved.get(REPLAY_POSITION_KEY)!).positionMs).toBe(1250);
  } finally { second.source.close(); }
});

it("a clean cut before the saved position shows no frame while discovery reopens playback", async () => {
  const t = replayTab();
  const scan = Promise.withResolvers<Response>();
  const full = () => new Response(new Uint8Array(packMessages(packets)));
  let reads = 0;
  vi.stubGlobal("fetch", async (input: string) => {
    if (input !== `/replays/${t.id}`) return new Response(null, { status: 404 });
    if (++reads === 1) return new Response(new Uint8Array(packMessages(packets.slice(0, 6))));
    return reads === 2 ? scan.promise : full();
  });
  t.saved.set(REPLAY_POSITION_KEY, JSON.stringify({ route: `/?replay=${t.id}`, positionMs: 1000, at: Date.now() }));
  const page = await t.page({ replay: t.id }, RECOVERY);
  const r = page.source.recording!, frames = new ReplayFrames(), playback = new Playback();
  const draw = () => {
    for (const a of page.source.take(0)) {
      frames.restart(r.generation);
      playback.push(a.m, a.at);
    }
    return frames.sample(playback, r.time, r.seeking);
  };
  try {
    await vi.waitFor(() => expect(r.complete).toBe(true));
    expect(draw()).toBe(false);
    expect(r.seekTarget).toBe(1000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    scan.resolve(full());
    await vi.waitFor(() => expect(r.complete).toBe(false));
    expect(draw()).toBe(false);
    await vi.advanceTimersByTimeAsync(RESUME_RETRY_MS[0]!);
    await vi.waitFor(() => expect(r.complete).toBe(true));
    expect(draw()).toBe(true);
    expect(frames.frame.tick).toBe(messages[10]!.tick);
    expect(r.position).toBe(1000);
  } finally { page.source.close(); }
});

it("a resume beyond the actual end hands on the position reached, not the larger target", async () => {
  const t = replayTab();
  t.saved.set(REPLAY_POSITION_KEY, JSON.stringify({ route: `/?replay=${t.id}`, positionMs: 3000, at: Date.now() }));
  const page = await t.page({ replay: t.id }, RECOVERY);
  try {
    await t.settle(page.source);
    expect(page.source.recording!.position).toBe(1900);
    page.leave();
    expect(JSON.parse(t.saved.get(REPLAY_POSITION_KEY)!).positionMs).toBe(1900);
  } finally { page.source.close(); }
});

it.each([
  ["the first seek has landed", true], ["the first seek is replaced before it lands", false],
] as const)("a recovery reload while the viewer's next seek is still being reached resumes at that seek, when %s", async (_, firstLands) => {
  const t = replayTab();
  const first = await t.page({ replay: t.id }, RECOVERY);
  await vi.waitFor(() => expect(first.source.recording!.duration).toBe(1900));
  first.source.recording!.seek(500);
  if (firstLands) await t.settle(first.source);
  first.source.recording!.seek(1000);
  // The decoder starts again from zero, so the position it has reached is short of the chosen one.
  expect(first.source.recording!.seeking).toBe(true);
  expect(first.source.recording!.position).toBeLessThan(1000);
  first.leave();
  const second = await t.page({ replay: t.id });
  try {
    await t.settle(second.source);
    expect(second.source.recording!.position).toBe(1000);
  } finally { second.source.close(); }
});

it("a recovery reload after a second seek has landed resumes at the landed position", async () => {
  const t = replayTab();
  const first = await t.page({ replay: t.id }, RECOVERY);
  await vi.waitFor(() => expect(first.source.recording!.duration).toBe(1900));
  first.source.recording!.seek(500);
  await t.settle(first.source);
  first.source.recording!.seek(1000);
  await t.settle(first.source);
  expect(first.source.recording!.seeking).toBe(false);
  first.leave();
  expect(JSON.parse(t.saved.get(REPLAY_POSITION_KEY)!).positionMs).toBe(1000);
  const second = await t.page({ replay: t.id });
  try {
    await t.settle(second.source);
    expect(second.source.recording!.position).toBe(1000);
  } finally { second.source.close(); }
});

it.each([false, true])("keeps a live rated result and its graph behind the delayed feed and result beat (automatic=%s)", async automatic => {
  vi.stubGlobal("Worker", BrowserWorker);
  const { doc, body } = dom();
  const modal = mountResultModal(doc), dialog = modal.dialog as unknown as ElementPort;
  body.append(dialog);
  const paths: string[] = [], es = new Source();
  const start = structuredClone(messages[0]), end = structuredClone(messages[1]);
  start.full!.setup.rated = true;
  end.events.push({ kind: "end", result: { tick: end.tick - 1, reason: "time_up", decidedBy: "kills", winner: 0, nextStartMs: null } });
  const bytes = packMessages([encodeMessage(start), encodeMessage(end)]);
  // Even if an id and a finished recording were already available, the result must not ask for them early.
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/watch/catalog") return Response.json({ matches: [{ lobbyId: "selected", startedAt: 1, rated: true, delaySeconds: 300 }], lobbies: [] });
    if (path === "/watch/status/selected") return Response.json({ lobbyId: "selected", delaySeconds: 300, playbackFinished: false });
    paths.push(path);
    if (path === "/watch/recording/selected") return Response.json({ replayId: FINISHED_REPLAY });
    if (path === `/replays/${FINISHED_REPLAY}`) return new Response(new Uint8Array(bytes));
    throw new Error(`Unexpected request ${path}`);
  });
  let now = 299_999;
  const opening = openSource(new URLSearchParams(automatic ? { watch: "1" } : { lobby: "selected" }), { now: () => now }, doc, vi.fn(), {
    source: () => es,
  });
  await vi.waitFor(() => expect(es.onmessage).toBeTypeOf("function"));
  expect(paths).toEqual([]);
  expect(dialog.open).toBe(false);
  now = 300_000;
  es.emit(encodeMessage(start));
  const source = (await opening)!;
  try {
    expect(source.delaySeconds).toBe(300);
    const frames = new ReplayFrames(), playback = new Playback({ live: true });
    const draw = () => {
      frames.take(source, now, playback);
      frames.sample(playback, now, false);
      modal.update(frames.frame, source.share, undefined, source.resultStory);
    };
    draw();
    now += 99; // One millisecond before the final tick clears the same 300 s delay.
    draw();
    expect(paths).toEqual([]);
    expect(dialog.open).toBe(false);
    expect(dialog.byClass("rd-story")).toHaveLength(0);
    now++;
    es.emit(encodeMessage(end));
    await vi.waitFor(() => expect(source.feed!.inbox.size).toBe(1));
    do { draw(); now += 100; } while (!frames.frame.board?.result && now < 304_000);
    expect(frames.frame.board?.result).toBeTruthy();
    expect(dialog.open).toBe(false);
    expect(paths).toEqual([]);
    while (!dialog.open && now < 310_000) { draw(); now += 100; }
    expect(dialog.open).toBe(true);
    await vi.waitFor(() => { draw(); expect(dialog.byClass("rd-story")).toHaveLength(1); });
    expect(dialog.querySelectorAll("polyline")).toHaveLength(4);
    expect(paths).toEqual(["/watch/recording/selected", `/replays/${FINISHED_REPLAY}`]);
  } finally { source.close(); modal.destroy(); }
});
