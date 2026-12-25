// Reading and writing the shared store. The harness trusts processes running as its own user; anything else that can
// write to the store is not trusted, so the store holds data only and every access here is careful with it:
// - every store directory, from the root down, must be owned by the harness's user and not writable by group or
//   others, so no other user can replace a directory between a check and its use. The harness creates its directories
//   itself with that mode, and refuses any directory that fails the check, or is a link, before reading or writing;
// - every directory above the store root must be owned by root or the harness's user and either not writable by group
//   or others or sticky, so no other user can replace the store root or anything above it. They are checked from /
//   down, each after its parent has passed, so a directory already checked cannot be swapped out afterwards;
// - the one exception is a shared directory other participants add files to (the noise check): it is sticky
//   (mode 1777) under an owned parent, so others can add files there but cannot rename or remove anyone else's;
// - a write creates a fresh file exclusively in the target directory and renames it over the final name, so it never
//   writes through a link and no reader sees a partial file;
// - every final component is opened without following links, and a file read must be a plain file owned by the
//   harness's user.
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, sep } from "node:path";

const SHARED_MODE = 0o1777;

function user(): number {
  if (process.getuid === undefined) throw new Error("the tuning store needs a system with user ids");
  return process.getuid();
}

function inside(root: string, path: string): string[] {
  const rel = relative(root, path);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${path} is not inside the store ${root}`);
  return rel.split(sep);
}

/** Why a store directory is refused, or null when it is acceptable. `shared` admits the sticky shared mode. */
export function directoryProblem(st: Pick<Stats, "uid" | "mode"> & { isDirectory(): boolean; isSymbolicLink(): boolean }, uid: number, shared = false): string | null {
  if (st.isSymbolicLink() || !st.isDirectory()) return "is not a plain directory";
  if (st.uid !== uid) return "is not owned by the user running the harness";
  if ((st.mode & 0o022) !== 0 && !(shared && (st.mode & 0o7777) === SHARED_MODE)) return "is writable by group or others";
  return null;
}

function checkDir(path: string, shared = false): void {
  const problem = directoryProblem(lstatSync(path), user(), shared);
  if (problem !== null) throw new Error(`store directory ${path} ${problem}; refusing it`);
}

/**
 * Why a directory above the store root is refused, or null: it must be a real directory owned by root or this user,
 * and either not writable by group or others or sticky (so another user cannot replace what is in it).
 */
export function ancestorProblem(st: Pick<Stats, "uid" | "mode"> & { isDirectory(): boolean; isSymbolicLink(): boolean }, uid: number): string | null {
  if (st.isSymbolicLink() || !st.isDirectory()) return "is not a plain directory";
  if (st.uid !== uid && st.uid !== 0) return "is owned by another user";
  if ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) return "is writable by group or others and not sticky";
  return null;
}

/** How openStore looks at a directory; tests replace it to fix the order of checks against changes to the tree. */
export interface StoreProbe {
  lstat(path: string): Stats;
  /** Called after each directory passes, before anything below it is looked at. */
  passed(path: string): void;
}
const PROBE: StoreProbe = { lstat: path => lstatSync(path), passed: () => {} };

/**
 * Open the store root. Links in the path are resolved once; then the directories are checked from / down, each only
 * after its parent has passed, so nothing already checked can be replaced by another user: every directory above the
 * root must pass the ancestor rule, and the root itself must be owned by this user and not writable by group or
 * others. Missing directories are created one at a time with mode 755, each below a directory that has passed. Nothing
 * in the store is read or written before this returns.
 */
export function openStore(path: string, probe: StoreProbe = PROBE): string {
  let existing = path;
  const missing: string[] = [];
  while (!existsSync(existing)) { missing.unshift(basename(existing)); existing = dirname(existing); }
  const real = realpathSync(existing), root = join(real, ...missing);
  const top = parse(real).root, present = relative(top, real).split(sep).filter(part => part !== "");
  const check = (at: string) => {
    const st = probe.lstat(at);
    if (at === root) {
      const problem = directoryProblem(st, user());
      if (problem !== null) throw new Error(`store directory ${at} ${problem}; refusing it`);
    } else {
      const problem = ancestorProblem(st, user());
      if (problem !== null) throw new Error(`${at}, above the store ${root}, ${problem}; refusing the store`);
    }
    probe.passed(at);
  };
  let at = top;
  check(at);
  for (const part of present) { at = join(at, part); check(at); }
  for (const part of missing) {
    at = join(at, part);
    try { mkdirSync(at, { mode: 0o755 }); } catch (e: any) { if (e.code !== "EEXIST") throw e; }
    check(at);
  }
  return root;
}

/** Check every directory from the root down to dir, creating missing ones with the store's mode. */
function walk(root: string, dir: string, create: boolean, sharedLeaf: boolean): void {
  checkDir(root);
  if (dir === root) return;
  const parts = inside(root, dir);
  let at = root;
  parts.forEach((part, i) => {
    at = join(at, part);
    const shared = sharedLeaf && i === parts.length - 1;
    if (create) {
      let made = true;
      try { mkdirSync(at, { mode: 0o755 }); } catch (e: any) { if (e.code !== "EEXIST") throw e; made = false; }
      // The umask may have removed the shared bits; the parent is ours, so nobody else can have replaced this entry.
      if (made && shared) chmodSync(at, SHARED_MODE);
    }
    checkDir(at, shared);
  });
}

/** Make sure every directory from the root down to dir exists and passes the store's checks. */
export function storeDir(root: string, dir: string): string { walk(root, dir, true, false); return dir; }

/** The same for a shared directory other participants add files to: it is created sticky (mode 1777). */
export function storeSharedDir(root: string, dir: string): string { walk(root, dir, true, true); return dir; }

export interface StoreOptions {
  /** The file's directory is a shared directory made by storeSharedDir. */
  readonly shared?: boolean;
}

/** True when a plain file exists at this store path; a link or any other kind of entry is refused. */
export function storeHas(root: string, file: string, options: StoreOptions = {}): boolean {
  inside(root, file);
  try { walk(root, dirname(file), false, options.shared === true); } catch (e: any) { if (e.code === "ENOENT") return false; throw e; }
  let st;
  try { st = lstatSync(file); } catch (e: any) { if (e.code === "ENOENT") return false; throw e; }
  if (!st.isFile()) throw new Error(`store path ${file} is not a plain file; refusing it`);
  return true;
}

/** Read a plain file owned by this user from the store, refusing links. */
export function storeRead(root: string, file: string, options: StoreOptions = {}): Buffer {
  inside(root, file);
  walk(root, dirname(file), false, options.shared === true);
  // Non-blocking, so a FIFO or other special file cannot stall the open before it is refused below.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`store path ${file} is not a plain file; refusing it`);
    if (st.uid !== user()) throw new Error(`store file ${file} is not owned by the user running the harness; refusing it`);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
export const storeReadText = (root: string, file: string, options: StoreOptions = {}) => storeRead(root, file, options).toString("utf8");

/** Names of the plain files owned by this user in a store directory, leaving out in-progress temporary files. */
export function storeList(root: string, dir: string, options: StoreOptions = {}): string[] {
  try { walk(root, dir, false, options.shared === true); } catch (e: any) { if (e.code === "ENOENT") return []; throw e; }
  const uid = user();
  return readdirSync(dir).filter(n => {
    if (n.startsWith(".")) return false;
    try { const st = lstatSync(join(dir, n)); return st.isFile() && st.uid === uid; } catch (e: any) { if (e.code === "ENOENT") return false; throw e; }
  }).sort();
}

const CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

function stage(root: string, file: string, data: string | Uint8Array, options: StoreOptions): string {
  inside(root, file);
  const dir = dirname(file);
  if (options.shared === true) walk(root, dir, false, true); else storeDir(root, dir);
  const tmp = join(dir, `.tmp-${randomUUID()}`);
  const fd = openSync(tmp, CREATE, 0o644);
  try { writeFileSync(fd, data); } finally { closeSync(fd); }
  return tmp;
}

/** Write a store file whole, replacing whatever is at its name (a link is replaced, never written through). */
export function storeWrite(root: string, file: string, data: string | Uint8Array, options: StoreOptions = {}): void {
  const tmp = stage(root, file, data, options);
  try { renameSync(tmp, file); } catch (e) { unlinkSync(tmp); throw e; }
}

/** Write a store file whole unless something already has its name; true when this call created it. */
export function storeWriteOnce(root: string, file: string, data: string | Uint8Array, options: StoreOptions = {}): boolean {
  const tmp = stage(root, file, data, options);
  try { linkSync(tmp, file); return true; } catch (e: any) { if (e.code === "EEXIST") return false; throw e; } finally { unlinkSync(tmp); }
}

// ---- workload sets ------------------------------------------------------------------------------------------------
// A set is one folder regen wrote: scenarios, saved states and references, and set.json, which lists the SHA-256 of
// every other file. The SHA-256 of set.json therefore names the whole set, seeds and inputs included. Every command is
// given that digest, and every file is checked as it is read, so nothing in a set can change unnoticed.
const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export interface SetFiles<T> { readonly contents: T; readonly sha256: string; read(name: string): Buffer }

/** Collects a set's files as they are written; finish writes set.json last and returns the digest naming the set. */
export function writeSet(root: string, dir: string): { write(name: string, data: string | Uint8Array): void; finish(contents: object): string } {
  const files: Record<string, string> = {};
  return {
    write: (name, data) => {
      const bytes = typeof data === "string" ? Buffer.from(data) : data;
      storeWrite(root, join(dir, name), bytes);
      files[name] = sha256Hex(bytes);
    },
    finish: contents => {
      const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : 1));
      const bytes = Buffer.from(JSON.stringify({ ...contents, files: sorted }, null, 1));
      storeWrite(root, join(dir, "set.json"), bytes);
      return sha256Hex(bytes);
    },
  };
}

/** Open a set only when its set.json has the digest expected, and read only files it lists, with the bytes it lists. */
export function openSet<T>(root: string, dir: string, expected: string): SetFiles<T> {
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error("the set's expected SHA-256 must be 64 lower-case hex characters");
  const file = join(dir, "set.json");
  if (!storeHas(root, file)) throw new Error(`no workload set at ${dir}: run regen at that commit first`);
  const bytes = storeRead(root, file), actual = sha256Hex(bytes);
  if (actual !== expected) throw new Error(`the stored set has digest ${actual}, not the expected ${expected}; refusing to use it`);
  const { files, ...contents } = JSON.parse(bytes.toString("utf8")) as { files: Record<string, string> };
  return { contents: contents as T, sha256: actual, read: name => {
    if (!Object.hasOwn(files, name)) throw new Error(`the stored set has no file ${name}`);
    const data = storeRead(root, join(dir, name));
    if (sha256Hex(data) !== files[name]) throw new Error(`stored file ${name} is not the one regen wrote; refusing to use it`);
    return data;
  } };
}
