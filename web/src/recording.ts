/** Incremental packed-recording reader. HTTP gzip decoding belongs to the browser, not this module. */
import { decodeMessage, type StreamMessage } from "../../src/live/format.ts";
import { TICK_MS } from "../../src/live/snapshot.ts";
import type { Arrival } from "./inbox.ts";
import { RENDER_DELAY_MS } from "./buffer.ts";
import { measurementNow } from "./timing.ts";
import { ColonyStoryScan, type ColonyStory } from "./colony-story.ts";
import { ReplayEventScan, type ReplayEvent } from "./replay-events.ts";

export const RECORDING_AHEAD = 20;
/** A seek can have several batches ready, but must still sample at the original 20-message boundaries. */
const SEEK_AHEAD = 4 * RECORDING_AHEAD;
export const MAX_RECORDING_MESSAGE_BYTES = 4 * 1024 * 1024;

/** A recording that cannot be used, however often it is read: trying again would not help. */
export class CorruptRecording extends Error {}
/** A request the server answered with an error status. */
class RecordingRefused extends Error {}
/** A download whose body ended cleanly short of the recording: the connection was cut on the way, so reading the
 * recording again can succeed. */
class RecordingCutShort extends Error {}
const CUT_SHORT = "Recording download ended partway through a message.";

/** Arbitrary network boundaries, including a split u32 prefix; retain only the current chunk and packet. */
export async function* recordingMessages(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<{ message: StreamMessage; bytes: number }> {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  let chunk: Uint8Array = new Uint8Array();
  let offset = 0;
  const read = async (size: number, eofAllowed = false): Promise<Uint8Array | null> => {
    const out = new Uint8Array(size);
    let filled = 0;
    while (filled < size) {
      if (offset === chunk.length) {
        const next = await reader.read();
        if (next.done) {
          if (filled === 0 && eofAllowed) return null;
          // A browser reports most dropped connections as a failed read, but some hops end the body cleanly instead.
          throw new RecordingCutShort(CUT_SHORT);
        }
        chunk = next.value;
        offset = 0;
        continue;
      }
      const count = Math.min(size - filled, chunk.length - offset);
      out.set(chunk.subarray(offset, offset + count), filled);
      offset += count;
      filled += count;
    }
    return out;
  };
  try {
    for (;;) {
      signal?.throwIfAborted();
      const prefix = await read(4, true);
      if (prefix === null) return;
      const length = new DataView(prefix.buffer).getUint32(0, true);
      if (length === 0 || length > MAX_RECORDING_MESSAGE_BYTES) throw new CorruptRecording("Recording message size is invalid.");
      const bytes = (await read(length))!;
      let message: StreamMessage;
      try { message = decodeMessage(bytes); }
      catch (cause: unknown) { throw new CorruptRecording(cause instanceof Error ? cause.message : String(cause)); }
      yield { message, bytes: length + 4 };
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export interface RecordingStats {
  decodedBytes: number;
  messages: number;
  bufferedMessages: number;
  bufferedBytes: number;
  peakBufferedMessages: number;
  peakBufferedBytes: number;
}

export const PLAYBACK_RATES = [0.5, 1, 2, 4] as const;
export type PlaybackRate = typeof PLAYBACK_RATES[number];

export interface Recording {
  readonly first: Promise<StreamMessage>;
  readonly stats: Readonly<RecordingStats>;
  readonly time: number;
  /** EOF or an independently recorded end tick, never an empty queue or the configured time limit. */
  readonly lastTick: number;
  readonly complete: boolean;
  readonly error: Error | null;
  readonly duration: number | null;
  readonly durationError: string | null;
  readonly position: number;
  /** The scrubber stays here while position follows the batches rebuilding playback. */
  readonly seekTarget: number | null;
  readonly rate: PlaybackRate;
  readonly seeking: boolean;
  /** The scrubber's marks (replay-events.ts), from one read of the whole recording; null until that read has
   * finished, and always null without controls. */
  readonly events: readonly ReplayEvent[] | null;
  readonly story: ColonyStory | null;
  /** Changes synchronously on seek; consumers rebuild their derived playback state. */
  readonly generation: number;
  setRate(rate: PlaybackRate): void;
  seek(positionMs: number): void;
  take(realMs: number): Arrival[];
  close(): void;
}

export interface RecordingOptions {
  /** Only explicit replay pages opt in; live stand-ins keep their original stream and clocks. */
  controls?: boolean;
  /** The position handed over by a replay page on a recovery reload. */
  resumeAtMs?: number;
  /** Recorded terminal tick, not setup.matchTicks (which is only the time limit). */
  endTick?: (signal: AbortSignal) => Promise<number | null>;
  /** Applied to every played message in order, once settled; null plays the recording as it is. */
  restate?: Promise<((m: StreamMessage) => StreamMessage) | null>;
  /** Starts the background worker the marks' read runs in (replay-events.worker.ts); null reads them on the page.
   * Defaults to that worker wherever the browser has workers. */
  marksWorker?: (() => MarksWorker) | null;
}

/** The waits before the marks' read is tried again after a failure (a network error, a body that ends short of the
 * recording, or a refused request); after the last it keeps being tried at the last wait, and at once when the browser
 * reports it is back online. */
export const SCAN_RETRY_MS: readonly number[] = [2000, 8000, 30000];
/** The waits before playback reopens a recording whose download failed partway (a dropped connection, a body that ends
 * short of the recording, or a refused or failed reopen), each also ended at once when the browser reports it is back
 * online. Only ticks past the furthest already reached start the waits over; once the last wait's reopen fails too, the
 * failure stands. An abort from the request's own signal, such as a startup timeout, is never a dropped connection: it
 * stands at once. */
export const RESUME_RETRY_MS: readonly number[] = [2000, 8000, 30000];
/** Read on the page (no worker), the marks' read works at most this long between yields, so playback keeps drawing. */
const SCAN_SLICE_MS = 8;
/** At most this many downloaded chunks wait for the marks worker, so a slow phone does not hold the whole download. */
const MARKS_CHUNKS_AHEAD = 4;

/** The marks worker would not load or stopped; later reads run on the page. */
class MarksWorkerFailed extends Error {}

/** The marks of one whole recording and its last tick. */
export interface MarksRead { events: ReplayEvent[]; story: ColonyStory | null; lastTick: number }

/** The page's side of the marks worker: one recording's bytes in, its marks out. */
export type MarksRequest = { kind: "start"; firstTick: number | null } | { kind: "chunk"; bytes: Uint8Array } | { kind: "end" };
export type MarksReply = { kind: "ack"; through: number | null } | { kind: "done"; read: MarksRead } | { kind: "error"; corrupt: boolean; message: string };
export interface MarksWorker {
  onmessage: ((event: MessageEvent<MarksReply>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(request: MarksRequest, transfer: Transferable[]): void;
  terminate(): void;
}
export interface MarksPort {
  onmessage: ((event: MessageEvent<MarksRequest>) => void) | null;
  postMessage(reply: MarksReply): void;
}

/** Waits `delay`, ending early when the browser reports it is back online or `signal` aborts. */
function retryWait(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>(resolve => {
    const wake = () => {
      clearTimeout(timer);
      globalThis.removeEventListener?.("online", wake);
      signal.removeEventListener("abort", wake);
      resolve();
    };
    const timer = setTimeout(wake, delay);
    globalThis.addEventListener?.("online", wake, { signal });
    signal.addEventListener("abort", wake, { once: true });
  });
}

const defaultMarksWorker = typeof Worker === "function"
  ? () => new Worker(new URL("./replay-events.worker.ts", import.meta.url), { type: "module" }) as unknown as MarksWorker
  : null;

/** Report each validated tick; on the page the callback can also yield to let playback draw. */
export async function readMarks(messages: AsyncIterable<{ message: StreamMessage }>, firstTick: number | null, progress?: (tick: number) => Promise<void> | void): Promise<MarksRead> {
  const scan = new ReplayEventScan(), story = new ColonyStoryScan();
  let previous: number | null = null;
  for await (const { message: m } of messages) {
    if (previous === null ? m.full === null || (firstTick !== null && m.tick !== firstTick) : m.full !== null || m.tick !== previous + 1) {
      throw new CorruptRecording("Recording ticks are not continuous.");
    }
    previous = m.tick;
    scan.push(m);
    story.push(m);
    const paused = progress?.(m.tick);
    if (paused) await paused;
  }
  if (previous === null) throw new CorruptRecording("Recording is empty.");
  const events = scan.events();
  return { events, story: story.finish(events), lastTick: previous };
}

/** The marks worker's side: the recording's bytes arrive in chunks, each acknowledged once read. */
export function serveMarks(port: MarksPort): void {
  const chunks: Uint8Array[] = [];
  let ended = false;
  let through: number | null = null;
  let pendingAck = false;
  const acknowledge = () => {
    if (pendingAck) port.postMessage({ kind: "ack", through });
    pendingAck = false;
  };
  let wake: (() => void) | null = null;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      // With no read-ahead, pulling again means the decoder consumed the previous chunk. Report its
      // last continuous tick before waiting for more bytes: the response may stall right here.
      acknowledge();
      while (!chunks.length && !ended) await new Promise<void>(resolve => { wake = resolve; });
      const next = chunks.shift();
      if (!next) { controller.close(); return; }
      pendingAck = true;
      controller.enqueue(next);
    },
  }, { highWaterMark: 0 });
  port.onmessage = ({ data }) => {
    if (data.kind === "start") {
      readMarks(recordingMessages(body), data.firstTick, tick => { through = tick; }).then(
        read => port.postMessage({ kind: "done", read }),
        (cause: unknown) => {
          acknowledge(); // A bad packet can follow valid ticks in the same chunk.
          port.postMessage({ kind: "error", corrupt: cause instanceof CorruptRecording, message: cause instanceof Error ? cause.message : String(cause) });
        });
      return;
    }
    if (data.kind === "chunk") chunks.push(data.bytes);
    else ended = true;
    wake?.();
    wake = null;
  };
}

/** Hands one downloaded recording to a marks worker, a few chunks at a time, and waits for its marks. */
function readMarksInWorker(worker: MarksWorker, body: ReadableStream<Uint8Array>, firstTick: number | null, signal: AbortSignal, progress: (tick: number) => void): Promise<MarksRead> {
  const reader = body.getReader();
  return new Promise<MarksRead>((resolve, reject) => {
    let settled = false;
    let waiting = 0;
    let wake: (() => void) | null = null;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      worker.onmessage = worker.onerror = null;
      worker.terminate();
      signal.removeEventListener("abort", abort);
      void reader.cancel().catch(() => undefined);
      wake?.();
      settle();
    };
    const abort = () => finish(() => reject(new Error("Recording closed.")));
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }) => {
      if (data.kind === "ack") {
        if (data.through != null) progress(data.through);
        waiting--;
        wake?.();
        wake = null;
      } else if (data.kind === "done") finish(() => resolve(data.read));
      else finish(() => reject(data.corrupt ? new CorruptRecording(data.message) : new Error(data.message)));
    };
    worker.onerror = event => finish(() => reject(new MarksWorkerFailed(event.message || "Marks worker failed.")));
    if (signal.aborted) { abort(); return; }
    const send = async () => {
      worker.postMessage({ kind: "start", firstTick }, []);
      for (;;) {
        while (waiting >= MARKS_CHUNKS_AHEAD && !settled) await new Promise<void>(resolve => { wake = resolve; });
        if (settled) return;
        const next = await reader.read();
        if (settled) return;
        if (next.done) { worker.postMessage({ kind: "end" }, []); return; }
        // Transfer, not copy: a chunk sharing its buffer with other bytes is cut out first.
        const bytes = next.value.byteOffset === 0 && next.value.byteLength === next.value.buffer.byteLength ? next.value : next.value.slice();
        waiting++;
        worker.postMessage({ kind: "chunk", bytes }, [bytes.buffer]);
      }
    };
    send().catch((cause: unknown) => finish(() => reject(cause instanceof Error ? cause : new Error(String(cause)))));
  });
}

/** The same bounded scan for replay controls and a finished lobby. Only a replay already knows its first tick. */
export function recordingScanner(workerFactory: RecordingOptions["marksWorker"] = defaultMarksWorker) {
  return async (url: string, request: typeof fetch, signal: AbortSignal, firstTick: number | null = null, progress: (tick: number) => void = () => {}) => {
    const response = await request(url, { signal });
    if (!response.ok || !response.body) throw new Error("Replay duration unavailable; playback can continue.");
    let worker: MarksWorker | null = null;
    try { worker = workerFactory?.() ?? null; }
    catch (cause: unknown) { console.error("antwar: marks worker unavailable; reading marks on the page", cause); workerFactory = null; }
    if (worker) {
      try { return await readMarksInWorker(worker, response.body, firstTick, signal, progress); }
      catch (cause) {
        if (cause instanceof MarksWorkerFailed) {
          console.error("antwar: marks worker failed; reading marks on the page", cause);
          workerFactory = null;
        }
        throw cause;
      }
    }
    let slice = measurementNow();
    return readMarks(recordingMessages(response.body, signal), firstTick, tick => {
      progress(tick);
      // A cached response must also yield to input and rendering.
      if (measurementNow() - slice < SCAN_SLICE_MS) return;
      return new Promise<void>(resolve => setTimeout(resolve, 0)).then(() => { slice = measurementNow(); });
    });
  };
}

/** At most two seconds decoded ahead in play. Long seeks may prefetch several batches before their target. */
export function openRecording(url: string, onError: (error: Error) => void = () => {}, request: typeof fetch = fetch, options: RecordingOptions = {}): Recording {
  let abort = new AbortController();
  const lifetime = new AbortController();
  let resolveFirst!: (message: StreamMessage) => void;
  let rejectFirst!: (error: Error) => void;
  const first = new Promise<StreamMessage>((resolve, reject) => { resolveFirst = resolve; rejectFirst = reject; });
  void first.catch(() => undefined);
  const queue: { m: StreamMessage; at: number; bytes: number }[] = [];
  const stats: RecordingStats = { decodedBytes: 0, messages: 0, bufferedMessages: 0, bufferedBytes: 0, peakBufferedMessages: 0, peakBufferedBytes: 0 };
  let changed: (() => void) | null = null;
  let firstTick: number | null = null;
  let newestTick = -1;
  let endTick: number | null = null;
  // A recorded end, a validated tick in another read or a partial next message can all prove a cut.
  // Unlike endTick this lower bound is not a duration, and survives a seek.
  let minimumEnd = Number.NEGATIVE_INFINITY;
  let retries = 0;
  let done = false;
  let closed = false;
  let error: Error | null = null;
  let durationError: string | null = null;
  let marks: MarksRead | null = null;
  let scanned = false;
  const scan = recordingScanner(options.marksWorker);
  let time = 0;
  let real: number | null = null;
  let deliveredAt = 0;
  let rate: PlaybackRate = 1;
  // Rebuild on the initial download, before the length is known. As on a scrubber seek, a new
  // generation keeps intermediate frames off screen and take() stops at the target or a confirmed end.
  const resume = options.controls ? options.resumeAtMs ?? 0 : 0;
  let seekTo = resume > 0 && Number.isFinite(resume) ? resume + RENDER_DELAY_MS : null;
  let generation = seekTo === null ? 0 : 1;
  const readAhead = () => seekTo !== null && deliveredAt > 0 && seekTo >= SEEK_AHEAD * TICK_MS &&
    (queue.at(-1)?.at ?? deliveredAt) < seekTo ? SEEK_AHEAD : RECORDING_AHEAD;
  const notify = () => { changed?.(); changed = null; };
  const duration = () => firstTick === null || endTick === null ? null : (endTick - firstTick) * TICK_MS;
  let recordedEnd: Promise<number | null> | null = null;
  /** The end tick recorded beside the recording, asked for once; null where there is none or it cannot be read. */
  const readRecordedEnd = () => recordedEnd ??= Promise.resolve().then(() => options.endTick?.(lifetime.signal) ?? null).then(
    known => known !== null && Number.isSafeInteger(known) && known >= firstTick! ? known : null, () => null);
  // A clean playback EOF finishes immediately. The first read to prove there is more reopens playback;
  // later ticks only raise the lower bound, even if that read stalls or fails instead of reaching EOF.
  const noteProgress = (tick: number) => {
    if (closed || tick <= minimumEnd) return;
    minimumEnd = tick;
    if (endTick !== null && tick > endTick) endTick = null;
    if (!done || tick <= newestTick) return;
    done = false;
    // At EOF the clock runs on for the result card. Discard time spent beyond the last displayed frame.
    time = Math.min(time, (newestTick - firstTick!) * TICK_MS + RENDER_DELAY_MS);
    void pump(generation, abort.signal, new RecordingCutShort(CUT_SHORT));
  };
  const noteEnd = (tick: number) => {
    if (tick < minimumEnd || tick < newestTick) return;
    endTick = tick;
    noteProgress(tick);
  };
  // Duration discovery retains no messages or boards. Missing/private/legacy history
  // falls back to a cancellable streaming scan, independent of playback backpressure.
  const discoverEnd = async () => {
    try {
      const known = await readRecordedEnd();
      if (closed || endTick !== null) return;
      if (known !== null) {
        noteEnd(known);
        return;
      }
      const response = await request(url, { signal: lifetime.signal });
      if (!response.ok || !response.body) throw new Error("Replay duration unavailable; playback can continue.");
      let previous: number | null = null;
      let count = 0;
      for await (const { message: m } of recordingMessages(response.body, lifetime.signal)) {
        if (closed) return;
        if (previous === null ? m.full === null || m.tick !== firstTick : m.full !== null || m.tick !== previous + 1) {
          throw new Error("Recording ticks are not continuous.");
        }
        previous = m.tick;
        noteProgress(m.tick);
        // A cached response must also yield to input and rendering.
        if (++count % 100 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
      if (previous === null) throw new Error("Recording is empty.");
      if (!closed) noteEnd(previous);
    } catch (cause) {
      if (!closed) durationError = cause instanceof Error ? cause.message : String(cause);
    }
  };
  // One read of the whole recording, beside playback, for the scrubber's marks. It starts once the end is settled, so
  // the slider is usable when it would be without marks; where the end could not be settled, it settles it. It retains
  // no messages or boards, only marks and counts. The page downloads it, and a background worker decodes and reads it, so
  // playback keeps the page's time; without a worker it is read on the page, yielding every SCAN_SLICE_MS of work.
  // A failed read is tried again after SCAN_RETRY_MS for as long as the replay is open; a corrupt recording is not, and
  // leaves the marks absent.
  const scanWhole = async (attempt = 0): Promise<void> => {
    try {
      const read = await scan(url, request, lifetime.signal, firstTick!, noteProgress);
      if (closed) return;
      if (read.lastTick < newestTick) return retryScan(attempt);
      noteEnd(read.lastTick);
      durationError = null;
      marks = read;
    } catch (cause) {
      if (closed) return;
      if (endTick === null) durationError = cause instanceof Error ? cause.message : String(cause);
      if (cause instanceof CorruptRecording) return;
      return retryScan(attempt);
    }
  };
  const retryScan = async (attempt: number): Promise<void> => {
    await retryWait(SCAN_RETRY_MS[Math.min(attempt, SCAN_RETRY_MS.length - 1)]!, lifetime.signal);
    if (!closed) await scanWhole(attempt + 1);
  };
  const startScan = () => {
    if (scanned || closed || !options.controls) return;
    scanned = true;
    void scanWhole();
  };
  // One download of the recording from its first byte, queueing every tick past the newest already queued. `began` marks
  // a response that has started streaming, so a later failure is a dropped download rather than a refused one; `reopen`
  // marks a download reopened after one that was cut or dropped.
  const download = async (version: number, signal: AbortSignal, began: () => void, reopen: boolean) => {
    const response = await request(url, { signal });
    if (closed || version !== generation) { await response.body?.cancel(); return; }
    if (!response.ok) throw new RecordingRefused(response.status === 404 ? "This recording was not found (HTTP 404)." : `Recording unavailable (HTTP ${response.status}).`);
    if (!response.body) throw new Error("This browser cannot stream the recording.");
    began();
    const messages = recordingMessages(response.body, signal);
    let previous: number | null = null;
    try {
      const restate = await options.restate;
      for (;;) {
        // Start with one batch as usual. Once playback is draining a long seek, allow extra
        // batches, but never read further past the target than ordinary playback would.
        while (!closed && version === generation && queue.length >= readAhead()) {
          await new Promise<void>((resolve) => { changed = resolve; });
        }
        if (closed || version !== generation) return;
        let next: Awaited<ReturnType<typeof messages.next>>;
        try { next = await messages.next(); }
        catch (cause: unknown) {
          if (cause instanceof RecordingCutShort && previous !== null && version === generation) noteProgress(previous + 1);
          throw cause;
        }
        if (closed || version !== generation) return;
        if (next.done) {
          // A reopen, or a read of a recording already read, that reads nothing was cut short too.
          if (previous === null) throw firstTick === null && !reopen ? new CorruptRecording("Recording is empty.") : new RecordingCutShort(CUT_SHORT);
          // Some hops end a cut response cleanly. Check the evidence already available, never wait for it.
          if (previous < newestTick || previous < minimumEnd) throw new RecordingCutShort(CUT_SHORT);
          done = true;
          minimumEnd = newestTick;
          // A clean EOF short of the handed-over position might be a cut between packets.
          // Keep seeking until another read confirms this end or proves playback must reopen.
          if (seekTo === null || (newestTick - firstTick!) * TICK_MS + RENDER_DELAY_MS >= seekTo) endTick = newestTick;
          startScan();
          break;
        }
        const { bytes, message } = next.value;
        if (previous === null) {
          if (message.full === null) throw new CorruptRecording("Recording has no opening snapshot.");
          if (firstTick !== null && message.tick !== firstTick) throw new CorruptRecording("Recording opening tick changed.");
          firstTick = message.tick;
        } else if (message.tick !== previous + 1 || message.full !== null) throw new CorruptRecording("Recording ticks are not continuous.");
        previous = message.tick;
        // A download reopened after a drop reads from the first byte again: ticks already queued or played pass by.
        if (message.tick <= newestTick) continue;
        const m = restate ? restate(message) : message;
        newestTick = m.tick;
        noteProgress(newestTick);
        // Playback can disprove a clean end of the marks read too. Retry that scan once in the
        // background, without holding this download or leaving the scrubber at the old end.
        if (marks && newestTick > marks.lastTick) {
          marks = null;
          void retryScan(0);
        }
        retries = 0; // Only a new playback tick resets the waits, not a same-tick EOF or scan progress.
        queue.push({ m, at: (m.tick - firstTick!) * TICK_MS, bytes });
        stats.messages++;
        stats.decodedBytes += bytes;
        stats.bufferedMessages = queue.length;
        stats.bufferedBytes += bytes;
        stats.peakBufferedMessages = Math.max(stats.peakBufferedMessages, queue.length);
        stats.peakBufferedBytes = Math.max(stats.peakBufferedBytes, stats.bufferedBytes);
        if (stats.messages === 1) {
          resolveFirst(m);
          if (m.full?.result) endTick = m.full.result.tick + 1;
          // Asked for once, beside playback, so a short download can be checked against it without waiting on it.
          if (options.endTick) void readRecordedEnd().then(known => {
            if (known === null || closed) return;
            if (endTick === null && !scanned && seekTo === null) noteProgress(known); // Non-seeking playback publishes at backpressure or EOF.
            else noteEnd(known);
          });
        }
        // Short recordings reach EOF without any second request. Discover an end independently only when the
        // normal reader reaches backpressure; the marks' read follows the settled end (or a short recording's EOF).
        if (stats.messages === RECORDING_AHEAD && options.controls && !scanned) {
          if (endTick === null) void discoverEnd().then(startScan);
          else startScan();
        }
      }
    } finally { await messages.return(undefined); }
    if (firstTick === null) throw new CorruptRecording("Recording is empty.");
  };
  // A download that drops after it began streaming is reopened after RESUME_RETRY_MS and resumes past the newest queued
  // tick; a corrupt recording, or a first request that fails or is refused, stands at once, as does the last reopen's.
  // Only a network failure (a fetch or read reports one as a TypeError), a body that ends short of the recording or a
  // refused reopen is tried again: an abort or cancellation from the request's signal reports its reason instead, and
  // stands at once, never reopened with that signal already aborted.
  const pump = async (version: number, signal: AbortSignal, failure?: Error) => {
    let began = failure !== undefined;
    for (;;) {
      if (failure) {
        const dropped = failure instanceof TypeError || failure instanceof RecordingRefused || failure instanceof RecordingCutShort;
        if (!began || !dropped || retries >= RESUME_RETRY_MS.length) {
          error = failure;
          rejectFirst(error);
          onError(error);
          return;
        }
        await retryWait(RESUME_RETRY_MS[retries++]!, signal);
        if (closed || version !== generation) return;
      }
      try {
        await download(version, signal, () => { began = true; }, failure !== undefined);
        return;
      } catch (cause: unknown) {
        if (closed || version !== generation) return;
        failure = cause instanceof Error ? cause : new Error(String(cause));
      }
    }
  };
  void pump(generation, abort.signal);
  return {
    first, stats,
    get time() { return time; },
    get lastTick() { return endTick ?? Number.POSITIVE_INFINITY; },
    get complete() { return done; },
    get error() { return error; },
    get duration() { return duration(); },
    get durationError() { return durationError; },
    get events() { return marks?.events ?? null; },
    get story() { return marks?.story ?? null; },
    get position() { return Math.min(duration() ?? Infinity, Math.max(0, time - RENDER_DELAY_MS)); },
    get seekTarget() { return seekTo === null ? null : seekTo - RENDER_DELAY_MS; },
    get rate() { return rate; },
    get seeking() { return seekTo !== null; },
    get generation() { return generation; },
    setRate(value) {
      if (!(PLAYBACK_RATES as readonly number[]).includes(value)) throw new Error("Unsupported replay speed.");
      rate = value;
      real = null; // Never retroactively scale a suspended frame.
    },
    seek(positionMs) {
      const length = duration();
      if (!options.controls || closed || error || length === null || !Number.isFinite(positionMs)) return;
      generation++;
      abort.abort();
      notify();
      abort = new AbortController();
      queue.length = 0;
      stats.bufferedMessages = stats.bufferedBytes = 0;
      done = false;
      newestTick = firstTick! - 1;
      retries = 0;
      deliveredAt = time = 0;
      real = null;
      seekTo = Math.max(0, Math.min(length, positionMs)) + RENDER_DELAY_MS;
      void pump(generation, abort.signal);
    },
    take(realMs) {
      if (closed || error !== null) return [];
      const elapsed = real === null ? 0 : Math.max(0, Math.min(250, realMs - real)) * rate;
      real = realMs;
      // A later batch must not supply lookahead to this one's body motion, even at EOF.
      const available = queue[Math.min(queue.length, RECORDING_AHEAD) - 1]?.at ?? deliveredAt;
      const lastBatch = done && queue.length <= RECORDING_AHEAD;
      if (seekTo !== null) {
        // A network chunk can end in the middle of a batch. Only the landing or EOF
        // can shorten one; otherwise body lookahead would depend on download speed.
        if (!done && queue.length < RECORDING_AHEAD && available < seekTo) return [];
        // Sampling each batch discards unreachable history; a fresh Playback on
        // generation change removes future story, trails and effect state.
        time = Math.min(seekTo, available + RENDER_DELAY_MS);
      } else if (done) time += elapsed;
      // After a provisional EOF the last frame may already be on screen. Hold there rather than rewinding by
      // the render delay while the reopened download catches up.
      else if (time < available) time = Math.min(time + elapsed, available);
      const out: Arrival[] = [];
      while (out.length < RECORDING_AHEAD && queue.length && queue[0]!.at <= time) {
        const item = queue.shift()!;
        out.push({ m: item.m, at: item.at });
        deliveredAt = item.at;
        stats.bufferedBytes -= item.bytes;
      }
      if (seekTo !== null && (available >= seekTo || (lastBatch && endTick !== null))) {
        time = Math.min(seekTo, available + RENDER_DELAY_MS);
        seekTo = null;
      }
      stats.bufferedMessages = queue.length;
      if (out.length) notify();
      return out;
    },
    close() {
      closed = true;
      abort.abort();
      lifetime.abort();
      queue.length = 0;
      stats.bufferedMessages = stats.bufferedBytes = 0;
      rejectFirst(new Error("Recording closed."));
      notify();
    },
  };
}
