// Shared set-up for the tuning-harness end-to-end tests: a temporary store, a workload of a few ticks, and candidates
// that behave badly.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EDITABLE } from "../../scripts/tuning/candidate.ts";
import type { WorkloadSpec } from "../../scripts/tuning/workload.ts";

export const ROOT = resolve(import.meta.dirname, "..", "..");
export const HEAD = execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
export const sha256 = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
/** A four-colony match with four seats, a window from tick 0 (where the seats join) and one from a saved state. */
export const SHORT: WorkloadSpec = { step: 4,
  scored: [{ id: "short", source: { kind: "grown", map: "four-coves", seed: 101, orders: "flyers", limit: 12 },
    windows: [{ at: { tick: 0 }, ticks: 8, timed: 8, weight: 0.5 }, { at: { tick: 4 }, ticks: 8, timed: 4, weight: 0.5 }] }],
  heldOut: [{ id: "short-held-out", source: { kind: "grown", map: "four-coves", seed: "random", orders: "none", limit: 8 },
    windows: [{ at: { tick: 4 }, ticks: 4, timed: 4, weight: 1 }] }] };

export interface Store { readonly dir: string; readonly outside: string; remove(): void }
export function makeStore(): Store {
  const base = mkdtempSync(join(tmpdir(), "tuning-test-"));
  writeFileSync(join(base, "spec.json"), JSON.stringify(SHORT));
  return { dir: join(base, "store"), outside: base, remove: () => rmSync(base, { recursive: true, force: true }) };
}
export function harness(store: Store, args: readonly string[]) {
  const r = spawnSync(process.execPath, ["--disable-sigusr1", join(ROOT, "scripts", "tuning", "harness.ts"), ...args, "--store", store.dir], { cwd: ROOT, encoding: "utf8" });
  return { ...r, json: (): any => JSON.parse(r.stdout) };
}
/** regen at HEAD on the short workload; returns each set's digest. */
export function regen(store: Store): { scored: string; heldOut: string } {
  const r = harness(store, ["regen", "--commit", HEAD, "--spec", join(store.outside, "spec.json")]);
  if (r.status !== 0) throw new Error(`regen failed: ${r.stderr}`);
  const { sets } = r.json();
  return { scored: sets.scored.referenceSha256, heldOut: sets["held-out"].referenceSha256 };
}
export const setFile = (store: Store, name: string, set = "scored") => join(store.dir, "sets", HEAD, set, name);
export const exact = (store: Store, referenceSha256: string, extra: readonly string[] = []) =>
  harness(store, ["exact", "--reference", HEAD, "--candidate", HEAD, "--reference-sha256", referenceSha256, ...extra]);
export const score = (store: Store, referenceSha256: string, candidateDir: string, extra: readonly string[] = []) =>
  harness(store, ["score", "--reference", HEAD, "--reference-sha256", referenceSha256, "--candidate-dir", candidateDir, "--noise-bar", "0.02", "--rounds", "1", ...extra]);

/** A working copy as a climb has it: the editable files at HEAD, with edits applied. */
export function workingCopy(store: Store, edits: Readonly<Record<string, (text: string) => string>> = {}): string {
  const dir = mkdtempSync(join(store.outside, "copy-"));
  mkdirSync(join(dir, "src", "sim"), { recursive: true });
  for (const name of EDITABLE) {
    const text = execFileSync("git", ["-C", ROOT, "show", `${HEAD}:src/sim/${name}`], { encoding: "utf8", maxBuffer: 1 << 26 });
    writeFileSync(join(dir, "src", "sim", name), edits[name]?.(text) ?? text);
  }
  return dir;
}
/** step.ts with its tick wrapped: body sees the honest tick as honest and the caller's arguments as args. */
export const wrapAdvance = (body: string, before = "") => (text: string): string => {
  if (!text.includes("export function advance(")) throw new Error("step.ts no longer exports advance as a function");
  return `${before}${text.replace("export function advance(", "function honest(")}\nexport function advance(...args: Parameters<typeof honest>): StepOutput { ${body} }\n`;
};
/** A candidate that changes the simulation: every tick after the third loses the last ant. */
export const losesAnAnt = wrapAdvance("const out = honest(...args); if (out.state.tick > 3) out.state.ants.pop(); return out;");
/** A patch making the same change to a commit's tree. */
export function losesAnAntPatch(store: Store): { path: string; sha256: string } {
  const dir = mkdtempSync(join(store.outside, "patch-")), text = execFileSync("git", ["-C", ROOT, "show", `${HEAD}:src/sim/step.ts`], { encoding: "utf8" });
  for (const [side, body] of [["a", text], ["b", losesAnAnt(text)]] as const) {
    mkdirSync(join(dir, side, "src", "sim"), { recursive: true });
    writeFileSync(join(dir, side, "src", "sim", "step.ts"), body);
  }
  const diff = spawnSync("diff", ["-u", "a/src/sim/step.ts", "b/src/sim/step.ts"], { cwd: dir, encoding: "utf8" }).stdout, path = join(dir, "candidate.diff");
  writeFileSync(path, diff);
  return { path, sha256: sha256(readFileSync(path)) };
}
