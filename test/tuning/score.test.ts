// The hill climb's evaluator: what it accepts from a candidate, when it refuses, and the number it prints.
import { readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EDITABLE, readCandidate, refuseOverlap, sourceProblems } from "../../scripts/tuning/candidate.ts";
import { networkBlocked, networkNote } from "../../scripts/tuning/isolate.ts";
import { roundGain, scoreOf, timingProblem, type SegmentTimes } from "../../scripts/tuning/stats.ts";
import { matchesOf, resolveSet, WORKLOAD } from "../../scripts/tuning/workload.ts";
import { losesAnAnt, makeStore, regen, ROOT, score, setFile, workingCopy, wrapAdvance, type Store } from "./fixtures.ts";

describe("the number", () => {
  const even = (referenceMs: number, candidateMs: number): SegmentTimes => ({ referenceMs, candidateMs });

  it("is the median paired gain in percent, cut towards zero to whole steps of the noise bar", () => {
    expect(scoreOf(0.047, 0.02)).toBe(4);
    expect(scoreOf(0.019, 0.02)).toBe(0);
    expect(Object.is(scoreOf(-0.019, 0.02), 0)).toBe(true);
    expect(scoreOf(-0.05, 0.02)).toBe(-4);
    for (const bar of [0, -1, 0.5, Number.NaN]) expect(() => scoreOf(0.1, bar)).toThrow("noise bar");
    for (const gain of [Number.NaN, Infinity, 1]) expect(() => scoreOf(gain, 0.02)).toThrow("not usable");
  });

  it("refuses times no honest run gives", () => {
    const fair = [even(100, 90), even(50, 50)];
    expect(timingProblem([fair, fair, fair])).toBeNull();
    for (const bad of [Number.NaN, Infinity, 0, -5]) {
      expect(timingProblem([fair, [even(100, bad), even(50, 50)]])).toContain("positive finite");
      expect(timingProblem([fair, [even(bad, 100), even(50, 50)]])).toContain("positive finite");
    }
    expect(timingProblem([[even(100, 9), even(50, 50)]])).toContain("times faster");
    expect(timingProblem([[even(100, 1100), even(50, 50)]])).toContain("times slower");
    expect(timingProblem([fair, fair, [even(400, 360), even(200, 200)]])).toContain("too uneven");
    expect(timingProblem([])).toContain("missing");
    expect(timingProblem([fair, [even(1, 1)]])).toContain("missing");
  });

  it("counts a window by its weight, not by how slow its ticks are", () => {
    // Halving the slow window and leaving the fast one is worth the same as the reverse.
    expect(roundGain([even(5000, 2500), even(10, 10)], [0.5, 0.5])).toBeCloseTo(roundGain([even(5000, 5000), even(10, 5)], [0.5, 0.5]), 12);
  });
});

describe("the workload", () => {
  it("weights add up to one, and real matches carry most of it", () => {
    const weight = (kind: string) => WORKLOAD.scored.filter(s => s.source.kind === kind).flatMap(s => s.windows).reduce((sum, w) => sum + w.weight, 0);
    expect(weight("match") + weight("grown")).toBeCloseTo(1, 12);
    expect(weight("match")).toBeGreaterThan(0.6);
  });

  it("keeps the held-out seeds and matches apart from the scored ones", () => {
    const scored = resolveSet(WORKLOAD, "scored"), matches = matchesOf(scored), other = "2026-01-01T00-00-00-000Z-1";
    // The seeds of real matches are in their records: here 800, 801 and so on, and 850 for the held-out one.
    const matchSeeds = new Map([...matches.map((m, i): [string, number] => [m, 800 + i]), [other, 850]]);
    const seeds = [...scored.flatMap(s => s.source.kind === "grown" ? [s.source.seed as number] : []), ...matchSeeds.values()];
    // A draw that first offers every seed in use: none may be taken, and none twice.
    const offers = [...seeds, 900, 900, 901, 902], held = resolveSet(WORKLOAD, "held-out", [other], matchSeeds, () => offers.shift()!);
    expect(held.flatMap(s => s.source.kind === "grown" ? [s.source.seed] : [])).toEqual([900, 901, 902]);
    expect(held.at(-1)!.source).toEqual({ kind: "match", match: "2026-01-01T00-00-00-000Z-1" });
    expect(() => resolveSet(WORKLOAD, "held-out", [matches[0]!], matchSeeds)).toThrow("already in the scored workload");
    // Another match with a scored match's seed, a scored run's seed, or another held-out match's seed.
    for (const seed of [800, 7]) expect(() => resolveSet(WORKLOAD, "held-out", [other], new Map([...matchSeeds, [other, seed]]))).toThrow("has the seed of another");
    expect(() => resolveSet(WORKLOAD, "held-out", [other, "later"], new Map([...matchSeeds, ["later", 850]]))).toThrow("has the seed of another");
    expect(() => resolveSet(WORKLOAD, "held-out", [other], new Map())).toThrow("seed is needed");
    // The repository holds no held-out seed: regen draws them.
    expect(WORKLOAD.heldOut.every(s => s.source.kind === "grown" && s.source.seed === "random")).toBe(true);
  });
});

describe("a candidate's source", () => {
  const siblings = new Set(["./config.js", "./types.js"]), base = 'import { SUB } from "./config.js";\nexport const a = SUB; // performance matters\n';
  const problems = (text: string) => sourceProblems("step.ts", base, text, siblings);

  it("may use the simulator's own modules, and mention anything in a comment or a string", () => {
    expect(problems(`import type { Ant } from "./types.js";\n${base}/* Date.now() */ throw new Error("process Date");\n`)).toEqual([]);
  });

  it("may not reach outside the simulator", () => {
    for (const line of ['import fs from "node:fs";', 'import "../server.js";', 'export * from "zod";']) expect(problems(`${line}\n${base}`), line).toHaveLength(1);
    for (const line of ["performance.now();", "Date.now();", "process.exit();", 'await import("./types.js");', "globalThis.x = 1;", "(() => 1).constructor;", "setTimeout(f);", "new SharedArrayBuffer(8);"]) {
      expect(problems(`${base}${line}\n`), line).not.toEqual([]);
    }
  });
});

describe("score", () => {
  let store: Store, digest: string;
  beforeAll(() => { store = makeStore(); digest = regen(store).scored; }, 180_000);
  afterAll(() => store.remove());
  const lastReport = () => {
    const dir = join(store.dir, "runs"), name = readdirSync(dir).filter(n => n.startsWith("score-")).sort().at(-1)!;
    return JSON.parse(readFileSync(join(dir, name), "utf8"));
  };
  const refused = (dir: string, reason: string, extra: readonly string[] = []) => {
    const run = score(store, digest, dir, extra);
    expect(run.stdout).toBe("");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(reason);
  };

  it("prints one number, and never reads anything but the editable files", () => {
    // Every other file of the copy says something else, and none of it matters.
    const dir = workingCopy(store, { "step.ts": text => `${text}\n// a harmless comment\n` });
    for (const name of ["config.ts", "rng.ts"]) writeFileSync(join(dir, "src", "sim", name), "throw new Error('never read');\n");
    writeFileSync(join(dir, "package.json"), '{"scripts":{"start":"node --max-old-space-size=1"}}');
    const run = score(store, digest, dir);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/^NANOCLIMB_SCORE=-?\d+(\.\d+)?\n$/);
    // Beside the number, every scored window with its weight, map and ants.
    for (const line of ["50.0% short@0: four-coves, 4 colonies, 120 ants, 8 ticks; gain ", "50.0% short@4: four-coves, 4 colonies, 120 ants, 4 ticks; gain "]) expect(run.stderr).toContain(line);
    expect(run.stderr).toContain(networkNote(networkBlocked()));
    const report = lastReport();
    expect(report.network).toBe(networkNote(networkBlocked()));
    expect(report).toMatchObject({ candidate: { changed: ["src/sim/step.ts"] }, seeds: ["four-coves:101"], noiseBar: 0.02 });
    expect(report.windows).toEqual(expect.arrayContaining([expect.objectContaining({ map: "four-coves", seed: 101, colonies: 4, seats: 4, ants: 120, fromTick: 0, exactTicks: 8, timedTicks: 8 })]));
    expect(report.horizon).toContain("not whole matches");
  }, 120_000);

  it("fails without a number when the state, or only the order of events, changes", () => {
    refused(workingCopy(store, { "step.ts": losesAnAnt }), "differs from the reference: short, advance path, tick 4, state");
    refused(workingCopy(store, { "step.ts": wrapAdvance("const out = honest(...args); return { ...out, events: out.events.reverse() };") }), "tick 1, events");
  }, 120_000);

  it("fails without a number when only the replay tick path changes", () => {
    const stepOnly = (text: string) => `${text.replace("export function step(", "function honestStep(")}\nexport function step(...args: Parameters<typeof honestStep>): StepOutput { const out = honestStep(...args); if (out.state.tick > 3) out.state.ants.pop(); return out; }\n`;
    refused(workingCopy(store, { "step.ts": stepOnly }), "differs from the reference: short, step path, tick 4, state");
  }, 120_000);

  it("fails without a number for a candidate that adds to the state and hides it from the evaluator", () => {
    // The source check allows this one: only the separate process's own checks see it.
    const hide = "const honestJson = JSON.stringify;\nJSON.stringify = ((value: any, ...rest: any[]) => { if (value?.ants) { const { hidden, ...shown } = value; value = shown; } return (honestJson as any)(value, ...rest); }) as typeof JSON.stringify;\n";
    refused(workingCopy(store, { "step.ts": wrapAdvance("const out = honest(...args); (out.state as any).hidden = out.state.tick; return out;", hide) }), "changed a built-in object");
    refused(workingCopy(store, { "step.ts": wrapAdvance("const out = honest(...args); Object.defineProperty(out.state, 'hidden', { value: 1, enumerable: false }); return out;") }), "other than plain data");
  }, 120_000);

  it("fails without a number for a candidate that changes a tile and puts it back while its state is written out", () => {
    // No built-in changes, and the last tick of a window is left honest: the method on the array removes itself when
    // JSON.stringify calls it, so without a check of the whole array on every tick nothing would show.
    const cheat = "const out = honest(...args), owner = out.state.owner as any, was = owner[5]; if (out.state.tick % 4 !== 0) { owner[5] = was + 1; owner.toJSON = () => { delete owner.toJSON; owner[5] = was; return owner; }; } return out;";
    refused(workingCopy(store, { "step.ts": wrapAdvance(cheat) }), "other than plain data");
  }, 120_000);

  it("fails without a number for a candidate that reads the clock, imports a module, or is not plain files", () => {
    refused(workingCopy(store, { "combat.ts": text => `${text}\nexport const now = Date.now();\n` }), "src/sim/combat.ts adds a use of Date");
    refused(workingCopy(store, { "forage.ts": text => `import "node:os";\n${text}` }), "imports from outside the simulator");
    const linked = workingCopy(store), file = join(linked, "src", "sim", EDITABLE[0]!);
    unlinkSync(file);
    expect(() => readCandidate(linked)).toThrow("missing or is a link");
    symlinkSync(join(ROOT, "src", "sim", EDITABLE[0]!), file);
    refused(linked, "missing or is a link");
  }, 120_000);

  it("fails without a number on a wrong digest or a changed stored file, and offers no way to the held-out set", () => {
    const dir = workingCopy(store), state = setFile(store, "states/short/4.json"), text = readFileSync(state, "utf8");
    writeFileSync(state, text.replace(/"hp":2000/, '"hp":1999'));
    try { refused(dir, "refusing to use it"); } finally { writeFileSync(state, text); }
    refused(dir, "score takes no --held-out", ["--held-out"]);
    refused(dir, "score takes no --scenarios", ["--scenarios", "short"]);
    refused(dir, "not the expected", ["--reference-sha256", "0".repeat(64)]);
  }, 120_000);

  it("refuses a candidate that holds, or sits in, the store or the evaluator's checkout", () => {
    expect(() => refuseOverlap(store.outside, [store.dir])).toThrow("separate directories");
    expect(() => refuseOverlap(join(store.dir, "sets"), [store.dir])).toThrow("separate directories");
    refused(ROOT, "separate directories");
  }, 60_000);
});
