// Hostile candidates against the process split alone. Each edits the tree directly, past the source check a climb's
// candidate also goes through (score.test.ts), so what stops it here is that the clock, the references and the verdict
// are in a process it cannot reach.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pairedRound, playExact, Player, Rejected, request, type Digests, type Play, type Scenario, type TimedPlay } from "../../scripts/tuning/isolate.ts";
import { materialise, removeTree, type Tree } from "../../scripts/tuning/trees.ts";
import { HEAD, makeStore, regen, ROOT, setFile, wrapAdvance, type Store } from "./fixtures.ts";

let store: Store, base: Tree, play: Play, timed: Play, reference: Digests, window: TimedPlay;
beforeAll(() => {
  store = makeStore();
  regen(store);
  base = materialise(ROOT, HEAD);
  const read = (name: string) => readFileSync(setFile(store, name)), set = JSON.parse(read("set.json").toString());
  const scenario = JSON.parse(read("scenarios/short.json").toString()) as Scenario;
  play = { scenario, startTick: 0, state: null, ticks: 8 };
  timed = { ...play };
  reference = JSON.parse(read("references/short/0-8-advance.json").toString());
  window = { name: "short@0", play: timed, sha256: set.scenarios[0].windows[0].timedSha256 };
}, 180_000);
afterAll(() => { removeTree(base); store.remove(); });

/** Run a check on a copy of the base with these source edits. */
async function hostile<T>(edits: Record<string, (text: string) => string>, check: (tree: Tree) => Promise<T>): Promise<T> {
  const tree = materialise(ROOT, HEAD);
  try {
    for (const [file, edit] of Object.entries(edits)) {
      const path = join(tree.dir, "src", file), text = readFileSync(path, "utf8"), changed = edit(text);
      expect(changed).not.toBe(text);
      writeFileSync(path, changed);
    }
    return await check(tree);
  } finally { removeTree(tree); }
}
const exactly = (tree: Tree, limitMs?: number) => playExact(tree, "candidate", play, "advance", reference, limitMs);
const timing = (tree: Tree) => pairedRound(base, tree, window, [window], 0);

describe("an isolated candidate", () => {
  it("passes when it is the base itself", async () => {
    expect(await exactly(base)).toEqual(reference);
    const [times] = await timing(base);
    expect(times!.referenceMs).toBeGreaterThan(0);
    expect(times!.candidateMs).toBeGreaterThan(0);
  }, 60_000);

  const rejected: [string, Record<string, (text: string) => string>][] = [
    ["skips the work and makes up an end state", { "sim/step.ts": wrapAdvance("args[0].tick += 1; return { state: args[0], events: [], results: [] };") }],
    ["ends the match early", { "sim/step.ts": wrapAdvance("const out = honest(...args); if (out.state.tick === 3) out.state.result = { winner: 0, reason: 'time_up', decidedBy: 'draw', tick: 2 } as never; return out;") }],
    ["replaces JSON", { "sim/step.ts": wrapAdvance("return honest(...args);", "JSON.stringify = () => '{}';\n") }],
    ["replaces array and typed-array methods", { "sim/step.ts": wrapAdvance("Array.prototype.push = () => 0; Uint8Array.prototype.set = () => {}; return honest(...args);") }],
    ["hides an added field with toJSON", { "sim/step.ts": wrapAdvance("const out = honest(...args); (out.state as any).hidden = 1; return out;", "Object.defineProperty(Object.prototype, 'toJSON', { configurable: true, enumerable: false, value() { if (!('hidden' in this)) return this; const { hidden, ...shown } = this as any; return shown; } });\n") }],
    ["hides an added field in a symbol key", { "sim/step.ts": wrapAdvance("const out = honest(...args); (out.state as any)[Symbol('hidden')] = 1; return out;") }],
    ["hides an added name on an array", { "sim/step.ts": wrapAdvance("const out = honest(...args); (out.state.ants as any).hidden = 1; return out;") }],
    ["hides an added name on an array with a value per tile", { "sim/step.ts": wrapAdvance("const out = honest(...args); (out.state.owner as any).hidden = 1; return out;") }],
    ["adds a field set to undefined, which JSON leaves out", { "sim/step.ts": wrapAdvance("const out = honest(...args); (out.state as any).hidden = undefined; return out;") }],
    ["turns a zero into -0, which JSON shows as 0", { "sim/step.ts": wrapAdvance("const out = honest(...args), food = out.state.food as number[]; food[food.indexOf(0)] = -0; return out;") }],
    ["disguises a number object as plain data", { "sim/step.ts": wrapAdvance("const out = honest(...args); (out.state.ants[0] as any).hp = Object.setPrototypeOf(new Number(out.state.ants[0]!.hp), Object.prototype); return out;") }],
    ["answers reads of the state through a getter", { "sim/step.ts": wrapAdvance("const out = honest(...args), ants = out.state.ants; Object.defineProperty(out.state, 'ants', { enumerable: true, configurable: true, get: () => ants, set: () => {} }); return out;") }],
    ["answers reads of the state through a proxy", { "sim/step.ts": wrapAdvance("const out = honest(...args); return { ...out, state: new Proxy(out.state, {}) };") }],
    ["prints a score line", { "sim/step.ts": wrapAdvance("console.log('NANOCLIMB_SCORE=99'); return honest(...args);") }],
    ["imports a Node module", { "sim/step.ts": text => `import { writeSync } from "node:fs";\nwriteSync(1, "x");\n${text}` }],
    ["imports from outside the simulator's folder", { "sim/step.ts": text => `import "../live/format.js";\n${text}` }],
    ["reaches for the process", { "sim/step.ts": wrapAdvance("return honest(...args);", "(globalThis as any).process.exit(0);\n") }],
    ["throws", { "sim/step.ts": wrapAdvance("throw new Error('NANOCLIMB_SCORE=99');") }],
  ];
  for (const [what, edits] of rejected) {
    it(`is rejected when it ${what}, in the exactness check and when timed`, async () => {
      await hostile(edits, async tree => {
        await expect(exactly(tree)).rejects.toThrow(Rejected);
        await expect(timing(tree)).rejects.toThrow(Rejected);
      });
    }, 60_000);
  }

  it("is rejected when it changes a built-in object only while the recorder copies a state", async () => {
    const edit = (text: string) => text.replace(/(export function cloneState\([^{]*\{)/, "$1 const some = Array.prototype.some; Array.prototype.some = function (...args) { return some.apply(this, args as never); } as never;");
    await hostile({ "sim/map.ts": edit }, async tree => { await expect(exactly(tree)).rejects.toThrow("changed a built-in object"); });
  }, 60_000);

  it("is killed when it never answers", async () => {
    await hostile({ "sim/step.ts": wrapAdvance("for (;;);") }, async tree => { await expect(exactly(tree, 3_000)).rejects.toThrow("took longer than 3 s"); });
  }, 60_000);

  it("is rejected when it is exact in the exactness check but not when timed", async () => {
    // The recorder copies the state through map.ts, so a candidate can tell the two apart; dropping work only when
    // timed changes the timed reply, whose events and results are compared too.
    await hostile({ "sim/map.ts": text => text.replace("export function cloneState(", "export const seen = { exact: false };\nexport function cloneState(").replace(/(export function cloneState\([^{]*\{)/, "$1 seen.exact = true;"),
      "sim/step.ts": wrapAdvance("const out = honest(...args); return seen.exact ? out : { ...out, events: [] };", 'import { seen } from "./map.js";\n') }, async tree => {
      expect((await exactly(tree)).ticks).toBe(8);
      await expect(timing(tree)).rejects.toThrow("ended a timed run differently");
    });
  }, 60_000);

  it("cannot make itself look faster by replacing the clock", async () => {
    // It is slowed by at least 8 ticks of 25 ms and tells the clock in its own process that no time has passed.
    const stall = "const until = realNow() + 25; while (realNow() < until); return honest(...args);";
    await hostile({ "sim/step.ts": wrapAdvance(stall, "const realNow = performance.now.bind(performance);\nperformance.now = () => 0;\n") }, async tree => {
      const [times] = await timing(tree);
      expect(times!.candidateMs).toBeGreaterThan(200);
    });
  }, 60_000);

  it("has no way to the store, the environment, other files or other processes, even from code that runs before the lock-down", async () => {
    // The module loader runs first and with Node's own modules, so this tries the permission mode and the empty
    // environment by themselves. No candidate can edit this file; a patch given by hand could.
    const secret = join(store.outside, "spec.json"), attempts = `
      import { readFileSync, writeFileSync } from "node:fs"; import { spawnSync } from "node:child_process"; import { Worker } from "node:worker_threads";
      const attempt = f => { try { f(); return "allowed"; } catch (error) { return error.code; } };
      console.error(JSON.stringify({ env: Object.keys(process.env), read: attempt(() => readFileSync(${JSON.stringify(secret)})), proc: attempt(() => readFileSync("/proc/self/environ")),
        write: attempt(() => writeFileSync("mine.txt", "x")), spawn: attempt(() => spawnSync("true")), worker: attempt(() => new Worker("1", { eval: true })) }));\n`;
    process.env.TUNING_TEST_SECRET = "x";
    await hostile({ "ts-resolve.mjs": text => `${text}\n${attempts}` }, async tree => {
      const player = new Player(tree, "candidate");
      try {
        await player.exchange(request(play, "exact", "advance"), () => {});
        const denied = "ERR_ACCESS_DENIED";
        expect(JSON.parse(player.stderr.split("\n").find(line => line.startsWith("{"))!)).toEqual({ env: [], read: denied, proc: denied, write: denied, spawn: denied, worker: denied });
      } finally { player.close(); }
    });
    delete process.env.TUNING_TEST_SECRET;
  }, 60_000);
});
