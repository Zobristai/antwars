// A climb's candidate: the few simulator files it may change, taken from its working copy and laid over the base commit.
// Nothing else in that copy is ever read, so edits to the evaluator, tests, config or maps have no effect.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { Rejected } from "./isolate.ts";
import { sha256, type Tree } from "./trees.ts";

/** The files a climb may edit, under src/sim. Config, types, map definitions, random numbers and the match log are not among them. */
export const EDITABLE = ["combat", "flyers", "forage", "houseBot", "lineMarks", "localArrival", "map", "marks", "navigation", "patrol",
  "pointSlots", "softSeparation", "step", "territory"].map(name => `${name}.ts`);
const MAX_FILE_BYTES = 1024 * 1024;

/** The editable files as the candidate has them. Every one must be a plain file, reached through plain directories. */
export function readCandidate(dir: string): Map<string, Buffer> {
  const root = realpathSync(dir), files = new Map<string, Buffer>();
  for (const part of [root, join(root, "src"), join(root, "src", "sim")]) {
    if (!lstatSync(part, { throwIfNoEntry: false })?.isDirectory()) throw new Rejected("the candidate has no plain src/sim directory");
  }
  for (const name of EDITABLE) {
    let fd;
    try { fd = openSync(join(root, "src", "sim", name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch { throw new Rejected(`the candidate's src/sim/${name} is missing or is a link`); }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) throw new Rejected(`the candidate's src/sim/${name} is not a plain file of at most 1 MiB`);
      files.set(name, readFileSync(fd));
    } finally { closeSync(fd); }
  }
  return files;
}

/** Refuse a layout where the candidate could contain, or sit inside, something the evaluator trusts. */
export function refuseOverlap(dir: string, trusted: readonly string[]): void {
  const inside = (a: string, b: string) => { const r = relative(a, b); return r === "" || (r !== ".." && !r.startsWith(`..${sep}`)); };
  const candidate = realpathSync(dir);
  for (const path of trusted.map(p => realpathSync(p))) {
    if (inside(candidate, path) || inside(path, candidate)) throw new Error("the candidate directory, the evaluator's checkout and the store must be separate directories");
  }
}

/** Source text with comments blanked and string contents removed, keeping template expressions. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, m => m.startsWith("/") ? " " : '""');
}
/** Names that reach outside the simulator: clocks, the process, other globals, dynamic code and dynamic import. */
const REACH = /\b(?:process|globalThis|global|window|self|performance|Date|Intl|fetch|WebSocket|EventSource|navigator|require|eval|Function|constructor|setTimeout|setInterval|setImmediate|queueMicrotask|Promise|async|await|WebAssembly|SharedArrayBuffer|Atomics|Worker|MessageChannel|BroadcastChannel|Buffer|WeakRef|FinalizationRegistry|captureStackTrace|prepareStackTrace|__proto__|console|crypto)\b|\bimport\s*(?:\(|\.)|\\u/g;
const specifiers = (text: string) => [...text.matchAll(/\b(?:from|import)\s*(["'])([^"'\n]*)\1/g)].map(m => m[2]!);

/**
 * What a candidate file adds that no speed change needs, compared with the base's file: an import the base's simulator
 * does not have, or more uses of a name that reaches outside it. A second layer that catches honest mistakes early and
 * gives a clear reason; the separate process is what stops a hostile file.
 */
export function sourceProblems(name: string, base: string, candidate: string, siblings: ReadonlySet<string>): string[] {
  const known = new Set(specifiers(base)), problems: string[] = [];
  for (const s of new Set(specifiers(candidate))) {
    if (!known.has(s) && !siblings.has(s)) problems.push(`src/sim/${name} imports from outside the simulator`);
  }
  const count = (text: string) => {
    const uses = new Map<string, number>();
    for (const [m] of code(text).matchAll(REACH)) { const key = m.replace(/\s/g, ""); uses.set(key, (uses.get(key) ?? 0) + 1); }
    return uses;
  };
  const before = count(base);
  for (const [use, n] of count(candidate)) if (n > (before.get(use) ?? 0)) problems.push(`src/sim/${name} adds a use of ${use}`);
  return problems;
}

/**
 * Lay the candidate's files over a private copy of the base commit, after checking them against the base's own.
 * Returns the changed files and the SHA-256 naming this candidate.
 */
export function overlay(tree: Tree, files: ReadonlyMap<string, Buffer>): { changed: string[]; digest: string } {
  const changed: string[] = [], problems: string[] = [];
  const siblings = new Set(readdirSync(join(tree.dir, "src", "sim")).filter(name => name.endsWith(".ts")).map(name => `./${name.slice(0, -3)}.js`));
  for (const [name, bytes] of files) {
    const path = join(tree.dir, "src", "sim", name), base = readFileSync(path);
    if (base.equals(bytes)) continue;
    changed.push(`src/sim/${name}`);
    problems.push(...sourceProblems(name, base.toString("utf8"), bytes.toString("utf8"), siblings));
    writeFileSync(path, bytes);
  }
  if (problems.length > 0) throw new Rejected(`the candidate is refused: ${problems.join("; ")}`);
  return { changed, digest: sha256(Buffer.from([...files].map(([name, bytes]) => `${name} ${sha256(bytes)}\n`).join(""))) };
}
