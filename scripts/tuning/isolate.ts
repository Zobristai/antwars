// The trusted side of playing a source tree. The tree's code runs only in a child process (player.ts), which is treated
// as hostile: it is given a saved state and inputs and sends back bytes. Everything that decides a result happens here,
// in the evaluator's own process, which never imports the tree: the clock, the hashes, the comparison with the
// references and the choice of what to time next.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync } from "node:fs";
import { getPriority } from "node:os";
import { join } from "node:path";
import { FRAME, type PlayHeader, type TapeEntry } from "./player.ts";
import { sideOrder, type SegmentTimes } from "./stats.ts";
import type { Tree } from "./trees.ts";

/** Longest a child may take over one request before it is killed, unless the caller sets another. */
export const REQUEST_LIMIT_MS = 120_000;
/** No honest reply frame is near this size. */
const MAX_FRAME_BYTES = 256 * 1024 * 1024;
const PLAYER = "tuning-player.ts";

/** Everything a scenario needs to play from tick 0: written by regen, read by the evaluator, never by a candidate. */
export interface Scenario {
  readonly id: string; readonly seed: number; readonly config: unknown;
  readonly tape: readonly TapeEntry[]; readonly house: readonly (readonly [number, number])[];
}
/** What to play: a scenario from tick 0, or from a saved state, for some ticks (null: to the end of the match). */
export interface Play { readonly scenario: Scenario; readonly startTick: number; readonly state: Buffer | null; readonly ticks: number | null }

/** The candidate broke a rule of the evaluation: a different result, a bad reply, or no reply. Never carries its text. */
export class Rejected extends Error {}

/** The node flags production starts the game server with (the tree's npm start), so timing sees the same heap settings. */
export function productionFlags(tree: Tree): string[] {
  const pkg = JSON.parse(readFileSync(join(tree.dir, "package.json"), "utf8")) as { scripts?: { start?: string } };
  return (pkg.scripts?.start ?? "").split(" ").filter(a => a.startsWith("--max-"));
}

const frame = (body: Uint8Array): Buffer => {
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
};
export function request(play: Play, mode: PlayHeader["mode"], path: PlayHeader["path"]): Buffer {
  const { scenario: s, startTick, state, ticks } = play, last = ticks === null ? Infinity : startTick + ticks;
  const header: PlayHeader = { mode, path, ticks, house: s.house, tape: s.tape.filter(([tick]) => startTick <= tick && tick < last),
    ...(state === null ? { seed: s.seed, config: s.config } : {}) };
  return Buffer.concat([frame(Buffer.from(JSON.stringify(header))), frame(state ?? Buffer.alloc(0))]);
}

const running = new Set<ChildProcess>();
let hooked = false;
/** Kill this child when the harness exits, however it exits, so none plays on after a failure. */
export function endWithHarness(child: ChildProcess): void {
  if (!hooked) { hooked = true; process.on("exit", () => { for (const c of running) c.kill("SIGKILL"); }); }
  running.add(child);
  child.on("close", () => { running.delete(child); });
}

/** One child process playing one tree. Use exchange for each request, in turn, then close. */
export class Player {
  private readonly child: ChildProcess;
  private readonly priority: number;
  private readonly limitMs: number;
  private readonly what: string;
  private chunks: Buffer[] = [];
  private length = 0;
  private onFrame: ((type: number, body: Buffer) => void) | null = null;
  private onEnd: ((at: number) => void) | null = null;
  private onFail: ((error: Error) => void) | null = null;
  private failed: Error | null = null;
  /** What the child wrote to its standard error, cut short: for a report file, never this process's own output. */
  stderr = "";

  constructor(tree: Tree, what: string, limitMs = REQUEST_LIMIT_MS) {
    this.what = what; this.limitMs = limitMs;
    copyFileSync(join(import.meta.dirname, "player.ts"), join(tree.dir, PLAYER));
    // Its own process group: some systems hang up a whole group, this process and its shell included, when a process in
    // it ends while another is frozen (see pause).
    this.child = spawn(process.execPath, [...productionFlags(tree), "--permission", `--allow-fs-read=${tree.dir}/`, "--disable-sigusr1",
      "--import", join(tree.dir, "src", "ts-resolve.mjs"), join(tree.dir, PLAYER)], { cwd: tree.dir, env: {}, stdio: ["pipe", "pipe", "pipe"], detached: true });
    endWithHarness(this.child);
    this.priority = this.child.pid === undefined ? 0 : getPriority(this.child.pid);
    this.child.on("error", () => this.fail("could not be started"));
    this.child.on("close", () => { this.fail("stopped before finishing its reply"); });
    this.child.stdin!.on("error", () => this.fail("stopped reading its requests"));
    this.child.stdout!.on("data", (chunk: Buffer) => this.receive(chunk));
    this.child.stderr!.on("data", (chunk: Buffer) => { if (this.stderr.length < 4000) this.stderr += chunk.toString("utf8").slice(0, 4000); });
  }

  private fail(reason: string): void {
    this.failed ??= new Rejected(`the ${this.what} ${reason}`);
    this.child.kill("SIGKILL");
    this.onFail?.(this.failed);
  }

  private receive(chunk: Buffer): void {
    if (this.failed !== null) return;
    this.chunks.push(chunk); this.length += chunk.length;
    for (;;) {
      if (this.length < 5) return;
      if (this.chunks[0]!.length < 5) this.chunks = [Buffer.concat(this.chunks)];
      const need = 5 + this.chunks[0]!.readUInt32LE(1);
      if (need > MAX_FRAME_BYTES) { this.fail("sent an oversized reply"); return; }
      if (this.length < need) return;
      // The clock stops when the last byte of the reply is here, before any of it is looked at.
      const at = performance.now(), all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
      this.chunks = all.length === need ? [] : [all.subarray(need)]; this.length -= need;
      if (this.onFrame === null) { this.fail("sent a reply nobody asked for"); return; }
      if (all[0] === FRAME.tampered) { this.fail("changed a built-in object, such as JSON or an array method"); return; }
      if (all[0] === FRAME.hidden) { this.fail("returned something other than plain data, which could hide a difference"); return; }
      if (all[0] === FRAME.end) { const done = this.onEnd!; this.onFrame = null; this.onEnd = null; done(at); }
      else { try { this.onFrame(all[0]!, all.subarray(5, need)); } catch (error) { this.failed = error as Error; this.fail(""); return; } }
    }
  }

  /** Send a request and pass on its reply frames; resolves with the milliseconds from sending to the last byte. */
  async exchange(bytes: Buffer, onFrame: (type: number, body: Buffer) => void, limitMs = this.limitMs): Promise<number> {
    let timer: NodeJS.Timeout | undefined, start = 0;
    try {
      const end = await new Promise<number>((done, fail) => {
        if (this.failed !== null) { fail(this.failed); return; }
        this.onFrame = onFrame; this.onEnd = done; this.onFail = fail;
        timer = setTimeout(() => this.fail(`took longer than ${limitMs / 1000} s`), limitMs);
        start = performance.now();
        this.child.stdin!.write(bytes);
      });
      if (this.child.pid !== undefined && getPriority(this.child.pid) !== this.priority) throw new Rejected(`the ${this.what}'s scheduling priority was changed`);
      return end - start;
    } finally { clearTimeout(timer); this.onFail = null; }
  }

  /** Freeze the process while the other side is timed, so nothing it left running can slow the other side. */
  pause(): void { this.child.kill("SIGSTOP"); }
  resume(): void { this.child.kill("SIGCONT"); }
  close(): void { this.failed ??= new Error("closed"); this.child.kill("SIGKILL"); }
}

// ---- exactness --------------------------------------------------------------------------------------------------
/** In the order of their frame types. unshown is what the JSON of the first three cannot show (player.ts). */
export const STREAMS = ["state", "events", "results", "recorded", "unshown"] as const;
/** Per tick, each stream's own SHA-256 (first 128 bits) over its raw bytes; nothing is normalised. */
export interface Digests { readonly ticks: number; readonly streams: Readonly<Record<(typeof STREAMS)[number], readonly string[]>> }
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex").slice(0, 32);

/**
 * Play on one path and hash every stream after every tick. The first entry of state and recorded is the starting
 * state and the opening full message. With a reference, stops at the first difference and says where it was.
 */
export async function playExact(tree: Tree, what: string, play: Play, path: PlayHeader["path"], reference?: Digests, limitMs?: number): Promise<Digests> {
  const player = new Player(tree, what, limitMs), streams: Record<string, string[]> = { state: [], events: [], results: [], recorded: [], unshown: [] };
  try {
    await player.exchange(request(play, "exact", path), (type, body) => {
      const name = STREAMS[type];
      if (name === undefined) throw new Rejected(`the ${what} sent an unknown reply`);
      const hash = digest(body), i = streams[name]!.push(hash) - 1;
      if (reference !== undefined && reference.streams[name][i] !== hash) {
        const tick = play.startTick + i + (name === "events" || name === "results" ? 1 : 0);
        throw new Rejected(`the ${what} differs from the reference: ${play.scenario.id}, ${path} path, tick ${tick}, ${name}`);
      }
    });
    const ticks = streams.state!.length - 1;
    if (reference !== undefined && STREAMS.some(s => streams[s]!.length !== reference.streams[s].length)) {
      throw new Rejected(`the ${what} differs from the reference: ${play.scenario.id}, ${path} path, played ${ticks} ticks, not ${reference.ticks}`);
    }
    return { ticks, streams: streams as unknown as Digests["streams"] };
  } finally { player.close(); }
}

// ---- timing -----------------------------------------------------------------------------------------------------
/** A window to time, and the SHA-256 its reply must have. */
export interface TimedPlay { readonly name: string; readonly play: Play; readonly sha256: string }

/** Play a window as it is timed and hash the whole reply: the end state, and every tick's events and results. */
async function timedReply(player: Player, bytes: Buffer): Promise<{ ms: number; sha256: string }> {
  const replies: Buffer[] = [], ms = await player.exchange(bytes, (type, body) => { replies.push(type === FRAME.timed ? body : Buffer.from("not a timed reply")); });
  return { ms, sha256: createHash("sha256").update(Buffer.concat(replies)).digest("hex") };
}
export async function timedDigest(tree: Tree, play: Play): Promise<string> {
  const player = new Player(tree, "base");
  try { return (await timedReply(player, request(play, "timed", "advance"))).sha256; } finally { player.close(); }
}

/**
 * One paired round. Each side is one fresh process. Both first play the warm-up window, untimed; then each window is
 * timed on one side and straight after on the other, the first side alternating. The side not being timed is frozen.
 * The saved state and the inputs reach a process only as its clock starts, so nothing can be played ahead of time.
 */
export async function pairedRound(reference: Tree, candidate: Tree, warmup: TimedPlay, windows: readonly TimedPlay[], round: number, signal?: AbortSignal): Promise<SegmentTimes[]> {
  const players = { reference: new Player(reference, "base"), candidate: new Player(candidate, "candidate") };
  const stop = () => { players.reference.close(); players.candidate.close(); };
  signal?.addEventListener("abort", stop);
  const run = async (side: "reference" | "candidate", bytes: Buffer, w: TimedPlay): Promise<number> => {
    const { ms, sha256 } = await timedReply(players[side], bytes);
    if (sha256 !== w.sha256) throw new Rejected(`the ${side === "reference" ? "base" : "candidate"} ended a timed run differently from the reference: ${w.name}`);
    return ms;
  };
  try {
    const warm = request(warmup.play, "timed", "advance"), times: SegmentTimes[] = [];
    await Promise.all([run("reference", warm, warmup), run("candidate", warm, warmup)]);
    players.reference.pause(); players.candidate.pause();
    for (const [i, w] of windows.entries()) {
      const bytes = request(w.play, "timed", "advance"), ms = { reference: 0, candidate: 0 };
      for (const side of sideOrder(round + i)) {
        players[side].resume();
        ms[side] = await run(side, bytes, w);
        players[side].pause();
      }
      times.push({ referenceMs: ms.reference, candidateMs: ms.candidate });
    }
    return times;
  } finally { signal?.removeEventListener("abort", stop); stop(); }
}
