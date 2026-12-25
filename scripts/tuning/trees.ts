// Source trees the harness runs: a commit, optionally with a patch applied.
// Each process extracts its own private copy from git objects (git archive) into a new owner-only temporary
// directory, runs from it and removes it on exit. The store only ever holds data: trees are never kept there.
// The checkout's own branch, index and working files are never read.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

export interface Tree { readonly dir: string; readonly key: string; readonly commit: string; readonly patch: string | null; readonly patchDigest: string | null }
/** A patch file and the SHA-256 it must have before it is applied. */
export interface PatchInput { readonly path: string; readonly sha256: string }

/** The full SHA of a commit-ish in the checkout. */
export function resolveCommit(checkout: string, ref: string): string {
  return execFileSync("git", ["-C", checkout, "rev-parse", "--verify", `${ref}^{commit}`], { encoding: "utf8" }).trim();
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const made = new Set<string>();
function removeAll(): void {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
  made.clear();
}
let hooked = false;
function hookCleanup(): void {
  if (hooked) return;
  hooked = true;
  process.on("exit", removeAll);
  for (const [signal, number] of [["SIGHUP", 1], ["SIGINT", 2], ["SIGTERM", 15]] as const) process.once(signal, () => { removeAll(); process.exit(128 + number); });
}

/** A new private owner-only working directory for this process, removed on exit. */
export function privateDir(): string {
  hookCleanup();
  const dir = mkdtempSync(join(tmpdir(), "antwars-work-"));
  made.add(dir);
  chmodSync(dir, 0o700);
  return dir;
}

/** Remove a tree now rather than at exit. */
export function removeTree(tree: Tree): void {
  rmSync(tree.dir, { recursive: true, force: true });
  made.delete(tree.dir);
}

/** Refuse a tree with anything but plain files and folders: a link could lead a read or a write out of it. */
function requirePlain(dir: string): void {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() && !entry.isDirectory()) throw new Error(`the tree's ${JSON.stringify(relative(dir, join(entry.parentPath, entry.name)))} is a link or another special file; nothing in the tree was run`);
  }
}

/**
 * Extract commit (+ patch) into a new private temporary directory owned by this process.
 * The patch is read once; it is applied only when its SHA-256 equals the expected digest, from the bytes that were checked.
 * The key (full SHA, plus the first 16 hex of the patch's SHA-256) names the tree's results in the store.
 * modules links the checkout's node_modules in, for trusted trees only: a tree that plays isolated has no packages.
 */
export function materialise(checkout: string, ref: string, patch?: PatchInput, modules = false): Tree {
  const commit = resolveCommit(checkout, ref);
  let patchPath: string | null = null, patchDigest: string | null = null, patchBytes: Buffer | null = null;
  if (patch !== undefined) {
    const expected = patch.sha256.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error("a patch's expected SHA-256 must be 64 hex characters");
    patchPath = resolve(patch.path);
    patchBytes = readFileSync(patchPath);
    patchDigest = sha256(patchBytes);
    if (patchDigest !== expected) throw new Error(`patch ${patchPath} has SHA-256 ${patchDigest}, not the expected ${expected}; it was not applied`);
  }
  const key = patchDigest === null ? commit : `${commit}-${patchDigest.slice(0, 16)}`;
  hookCleanup();
  const dir = mkdtempSync(join(tmpdir(), "antwars-tree-"));
  made.add(dir);
  chmodSync(dir, 0o700);
  try {
    const archive = execFileSync("git", ["-C", checkout, "archive", "--format=tar", commit], { maxBuffer: 1 << 30 });
    execFileSync("tar", ["-x", "-C", dir], { input: archive });
    // GIT_CEILING_DIRECTORIES keeps git apply from finding any repository around the temporary directory.
    if (patchBytes !== null) execFileSync("git", ["apply", "--whitespace=nowarn", "-"], { cwd: dir, input: patchBytes, env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(dir) } });
    requirePlain(dir);
    if (modules) symlinkSync(resolve(checkout, "node_modules"), join(dir, "node_modules"), "dir");
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    made.delete(dir);
    throw error;
  }
  return { dir, key, commit, patch: patchPath, patchDigest };
}
