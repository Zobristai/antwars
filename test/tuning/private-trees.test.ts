// The tuning harness runs candidate trees from a private copy extracted from git objects. Store contents are data:
// a tree placed in the store is never run, and a patch is applied only when its SHA-256 matches the digest given.
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { materialise, removeTree } from "../../scripts/tuning/trees.ts";
import { exact, HEAD, losesAnAntPatch, makeStore, regen, ROOT, sha256, type Store } from "./fixtures.ts";

let store: Store, digest: string;
beforeAll(() => { store = makeStore(); digest = regen(store).scored; }, 180_000);
afterAll(() => store.remove());

describe("candidate trees", () => {
  it("are private copies outside the store, without packages, removed on request", () => {
    const tree = materialise(ROOT, HEAD);
    expect(tree.dir.startsWith(store.outside)).toBe(false);
    expect(statSync(tree.dir).mode & 0o777).toBe(0o700);
    expect(existsSync(join(tree.dir, "src", "ts-resolve.mjs"))).toBe(true);
    expect(existsSync(join(tree.dir, "node_modules"))).toBe(false);
    removeTree(tree);
    expect(existsSync(tree.dir)).toBe(false);
  }, 60_000);

  it("never run a tree placed in the store", () => {
    const marker = join(store.outside, "ran");
    mkdirSync(join(store.dir, "trees", HEAD, "src"), { recursive: true });
    writeFileSync(join(store.dir, "trees", HEAD, "package.json"), "{}");
    writeFileSync(join(store.dir, "trees", HEAD, "src", "ts-resolve.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
    const run = exact(store, digest);
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
  }, 120_000);

  it("apply a patch only when its SHA-256 matches the digest given", () => {
    const patch = losesAnAntPatch(store);
    // Control: with its own digest the patch is applied, and the simulation it changes is caught.
    const applied = exact(store, digest, ["--patch", patch.path, "--patch-sha256", patch.sha256]);
    expect(applied.status, applied.stderr).toBe(1);
    expect(applied.json()).toMatchObject({ pass: false, candidate: { commit: HEAD, patchDigest: patch.sha256 } });
    // The same file against a different expected digest is refused before anything runs.
    const refused = exact(store, digest, ["--patch", patch.path, "--patch-sha256", sha256("an earlier patch\n")]);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("was not applied");
    expect(refused.stdout).toBe("");
    // A patch without a digest is refused too.
    expect(exact(store, digest, ["--patch", patch.path]).stderr).toContain("--patch-sha256 is required");
  }, 180_000);
});
