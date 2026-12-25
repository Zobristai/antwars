// Simulator tuning harness. Run from anywhere (see docs/tuning-harness.md):
//   node --disable-sigusr1 <checkout>/scripts/tuning/harness.ts <command> [options]     (npm run tune -- <command> …)
// Commands: regen, exact, time, noise, score, profile, test. Every command reads and writes the shared store given by
// --store <dir> or the ANTWARS_TUNING_STORE environment variable; nothing is written inside the checkout.
// score is the evaluator of a hill climb: it prints one line, NANOCLIMB_SCORE=<number>, or fails and prints nothing.
// A tree whose speed or exactness is judged runs only in a separate, locked-down process (isolate.ts); this process
// holds the clock, the references and the verdict and never imports it.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { overlay, readCandidate, refuseOverlap } from "./candidate.ts";
import { endWithHarness, networkBlocked, networkNote, pairedRound, playExact, productionFlags, Rejected, STREAMS, timedDigest, type Digests, type Play, type Scenario, type TimedPlay } from "./isolate.ts";
import { participantArgs, participate } from "./noise.ts";
import { HARNESS_OPTIONS } from "./options.ts";
import { functionTimes, type CpuProfile } from "./profile.ts";
import { falseGains, median, noiseBar, repetitionsFor, roundGain, scoreOf, timingProblem, type SegmentTimes } from "./stats.ts";
import { openSet, openStore, storeWrite, writeSet, type SetFiles } from "./store.ts";
import { materialise, privateDir, resolveCommit, type PatchInput, type Tree } from "./trees.ts";
import type { Grown, GrowJob, GrownWindow, ProfileJob, SeedsJob } from "./worker.ts";
import { matchesOf, matchScenario, resolveSet, WORKLOAD, type ScenarioSpec, type SetName, type WorkloadSpec } from "./workload.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
/** The scoped simulator tests: simulation goldens, advance/step agreement, grid, combat, four colonies, flyers, and every replay/recording test. */
export const SCOPED_TESTS = ["test/sim/golden.test.ts", "test/sim/advance.test.ts", "test/sim/grid-tracker.test.ts", "test/sim/combat.test.ts",
  "test/sim/four-colony.test.ts", "test/sim/flyer-replay.test.ts",
  "test/replays/recording-goldens.test.ts", "test/replays/recording.test.ts", "test/replays/pre-compression-replays.test.ts",
  "test/replays/corrected-recordings.test.ts", "test/replays/recordings-across-change.test.ts"];
/** With 6 rounds, a base timed against itself came out as much as 3.4% from zero on a busy machine. */
export const DEFAULT_ROUNDS = 24;

const { positionals, values: o } = parseArgs({ allowPositionals: true, options: HARNESS_OPTIONS });
const command = positionals[0];
// SIGUSR1 opens Node's debugger, which would let a process of the same user run code in this one.
if (!process.execArgv.includes("--disable-sigusr1")) throw new Error("start the harness with node --disable-sigusr1 (npm run tune does)");
const storeArg = o.store ?? process.env.ANTWARS_TUNING_STORE;
if (storeArg === undefined) throw new Error("give the shared store with --store <dir> or ANTWARS_TUNING_STORE");
// Refused before any read or write unless this user owns it and nobody else can write to it (see store.ts).
const STORE = openStore(resolve(storeArg));
const int = (v: string | undefined, fallback: number, name: string): number => {
  const n = v === undefined ? fallback : Number(v);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`--${name} must be a whole number`);
  return n;
};
const required = (v: string | undefined, name: string): string => { if (v === undefined) throw new Error(`--${name} is required`); return v; };
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");
const host = () => ({ cpus: cpus().length, cpuModel: cpus()[0]?.model ?? null, loadavg: loadavg() });
/** A path in this process's private working directory. */
let work: string | undefined;
const privatePath = (name: string) => join(work ??= privateDir(), name);
function writeRun(kind: string, report: unknown): string {
  const file = join(STORE, "runs", `${kind}-${stamp()}-${randomUUID().slice(0, 8)}.json`);
  storeWrite(STORE, file, JSON.stringify(report, null, 2));
  return file;
}

// ---- trees --------------------------------------------------------------------------------------------------------
function candidatePatch(): PatchInput | undefined {
  if (o.patch === undefined) { if (o["patch-sha256"] !== undefined) throw new Error("--patch-sha256 needs --patch"); return undefined; }
  return { path: o.patch, sha256: required(o["patch-sha256"], "patch-sha256") };
}
const describeTree = (t: Tree) => ({ commit: t.commit, patchDigest: t.patchDigest });
interface Candidate { readonly tree: Tree; readonly describe: object }
/** A climb's candidate: the editable files of a working copy over the base commit (candidate.ts). */
function candidateFromDir(base: string, dir: string): Candidate {
  refuseOverlap(dir, [ROOT, STORE]);
  const files = readCandidate(dir), tree = materialise(ROOT, base);
  // Checked against the base's own files, so nothing in the candidate can widen the check.
  const { changed, digest } = overlay(tree, files);
  return { tree, describe: { base: tree.commit, editableFilesSha256: digest, changed } };
}
/** The tree to judge: --candidate-dir, or --candidate with an optional patch. */
function candidate(base: string): Candidate {
  if (o["candidate-dir"] !== undefined) {
    if (o.candidate !== undefined || o.patch !== undefined) throw new Error("give --candidate-dir or --candidate, not both");
    return candidateFromDir(base, o["candidate-dir"]);
  }
  const tree = materialise(ROOT, required(o.candidate, "candidate"), candidatePatch());
  return { tree, describe: describeTree(tree) };
}

// ---- workload sets ------------------------------------------------------------------------------------------------
type Path = "advance" | "step";
const PATHS: readonly Path[] = ["advance", "step"];
interface Window extends GrownWindow { readonly timedSha256: string | null }
interface SetScenario extends Omit<Grown, "windows"> { readonly id: string; readonly source: ScenarioSpec["source"]; readonly windows: readonly Window[]; readonly whole: boolean }
interface SetContents { readonly commit: string; readonly set: SetName; readonly createdAt: string; readonly scenarios: readonly SetScenario[] }
interface OpenSet { readonly files: SetFiles<SetContents>; readonly scenarios: readonly SetScenario[] }
const setDir = (commit: string, set: SetName) => join(STORE, "sets", commit, set);
const stateName = (id: string, tick: number) => `states/${id}/${tick}.json`;
const referenceName = (id: string, w: { startTick: number; ticks: number } | null, path: Path) => `references/${id}/${w === null ? "whole" : `${w.startTick}-${w.ticks}`}-${path}.json`;

function openWorkload(commit: string, set: SetName): OpenSet {
  const files = openSet<SetContents>(STORE, setDir(commit, set), required(o["reference-sha256"], "reference-sha256").toLowerCase());
  if (files.contents.commit !== commit || files.contents.set !== set) throw new Error("the stored set is for another commit or purpose");
  const ids = o.scenarios?.split(","), scenarios = files.contents.scenarios.filter(s => ids === undefined || ids.includes(s.id));
  if (ids !== undefined && scenarios.length !== ids.length) throw new Error(`unknown scenario in --scenarios; known: ${files.contents.scenarios.map(s => s.id).join(", ")}`);
  return { files, scenarios };
}
function playOf(files: SetFiles<SetContents>, id: string, w: { startTick: number; ticks: number } | null): Play {
  const scenario = JSON.parse(files.read(`scenarios/${id}.json`).toString("utf8")) as Scenario;
  return { scenario, startTick: w?.startTick ?? 0, ticks: w?.ticks ?? null, state: w === null || w.startTick === 0 ? null : files.read(stateName(id, w.startTick)) };
}
/** What every report says about each window it used. */
const describeWindows = (scenarios: readonly SetScenario[]) => scenarios.flatMap(s => s.windows.map(w => ({ scenario: s.id, map: s.map, seed: s.seed, colonies: s.colonies, seats: s.seats,
  fromTick: w.startTick, exactTicks: w.ticks, timedTicks: w.timed, weight: w.weight, ...(w.warmup ? { warmup: true } : {}), ...w.population })));

async function pool<T>(jobs: readonly (() => Promise<T>)[], width: number): Promise<T[]> {
  const results: T[] = Array.from({ length: jobs.length });
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(width, jobs.length)) }, async () => {
    while (next < jobs.length) { const i = next++; results[i] = await jobs[i]!(); }
  }));
  return results;
}
const defaultJobs = () => int(o.jobs, Math.max(1, cpus().length - 1), "jobs");

/** Run a trusted worker.ts job on a tree and return the JSON it prints. */
function runWorker<T>(tree: Tree, job: GrowJob | ProfileJob | SeedsJob): Promise<T> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [...productionFlags(tree), "--max-old-space-size=8192", "--import", join(tree.dir, "src", "ts-resolve.mjs"), join(ROOT, "scripts", "tuning", "worker.ts"), JSON.stringify(job)],
      { cwd: ROOT, env: { ...process.env, NODE_OPTIONS: "" }, stdio: ["ignore", "pipe", "pipe"] });
    endWithHarness(child);
    let out = "", err = "";
    child.on("error", fail);
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { err += d; });
    child.on("close", code => { if (code === 0) done(JSON.parse(out) as T); else fail(new Error(`worker failed (${tree.key}): ${err.slice(-2000)}`)); });
  });
}

// ---- exactness and timing -----------------------------------------------------------------------------------------
interface ExactJob { readonly id: string; readonly window: Window | null; readonly path: Path }
/** Play every window (and whole match the set has) on the candidate, and compare each stream after each tick. */
async function exactRuns(tree: Tree, w: OpenSet, paths: readonly Path[], stopAtFirst: boolean) {
  const jobs: ExactJob[] = w.scenarios.flatMap(s => paths.flatMap(path => [...s.windows.map(window => ({ id: s.id, window, path })), ...(s.whole ? [{ id: s.id, window: null, path }] : [])]));
  // The longest first, so the last ones to finish are short.
  const length = (j: ExactJob) => j.window?.ticks ?? Infinity;
  jobs.sort((a, b) => length(b) - length(a) || 0);
  let stopped = false;
  const results = await pool(jobs.map(j => async () => {
    if (stopped) return null;
    const reference = JSON.parse(w.files.read(referenceName(j.id, j.window, j.path)).toString("utf8")) as Digests;
    const run = { scenario: j.id, path: j.path, fromTick: j.window?.startTick ?? 0, ticks: reference.ticks };
    try {
      await playExact(tree, "candidate", playOf(w.files, j.id, j.window), j.path, reference, j.window === null ? 6 * 3_600_000 : undefined);
      return { ...run, match: true };
    } catch (error) {
      if (!(error instanceof Rejected)) throw error;
      stopped = stopAtFirst;
      return { ...run, match: false, difference: error.message };
    }
  }), defaultJobs());
  return results.filter(r => r !== null);
}

interface Timing { readonly rounds: number; readonly roundGains: readonly number[]; readonly medianPairedGain: number; readonly windows: readonly { readonly window: string; readonly medianGain: number }[]; readonly wallMs: number }
/** The timed windows of a set, with what each reply must hash to, and the untimed warm-up. */
function timedPlays(w: OpenSet): { warmup: TimedPlay; windows: readonly (TimedPlay & { weight: number })[] } {
  const all = w.scenarios.flatMap(s => s.windows.filter(x => x.timed > 0).map(x => ({ name: `${s.id}@${x.startTick}`, weight: x.weight, warm: x.warmup === true,
    sha256: x.timedSha256!, play: playOf(w.files, s.id, { startTick: x.startTick, ticks: x.timed }) })));
  const windows = all.filter(x => !x.warm);
  if (windows.length === 0) throw new Error("nothing to time in these scenarios");
  // A set without a warm-up window of its own warms up on its first one, which it then times again.
  return { warmup: all.find(x => x.warm) ?? windows[0]!, windows };
}
async function pairedTiming(reference: Tree, cand: Tree, plays: ReturnType<typeof timedPlays>, rounds: number, label: string): Promise<Timing> {
  const { warmup, windows } = plays, weights = windows.map(x => x.weight), done: SegmentTimes[][] = [], t0 = Date.now();
  if (rounds < 1) throw new Error("--rounds must be at least 1");
  for (let r = 0; r < rounds; r++) {
    done.push(await pairedRound(reference, cand, warmup, windows, r));
    console.error(`${label} round ${r + 1}/${rounds}: paired gain ${(roundGain(done.at(-1)!, weights) * 100).toFixed(2)}%`);
  }
  const problem = timingProblem(done);
  if (problem !== null) throw new Rejected(`these timings cannot be scored: ${problem}`);
  const gains = done.map(times => roundGain(times, weights)), per = (i: number, side: "referenceMs" | "candidateMs") => median(done.map(r => r[i]![side])) / windows[i]!.play.ticks!;
  return { rounds, roundGains: gains, medianPairedGain: median(gains), wallMs: Date.now() - t0,
    windows: windows.map((x, i) => ({ window: x.name, weight: x.weight, ticks: x.play.ticks, referenceMsPerTick: per(i, "referenceMs"), candidateMsPerTick: per(i, "candidateMs"),
      medianGain: 1 - median(done.map(r => r[i]!.candidateMs / r[i]!.referenceMs)) })) };
}

// ---- noise check --------------------------------------------------------------------------------------------------
async function noise(): Promise<void> {
  const base = materialise(ROOT, required(o.base, "base")), plays = timedPlays(openWorkload(base.commit, "scored"));
  const session = required(o.session, "session"), me = required(o.participant, "participant"), expect = int(o.expect, 1, "expect");
  const waitMs = int(o.wait, 600, "wait") * 1000, finishMs = int(o["finish-wait"], 172_800, "finish-wait") * 1000, rounds = int(o.rounds, DEFAULT_ROUNDS, "rounds");
  let admittedCount = 0;
  const timings: Timing[] = [], before = host();
  const outcome = await participate({ root: STORE, dir: join(STORE, "noise", session), me, expect, waitMs, finishMs,
    prepare: list => { admittedCount = list.length; },
    measure: async () => {
      const repetitions = repetitionsFor(admittedCount);
      for (let i = 0; i < repetitions; i++) timings.push(await pairedTiming(base, base, plays, rounds, `noise ${me} repetition ${i + 1}/${repetitions}`));
      return { participant: me, medians: timings.map(t => t.medianPairedGain) };
    },
    // The same work as a measured round, repeated until every participant has finished.
    load: async signal => { await pairedRound(base, base, plays.warmup, plays.windows, 0, signal); },
  });
  if ("refused" in outcome) { print({ session, participant: me, ...outcome }); process.exitCode = 1; return; }
  const all = outcome.results as { participant: string; medians: number[] }[], verdict = noiseBar(all.flatMap(r => r.medians));
  const report = { session, participant: me, base: describeTree(base), host: { before, after: host() }, admitted: outcome.admitted, expected: expect, waitedS: outcome.waitedMs / 1000,
    repetitionsPerParticipant: timings.length, rounds, participantMedians: Object.fromEntries(all.map(r => [r.participant, r.medians])), ...verdict,
    falseGains: falseGains(timings.flatMap(t => t.roundGains), rounds, verdict.bar), roundGains: timings.map(t => t.roundGains), wallMs: timings.map(t => t.wallMs), windows: timings[0]!.windows, heldLoadAfterFinishS: outcome.heldLoadMs / 1000 };
  writeRun(`noise-${session}-${me}`, report);
  print(report);
}

// ---- regen --------------------------------------------------------------------------------------------------------
function readSpec(): WorkloadSpec { return o.spec === undefined ? WORKLOAD : JSON.parse(readFileSync(o.spec, "utf8")) as WorkloadSpec; }
/** The public record file of a match, in --matches. */
function recordFile(match: string): string {
  const file = join(required(o.matches, "matches"), `${match}.json`);
  if (!existsSync(file)) throw new Error(`no record file for ${matchScenario(match, 0).id}: download https://antwars.ai/matches/<match id> to <match id>.json in --matches`);
  return file;
}
/** Play each scenario once at the base commit, save its windows, and record what every later play must reproduce. */
async function regenSet(trusted: Tree, isolated: Tree, set: SetName, specs: readonly ScenarioSpec[], step: number): Promise<object> {
  const files = writeSet(STORE, setDir(trusted.commit, set)), t0 = Date.now(), width = defaultJobs();
  const grown = await pool(specs.map(spec => async () => {
    const out = privatePath(`grown-${randomUUID()}`), record = spec.source.kind === "match" ? recordFile(spec.source.match) : undefined;
    const g = await runWorker<Grown>(trusted, { mode: "grow", tree: trusted.dir, spec, step, out, ...(record === undefined ? {} : { record }) });
    console.error(`${set}: played ${spec.id} to tick ${g.playedTicks} (${Math.round((Date.now() - t0) / 1000)} s)`);
    return { spec, out, g };
  }), width);
  const jobs: (() => Promise<void>)[] = [], timed = new Map<string, string>();
  for (const { spec, out, g } of grown) {
    const scenarioBytes = readFileSync(join(out, "scenario.json")), scenario = JSON.parse(scenarioBytes.toString("utf8")) as Scenario;
    files.write(`scenarios/${spec.id}.json`, scenarioBytes);
    for (const w of g.windows) {
      const state = w.startTick === 0 ? null : readFileSync(join(out, `${w.startTick}.json`));
      if (state !== null) files.write(stateName(spec.id, w.startTick), state);
      for (const path of PATHS) jobs.push(async () => {
        const played = await playExact(isolated, "base", { scenario, startTick: w.startTick, state, ticks: w.ticks }, path);
        // The isolated play must end exactly where the trusted one, checked against the uninterrupted match, did.
        if (played.ticks !== w.ticks || played.streams.state.at(-1) !== w.endStateSha256.slice(0, 32)) throw new Error(`${spec.id} plays differently in the isolated process from tick ${w.startTick}`);
        files.write(referenceName(spec.id, w, path), JSON.stringify(played));
      });
      if (w.timed > 0) jobs.push(async () => { timed.set(`${spec.id}@${w.startTick}`, await timedDigest(isolated, { scenario, startTick: w.startTick, state, ticks: w.timed })); });
    }
    // Whole matches on both tick paths are for the final check of a climb's winner only.
    if (set === "held-out" && spec.source.kind === "match") for (const path of PATHS) jobs.push(async () => {
      files.write(referenceName(spec.id, null, path), JSON.stringify(await playExact(isolated, "base", { scenario, startTick: 0, state: null, ticks: null }, path, undefined, 6 * 3_600_000)));
    });
  }
  await pool(jobs, width);
  const scenarios = grown.map(({ spec, g }): SetScenario => ({ id: spec.id, source: spec.source, ...g, whole: set === "held-out" && spec.source.kind === "match",
    windows: g.windows.map(w => ({ ...w, timedSha256: timed.get(`${spec.id}@${w.startTick}`) ?? null })) }));
  const sha256 = files.finish({ commit: trusted.commit, set, createdAt: new Date().toISOString(), scenarios } satisfies SetContents);
  return { referenceSha256: sha256, folder: setDir(trusted.commit, set), windows: describeWindows(scenarios), wallMs: Date.now() - t0 };
}

// ---- score --------------------------------------------------------------------------------------------------------
/**
 * What is scored, one short line per window, with what this candidate did there. It goes to standard error just before
 * the score, so a climb's agent reads it beside the number. NanoClimb shows an agent only the last 1,200 characters.
 */
function scoredSummary(w: OpenSet, timing: Timing): string {
  const gains = new Map(timing.windows.map(x => [x.window, x.medianGain])), percent = (x: number) => `${(x * 100).toFixed(1)}%`;
  const lines = w.scenarios.flatMap(s => s.windows.filter(x => x.weight > 0).map(x =>
    `${percent(x.weight)} ${s.id}@${x.startTick}: ${s.map}, ${s.colonies} colonies, ${x.population.ants} ants${x.population.airborne > 0 ? `, ${x.population.airborne} flying` : ""}, ${x.timed} ticks; gain ${percent(gains.get(`${s.id}@${x.startTick}`)!)}`));
  return `scored windows (weight, window, gain on the base):\n${lines.join("\n")}`;
}
/** The hill climb's evaluator. Only its last line writes to standard output. */
async function score(): Promise<void> {
  const report: Record<string, unknown> = { startedAt: new Date().toISOString(), reference: null, candidate: null, host: host() }, network = networkNote(networkBlocked());
  report.network = network;
  try {
    for (const name of ["held-out", "scenarios", "paths", "patch", "candidate"] as const) if (o[name] !== undefined) throw new Error(`score takes no --${name}`);
    const bar = Number(required(o["noise-bar"], "noise-bar")), dir = required(o["candidate-dir"], "candidate-dir");
    scoreOf(0, bar);
    const base = materialise(ROOT, required(o.reference, "reference")), w = openWorkload(base.commit, "scored");
    Object.assign(report, { reference: { commit: base.commit, referenceSha256: w.files.sha256 }, noiseBar: bar, horizon: "windows from saved states and from tick 0, not whole matches",
      seeds: w.scenarios.map(s => `${s.map}:${s.seed}`), windows: describeWindows(w.scenarios) });
    const { tree, describe } = candidateFromDir(base.commit, dir);
    report.candidate = describe;
    const t0 = Date.now(), exact = await exactRuns(tree, w, PATHS, true), different = exact.find(r => !r.match);
    Object.assign(report, { exact, exactWallMs: Date.now() - t0 });
    if (different !== undefined) throw new Rejected(different.difference!);
    const timing = await pairedTiming(base, tree, timedPlays(w), int(o.rounds, DEFAULT_ROUNDS, "rounds"), "score"), value = scoreOf(timing.medianPairedGain, bar);
    Object.assign(report, { timing, score: value, hostAfter: host() });
    console.error(`${network}\nreport: ${writeRun("score", report)}\n${scoredSummary(w, timing)}`);
    console.log(`NANOCLIMB_SCORE=${value}`);
  } catch (error) {
    report.failed = (error as Error).message;
    console.error(`${network}\nno score: ${report.failed as string}\nreport: ${writeRun("score", report)}`);
    process.exitCode = 1;
  }
}

// ---- commands -----------------------------------------------------------------------------------------------------
async function main(): Promise<void> {
  switch (command) {
    case "regen": {
      // Everything is played afresh; nothing already in the store is reused.
      const spec = readSpec(), trusted = materialise(ROOT, required(o.commit, "commit"), undefined, true), isolated = materialise(ROOT, trusted.commit);
      const heldOutMatches = o["held-out-matches"]?.split(",") ?? [], sets: Record<string, unknown> = {}, wanted = (s: { id: string }) => o.scenarios === undefined || o.scenarios.split(",").includes(s.id);
      // Read first, so that no held-out scenario is played with a seed the scored set uses.
      const matches = [...matchesOf(spec.scored), ...heldOutMatches], heldOut = [...spec.heldOut, ...heldOutMatches.map(m => matchScenario(m, 0))].some(wanted);
      const seeds = heldOut && matches.length > 0 ? await runWorker<number[]>(trusted, { mode: "seeds", tree: trusted.dir, records: matches.map(m => ({ id: matchScenario(m, 0).id, file: recordFile(m) })) }) : [];
      for (const set of heldOut ? ["scored", "held-out"] as const : ["scored"] as const) {
        const specs = resolveSet(spec, set, heldOutMatches, new Map(matches.map((m, i) => [m, seeds[i]!]))).filter(wanted);
        if (specs.length > 0) sets[set] = await regenSet(trusted, isolated, set, specs, spec.step);
      }
      print({ commit: trusted.commit, sets });
      return;
    }
    case "exact": {
      const refCommit = resolveCommit(ROOT, required(o.reference, "reference")), set = o["held-out"] === true ? "held-out" : "scored", w = openWorkload(refCommit, set);
      const paths = (o.paths?.split(",") ?? PATHS) as Path[], cand = candidate(refCommit), t0 = Date.now();
      if (paths.some(p => !PATHS.includes(p))) throw new Error(`--paths must be among ${PATHS.join(", ")}`);
      const results = await exactRuns(cand.tree, w, paths, false);
      const report = { reference: { commit: refCommit, set, referenceSha256: w.files.sha256 }, candidate: cand.describe, compares: [...STREAMS],
        normalisation: "none: SHA-256 of each stream's raw bytes after every tick", horizon: w.scenarios.some(s => s.whole) ? "windows, and whole matches where a run starts at tick 0 with the match's full length" : "windows from saved states and from tick 0",
        seeds: w.scenarios.map(s => `${s.map}:${s.seed}`), paths, pass: results.every(r => r.match), wallMs: Date.now() - t0, results };
      if (!report.pass) process.exitCode = 1;
      print({ ...report, file: writeRun("exact", report) });
      return;
    }
    case "time": {
      const ref = materialise(ROOT, required(o.reference, "reference")), set = o["held-out"] === true ? "held-out" : "scored", w = openWorkload(ref.commit, set), cand = candidate(ref.commit);
      const before = host(), timing = await pairedTiming(ref, cand.tree, timedPlays(w), int(o.rounds, DEFAULT_ROUNDS, "rounds"), "time");
      const report = { reference: { ...describeTree(ref), set, referenceSha256: w.files.sha256 }, candidate: cand.describe, host: { before, after: host() },
        gain: "1 − weighted geometric mean of candidate time / reference time, per round", ...timing, workload: describeWindows(w.scenarios) };
      print({ ...report, file: writeRun("time", report) });
      return;
    }
    case "noise": {
      const local = o.local === undefined ? 0 : int(o.local, 0, "local");
      if (local === 0) return noise();
      // Local mode: start `local` participants at once on this host and show the first one's report.
      const session = o.session ?? `local-${stamp()}`;
      const children = Array.from({ length: local }, (_, i) => new Promise<string>((done, fail) => {
        const args = participantArgs(o, "noise", { session, participant: `local-${i + 1}`, expect: local, store: STORE });
        const child = spawn(process.execPath, ["--disable-sigusr1", import.meta.filename, ...args], { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"] });
        let out = "";
        child.stdout.on("data", d => { out += d; });
        child.on("close", code => code === 0 ? done(out) : fail(new Error(`participant local-${i + 1} exited ${code}`)));
      }));
      console.log((await Promise.all(children))[0]);
      return;
    }
    case "score": return score();
    case "profile": {
      const t = materialise(ROOT, required(o.commit, "commit"), candidatePatch()), w = openWorkload(t.commit, "scored");
      const s = w.scenarios.find(x => o.scenario === undefined || x.id === o.scenario);
      if (s === undefined) throw new Error(`unknown --scenario; known: ${w.scenarios.map(x => x.id).join(", ")}`);
      const at = o.at === undefined ? s.windows.find(x => x.weight > 0)?.startTick ?? 0 : int(o.at, 0, "at"), window = s.windows.find(x => x.startTick === at);
      if (window === undefined) throw new Error(`--at must be a window's first tick: ${s.windows.map(x => x.startTick).join(", ")}`);
      const file = join(STORE, "profiles", `${t.key}-${s.id}-${stamp()}.cpuprofile`), out = privatePath(`profile-${randomUUID()}.cpuprofile`);
      const scenario = privatePath(`scenario-${randomUUID()}.json`), state = privatePath(`state-${randomUUID()}.json`);
      writeFileSync(scenario, w.files.read(`scenarios/${s.id}.json`));
      if (at > 0) writeFileSync(state, w.files.read(stateName(s.id, at)));
      const run = await runWorker<object>(t, { mode: "profile", tree: t.dir, scenario, startTick: at, ticks: int(o.ticks, window.ticks, "ticks"), out, ...(at > 0 ? { state } : {}) });
      const profileBytes = readFileSync(out);
      storeWrite(STORE, file, profileBytes);
      const times = functionTimes(JSON.parse(profileBytes.toString("utf8")) as CpuProfile, `${t.dir}/`), top = int(o.top, 30, "top");
      const report = { tree: describeTree(t), scenario: s.id, map: s.map, seed: s.seed, fromTick: at, ...run, profiledMs: times.totalMs, profile: file,
        bySelf: [...times.functions].sort((a, b) => b.selfMs - a.selfMs).slice(0, top), byInclusive: [...times.functions].sort((a, b) => b.inclusiveMs - a.inclusiveMs).slice(0, top) };
      print({ ...report, file: writeRun("profile", report) });
      return;
    }
    case "test": {
      const t = materialise(ROOT, required(o.commit, "commit"), candidatePatch(), true);
      console.error(`scoped simulator tests in ${t.key}: ${SCOPED_TESTS.join(" ")}`);
      const r = spawnSync(join(t.dir, "node_modules", ".bin", "vitest"), ["run", "--maxWorkers=2", ...SCOPED_TESTS], { cwd: t.dir, stdio: "inherit" });
      process.exitCode = r.status ?? 1;
      return;
    }
    default:
      throw new Error("command must be one of: regen, exact, time, noise, score, profile, test (see docs/tuning-harness.md)");
  }
}
await main();
