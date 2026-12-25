import { afterEach, expect, it, vi } from "vitest";
import { decodeMessage, encodeMessage, type StreamMessage } from "../../src/live/format.ts";
import { packMessages, TICK_MS } from "../../src/live/snapshot.ts";
import { Frame, Playback, RENDER_DELAY_MS, resultShownAt } from "../../web/src/buffer.ts";
import { ReplayFrames } from "../../web/src/replay-frame.ts";
import { excerptEnded } from "../../web/src/replay.ts";
import { openRecording, RECORDING_AHEAD, RESUME_RETRY_MS, SCAN_RETRY_MS, type Recording } from "../../web/src/recording.ts";
import { recordedEndTick } from "../../web/src/source.ts";
import { scale2Packets } from "../../web/capture/scale2-recording.ts";

const first = decodeMessage(scale2Packets(1)[0]!);
const messages: StreamMessage[] = Array.from({ length: 65 }, (_, i) => ({
  ...first, tick: first.tick + i, full: i === 0 ? structuredClone(first.full) : null,
  ants: { ...first.ants, x: first.ants.x.map(x => x + i) },
  events: i === 15 ? [{ kind: "order", agent: 0, order: "hold", tileX: 10, tileY: 10, intent: "Earlier intent" }]
    : i === 64 ? [{ kind: "end", result: { winner: 0, reason: "time_up", decidedBy: "territory", tick: first.tick + 63, nextStartMs: null } }]
    : [],
}));
const bytes = packMessages(messages.map(encodeMessage));
const active: Recording[] = [];
afterEach(() => { for (const r of active.splice(0)) r.close(); });
function stream(data = bytes) {
  let at = 0;
  return new ReadableStream<Uint8Array>({ pull(c) {
    if (at === data.length) c.close();
    else { c.enqueue(data.slice(at, at + 719)); at = Math.min(data.length, at + 719); }
  } });
}
function open(endTick: (() => Promise<number | null>) | undefined = async () => first.tick + 64, request: typeof fetch = async () => new Response(stream())) {
  const r = openRecording("/recording", undefined, request, { controls: true, endTick });
  active.push(r);
  return r;
}
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
/** Under fake timers: lets streams, promises and zero-delay timers run without moving the clock. */
const settle = async () => { for (let i = 0; i < 20; i++) { await vi.advanceTimersByTimeAsync(0); await turn(); } };
/** Seeks under fake timers, then expects the seek's download to be reopened after every resume wait before `message` stands. */
async function seekFailsAfterRetries(r: Recording, message: string) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    r.seek(1000);
    await settle();
    for (const wait of RESUME_RETRY_MS) {
      expect(r.error).toBeNull();
      await vi.advanceTimersByTimeAsync(wait); await settle();
    }
    expect(r.error?.message).toBe(message);
    expect(r.complete).toBe(false);
  } finally { vi.useRealTimers(); }
}

/** Reconstruct with the real production Playback, sampling between bounded batches as both render loops do. */
async function seek(r: Recording, ms: number) {
  r.seek(ms);
  const playback = new Playback(), frame = new Frame();
  for (let i = 0; i < 100; i++) {
    await turn();
    const batch = r.take(i * 16);
    expect(batch.length).toBeLessThanOrEqual(RECORDING_AHEAD);
    for (const arrival of batch) playback.push(arrival.m, arrival.at);
    playback.sample(r.time, frame);
    if (!r.seeking) return frame;
  }
  throw new Error("Seek never completed");
}
function straight(ms: number) {
  const playback = new Playback(), frame = new Frame();
  // Match the source's look-ahead boundary: future terminal/effect metadata must not leak backward.
  for (let i = 0; i < messages.length && i * 100 <= ms + RENDER_DELAY_MS; i++) playback.push(messages[i]!, i * 100);
  playback.sample(ms + RENDER_DELAY_MS, frame);
  return frame;
}

it("seeks forward, back from a result, to zero and to EOF with the same recorded state, story and trails", async () => {
  const r = open();
  await r.first;
  await vi.waitFor(() => expect(r.duration).toBe(6400));
  for (const target of [6400, 1800, 0, 3275, 5500, 99999, -100]) {
    const actual = await seek(r, target), expected = straight(Math.max(0, Math.min(6400, target)));
    expect(actual.tick).toBe(expected.tick);
    expect(actual.board).toEqual(expected.board);
    expect(actual.story).toEqual(expected.story);
    expect(actual.chat).toEqual(expected.chat);
    expect(actual.trails).toEqual(expected.trails);
    expect(actual.corpses).toEqual(expected.corpses);
    expect(actual.lossShown).toEqual(expected.lossShown);
    expect(actual.endShown).toBe(expected.endShown);
    expect([...actual.x.slice(0, actual.count)]).toEqual([...expected.x.slice(0, expected.count)]);
  }
  expect(r.generation).toBe(7);
  expect(r.stats.peakBufferedMessages).toBeLessThanOrEqual(RECORDING_AHEAD);
  // The grid-scale-2 board is four times the cells: the exact whole-board comparisons above take about 2 s
  // per target, not the seeks. The harness limit, not an assertion, is raised.
}, 30_000);

it("uses a known duration without an end scan, and falls back to one only when metadata is unavailable; the marks' read follows", async () => {
  const request = vi.fn<typeof fetch>(async () => new Response(stream()));
  const known = open(async () => first.tick + 64, request);
  await known.first;
  await vi.waitFor(() => expect(known.duration).toBe(6400));
  await vi.waitFor(() => expect(known.events).not.toBeNull());
  expect(request).toHaveBeenCalledTimes(2);
  const unknown = open(async () => { throw new Error("History missing"); }, request);
  await unknown.first;
  await vi.waitFor(() => expect(unknown.duration).toBe(6400));
  await vi.waitFor(() => expect(unknown.events).not.toBeNull());
  expect(request).toHaveBeenCalledTimes(5); // playback, the end scan, then the marks' read
  // setup.matchTicks is not the actual end, and neither scan drains the playback queue.
  expect(unknown.duration).not.toBe(first.full!.setup.matchTicks * 100);
  expect(unknown.stats.bufferedMessages).toBe(RECORDING_AHEAD);
  expect(unknown.complete).toBe(false);
});

it.each(["finishes", "stalls"])("holds the apparent last frame, then reaches the real end card when the longer marks read %s", async state => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const marks = Promise.withResolvers<Response>();
    let reads = 0;
    const r = open(async () => null, async () => {
      if (++reads === 1) return new Response(stream(packMessages(messages.slice(0, 10).map(encodeMessage))));
      if (reads === 2) return marks.promise;
      return new Response(stream());
    });
    const playback = new Playback(), frame = new Frame();
    let real = 0;
    const draw = async () => {
      await turn();
      for (const { m, at } of r.take(real)) playback.push(m, at);
      playback.sample(r.time, frame);
      real += 100;
    };
    // Stay at the apparent end long enough that counting the wait would skip the rest of the replay.
    for (let i = 0; i < 100; i++) await draw();
    expect(excerptEnded(frame.tick, r.lastTick)).toBe(true);
    expect(frame.board!.result).toBeNull();
    expect(r.position).toBe(900);
    marks.resolve(new Response(state === "finishes" ? stream() : new ReadableStream({
      start(c) { c.enqueue(packMessages(messages.slice(0, 16).map(encodeMessage))); },
    })));
    await settle();
    await draw();
    expect(excerptEnded(frame.tick, r.lastTick)).toBe(false);
    expect(frame.tick).toBe(first.tick + 9);
    expect(r.position).toBe(900);
    await vi.advanceTimersByTimeAsync(RESUME_RETRY_MS[0]!); await settle();
    for (let i = 10; i < messages.length; i++) {
      await draw();
      expect(frame.tick).toBe(first.tick + i);
    }
    expect(frame.board!.result?.winner).toBe(0);
    const cardAt = resultShownAt(frame.board!.result!, frame.endShown!);
    expect(frame.targetMs).toBeLessThan(cardAt);
    for (let i = 0; i < 30; i++) await draw();
    expect(frame.targetMs).toBeGreaterThanOrEqual(cardAt);
    expect(r.complete).toBe(true);
    if (state === "stalls") expect(r.events).toBeNull();
    expect(reads).toBe(3);
  } finally { vi.useRealTimers(); }
});

it("drops a short marks end as playback passes it and restores seeking beyond it before playback EOF", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const corrected = Promise.withResolvers<Response>();
    let reads = 0;
    const r = open(async () => null, async () => {
      if (++reads === 1) return new Response(stream(packMessages(messages.slice(0, 10).map(encodeMessage))));
      if (reads === 2) return new Response(stream(packMessages(messages.slice(0, 16).map(encodeMessage))));
      if (reads === 4) return corrected.promise;
      return new Response(stream());
    });
    await settle();
    expect(r.lastTick).toBe(first.tick + 15);
    await vi.advanceTimersByTimeAsync(RESUME_RETRY_MS[0]!); await settle();
    // Read-ahead has passed the marks' cut, but is still far from playback EOF.
    expect(r.stats.messages).toBe(RECORDING_AHEAD);
    expect(r.lastTick).toBe(Infinity);
    expect(r.duration).toBeNull();
    expect(r.events).toBeNull();
    await vi.advanceTimersByTimeAsync(SCAN_RETRY_MS[0]!); await settle();
    expect(reads).toBe(4);
    for (let real = 0; real <= 2500; real += 100) { r.take(real); await turn(); }
    expect(r.position).toBeGreaterThan(1500);
    expect(excerptEnded(first.tick + 20, r.lastTick)).toBe(false);
    corrected.resolve(new Response(stream()));
    await settle();
    expect(r.complete).toBe(false);
    expect(r.duration).toBe(6400);
    expect(r.events).not.toBeNull();
    expect((await seek(r, 4500)).tick).toBe(first.tick + 45);
    expect(reads).toBe(5);
  } finally { vi.useRealTimers(); }
});

it("reaches a short recording's end card while the marks read is stalled", async () => {
  const short = messages.slice(0, 5);
  short[4] = { ...short[4]!, events: [{ kind: "end", result: { winner: 0, reason: "time_up", decidedBy: "territory", tick: first.tick + 3, nextStartMs: null } }] };
  let reads = 0;
  const r = open(async () => null, async () => new Response(++reads === 1
    ? stream(packMessages(short.map(encodeMessage))) : new ReadableStream<Uint8Array>()));
  await turn();
  const playback = new Playback(), frame = new Frame();
  for (let real = 0; real <= 4000; real += 100) {
    for (const { m, at } of r.take(real)) playback.push(m, at);
    playback.sample(r.time, frame);
  }
  expect(r.complete).toBe(true);
  expect(r.events).toBeNull();
  expect(reads).toBe(2);
  expect(frame.board!.result?.winner).toBe(0);
  expect(frame.targetMs).toBeGreaterThanOrEqual(resultShownAt(frame.board!.result!, frame.endShown!));
});

it.each(["seek", "close"])("cancels the reopen from late discovery on %s", async action => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const discovery = Promise.withResolvers<Response>();
    let reads = 0;
    const r = open(async () => null, async () => {
      if (++reads === 1) return new Response(stream(packMessages(messages.slice(0, 26).map(encodeMessage))));
      if (reads === 2) return discovery.promise;
      if (reads === 3) return new Response(new ReadableStream<Uint8Array>()); // marks
      return new Response(stream());
    });
    for (let i = 0; i < 15; i++) { await turn(); r.take(i * 100); }
    expect(r.complete).toBe(true);
    discovery.resolve(new Response(stream()));
    await settle();
    expect(r.duration).toBe(6400);
    expect(r.complete).toBe(false);
    if (action === "seek") expect((await seek(r, 100)).tick).toBe(first.tick + 1);
    else r.close();
    await vi.advanceTimersByTimeAsync(RESUME_RETRY_MS[0]!); await settle();
    expect(reads).toBe(action === "seek" ? 4 : 3);
    expect(r.error).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("cancels stale seeks, blocked reads and the whole-recording read on close", async () => {
  const signals: { url: string; signal: AbortSignal }[] = [];
  let canceled = 0;
  let playbackReads = 0;
  // Playback reads and the marks' read share one URL; the marks' read is the one made with the recording's lifetime
  // signal, after playback has its first two seconds. The second playback read (the first seek) blocks.
  const request: typeof fetch = async (url, options) => {
    signals.push({ url: String(url), signal: options!.signal! });
    if (signals.length === 2) return new Response(stream()); // the marks' read
    if (++playbackReads === 2) return new Response(new ReadableStream<Uint8Array>({ cancel() { canceled++; } }));
    return new Response(stream());
  };
  const r = open(undefined, request);
  await r.first;
  await vi.waitFor(() => expect(r.duration).toBe(6400));
  await vi.waitFor(() => expect(signals).toHaveLength(2));
  r.seek(6000); // blocked reopened stream
  await turn();
  r.seek(100);
  await turn();
  for (let i = 0; i < 10 && r.seeking; i++) { r.take(i * 16); await turn(); }
  expect(r.error).toBeNull();
  expect(r.seeking).toBe(false);
  expect(r.position).toBe(100);
  expect(signals[0]!.signal.aborted).toBe(true); // the first playback read
  expect(signals[2]!.signal.aborted).toBe(true); // the blocked seek
  expect(signals[1]!.signal.aborted).toBe(false); // the marks' read outlives seeks
  expect(canceled).toBe(1);
  let reads = 0;
  const scan = open(async () => null, async (_url, options) => {
    signals.push({ url: "/scan", signal: options!.signal! });
    return reads++ === 0 ? new Response(stream()) : new Response(new ReadableStream<Uint8Array>({ cancel() { canceled++; } }));
  });
  await scan.first;
  await vi.waitFor(() => expect(reads).toBe(2));
  scan.close();
  await turn();
  expect(signals.at(-1)!.signal.aborted).toBe(true);
  expect(canceled).toBe(2);
});

it("exposes scan failure without breaking playback, and reports a seek download that keeps ending partway once its retries run out", async () => {
  let requests = 0;
  const r = open(async () => null, async () => ++requests === 1 ? new Response(stream()) : new Response(null, { status: 503 }));
  await r.first;
  await vi.waitFor(() => expect(r.durationError).toMatch(/unavailable/));
  expect(r.error).toBeNull();
  expect(r.take(0)).toHaveLength(1);
  let reads = 0;
  const bad = open(async () => first.tick + 64, async () => new Response(stream(++reads === 1 ? bytes : bytes.slice(0, 3))));
  await bad.first;
  await vi.waitFor(() => expect(bad.duration).toBe(6400));
  await seekFailsAfterRetries(bad, "Recording download ended partway through a message.");
});

const id = "2026-10-18T12-34-56-789Z-1";
it("reads only a matching recorded result's completed tick, rejecting missing, wrong and oversized metadata", async () => {
  const controller = new AbortController();
  const record = { format: "antwar.match", version: 1, id, result: { tick: 123 } };
  const request = vi.fn<typeof fetch>(async () => Response.json(record));
  expect(await recordedEndTick(id, controller.signal, request)).toBe(124);
  expect(request.mock.calls[0]![0]).toBe(`/matches/${id}`);
  expect(request.mock.calls[0]![1]).toMatchObject({ credentials: "omit", redirect: "error" });
  for (const value of [{ ...record, id: "other" }, { ...record, result: null }, { ...record, result: { tick: -1 } }, { ...record, result: { tick: 1.5 } }, { ...record, format: "other" }]) {
    expect(await recordedEndTick(id, controller.signal, async () => Response.json(value))).toBeNull();
  }
  expect(await recordedEndTick(id, controller.signal, async () => Response.json({ ...record, events: "x".repeat(256 * 1024) }))).toBeNull();
});

it("retries an empty reopened stream instead of accepting metadata as a completed seek, failing once its retries run out", async () => {
  let requests = 0;
  const r = open(async () => first.tick + 64, async () => new Response(stream(++requests === 1 ? bytes : new Uint8Array())));
  await r.first;
  await vi.waitFor(() => expect(r.duration).toBe(6400));
  await seekFailsAfterRetries(r, "Recording download ended partway through a message.");
});

it("keeps the requested scrubber position while earlier batches are being reconstructed", async () => {
  const r = open();
  await r.first;
  await vi.waitFor(() => expect(r.duration).toBe(6400));
  r.seek(6300);
  expect(r.seekTarget).toBe(6300);
  await vi.waitFor(() => expect(r.stats.bufferedMessages).toBe(RECORDING_AHEAD));
  expect(r.take(16)).toHaveLength(RECORDING_AHEAD);
  expect(r.time).toBeLessThan(6300);
  expect(r.seekTarget).toBe(6300);
  expect(r.position).toBeLessThan(6300);
  r.seek(-100);
  expect(r.seekTarget).toBe(0);
});

it("reads several batches ahead on a deep jump but never delivers more than one at a time", async () => {
  const count = 205;
  const data = packMessages(Array.from({ length: count }, (_, i) => encodeMessage({
    ...first, tick: first.tick + i, full: i === 0 ? first.full : null, events: [],
  })));
  const r = open(async () => first.tick + count - 1, async () => new Response(new Uint8Array(data)));
  await r.first;
  await vi.waitFor(() => expect(r.duration).toBe(20400));
  r.seek(15975);
  await turn();
  const batch = r.take(0);
  expect(batch).toHaveLength(20);
  await turn();
  expect(r.stats.bufferedMessages).toBeGreaterThan(RECORDING_AHEAD);
  expect(r.stats.bufferedMessages).toBeLessThanOrEqual(4 * RECORDING_AHEAD);
  const ticks = batch.map(a => a.m.tick);
  while (r.seeking) {
    const next = r.take(0);
    expect(next).toHaveLength(Math.min(20, 163 - ticks.length));
    ticks.push(...next.map(a => a.m.tick));
    await turn();
  }
  expect(ticks).toEqual(Array.from({ length: 163 }, (_, i) => first.tick + i));
  expect(r.position).toBe(15975);
  expect(r.stats.bufferedMessages).toBe(RECORDING_AHEAD);
  expect(r.stats.peakBufferedMessages).toBeLessThanOrEqual(4 * RECORDING_AHEAD);
});

it("lands deep prefetched seeks with the same pose, walk and trails as straight playback", async () => {
  const rows = Array.from({ length: 141 }, (_, tick) => ({
    ...first, tick, full: tick === 0 ? first.full : null, events: [],
    ants: { ...first.ants, x: first.ants.x.map(x => x + 4 * Math.min(tick, 70)),
      y: first.ants.y.map(y => y + 4 * Math.max(0, tick - 70)) },
  }));
  const data = packMessages(rows.map(encodeMessage));
  const r = open(async () => 140, async () => new Response(new Uint8Array(data)));
  await r.first;
  await vi.waitFor(() => expect(r.duration).toBe(140 * TICK_MS));

  // Straight playback sees one tick further than the seek at each batch's penultimate
  // tick. It's a valid reference here only because no ant turns there (the turn is at 70).
  // Straddle the boundary, including a fractional position needing tick 119's trails
  // even with tick 120 queued. Then land one tick before EOF and jump back.
  const targets = [117, 118, 119, 119.5, 139, 117];
  const reference = new Playback(), expected = new Map<number, Frame>();
  let next = 0;
  for (let tick = 0; tick <= 139; tick += 0.5) {
    const now = tick * TICK_MS + RENDER_DELAY_MS;
    while (next < rows.length && next * TICK_MS <= now) {
      reference.push(rows[next]!, next * TICK_MS);
      next++;
    }
    const frame = new Frame();
    reference.sample(now, frame);
    if (targets.includes(tick)) expected.set(tick, frame);
  }

  const frames = new ReplayFrames();
  let playback = new Playback();
  const input = { recording: r, take: (ms: number) => r.take(ms).map(a => ({ ...a, kind: "recorded" as const })) };
  const pose = (f: Frame) => [f.id, f.drawX!, f.drawY!, f.drawRotation!, f.walk].map(field => field.subarray(0, f.count));
  for (const tick of targets) {
    r.seek(tick * TICK_MS);
    for (let i = 0; i < 10 && r.seeking; i++) {
      await turn();
      playback = frames.take(input, 0, playback, () => 0).playback;
      frames.sample(playback, r.time, r.seeking);
    }
    expect(frames.landed).toBe(true);
    expect(frames.frame.tick).toBe(Math.floor(tick));
    const drawn = expected.get(tick)!;
    expect(pose(frames.frame)).toEqual(pose(drawn));
    expect(Buffer.from(frames.frame.trails.buffer).equals(Buffer.from(drawn.trails.buffer)), `trails at tick ${tick}`).toBe(true);
  }
  expect(r.stats.peakBufferedMessages).toBe(4 * RECORDING_AHEAD);
});

it("spends only the remaining frame budget on whole batches and lands once, even at a prefetched EOF", async () => {
  const data = packMessages(Array.from({ length: 87 }, (_, i) => encodeMessage({
    ...first, tick: first.tick + i, full: i === 0 ? first.full : null, events: [],
  })));
  const r = open(async () => first.tick + 86, async () => new Response(new Uint8Array(data)));
  const frames = new ReplayFrames();
  let playback = new Playback();
  const input = { recording: r, take: (ms: number) => r.take(ms).map(a => ({ ...a, kind: "recorded" as const })) };
  const step = (measure = () => 0) => {
    playback = frames.take(input, 0, playback, measure).playback;
    frames.sample(playback, r.time, r.seeking);
  };
  await r.first;
  await vi.waitFor(() => expect(r.duration).toBe(8600));
  step();
  const held = frames.frame;
  r.seek(8600);
  await turn();
  step();
  expect(playback.newestTick).toBe(first.tick + 19);
  // Probe the hidden buffer, not the held picture. Without a queued successor
  // the last tick still needs trails in case the download ends here.
  const probe = new Frame();
  playback.sample(r.time, probe);
  expect(probe.tick).toBe(first.tick + 19);
  expect(probe.trails.length).toBeGreaterThan(0);
  await turn();
  expect(r.complete).toBe(true);
  let clock = 0;
  // Tick 40 is already queued on the way to 86. No tick of this hidden batch
  // can supply the landing trails, even though the clock stops us at 39.
  step(() => clock += 20);
  playback.sample(r.time, probe);
  expect(probe.tick).toBe(first.tick + 39);
  expect(probe.trails.length).toBe(0);
  expect(playback.newestTick).toBe(first.tick + 39);
  expect(r.seeking).toBe(true);
  expect(frames.frame).toBe(held);
  expect(frames.frame.tick).toBe(first.tick);
  expect(frames.landed).toBe(false);
  step(); // Two batches fit this time; the seven remaining messages are the final partial batch.
  expect(playback.newestTick).toBe(first.tick + 79);
  expect(frames.frame).toBe(held);
  step();
  expect(frames.frame.tick).toBe(first.tick + 86);
  expect(frames.landed).toBe(true);
  expect(r.seeking).toBe(false);
  step();
  expect(frames.landed).toBe(false);
});
