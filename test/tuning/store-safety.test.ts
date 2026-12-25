// The tuning harness treats other writers to the shared store as untrusted: exact always plays the candidate and checks
// every stored file against the digest regen printed, store files are never read or written through a link, and store
// directories another user could change are refused.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ancestorProblem, directoryProblem, openStore, storeHas, storeList, storeRead, storeReadText, storeSharedDir, storeWrite } from "../../scripts/tuning/store.ts";
import { exact, harness, HEAD, losesAnAntPatch, makeStore, regen, ROOT, setFile, type Store } from "./fixtures.ts";

describe("a stored set", () => {
  let store: Store, digest: string;
  beforeAll(() => { store = makeStore(); digest = regen(store).scored; }, 180_000);
  afterAll(() => store.remove());

  it("is compared with a fresh play of the candidate, whatever else is in the store", () => {
    const patch = losesAnAntPatch(store);
    // A copy of the base's set where a cached result for the candidate could be looked for.
    cpSync(join(store.dir, "sets", HEAD), join(store.dir, "sets", `${HEAD}-${patch.sha256.slice(0, 16)}`), { recursive: true });
    const run = exact(store, digest, ["--patch", patch.path, "--patch-sha256", patch.sha256]);
    expect(run.status, run.stderr).toBe(1);
    expect(run.json()).toMatchObject({ pass: false, reference: { commit: HEAD, referenceSha256: digest } });
  }, 120_000);

  it("is refused without its digest, or when any of its files has changed", () => {
    expect(harness(store, ["exact", "--reference", HEAD, "--candidate", HEAD]).stderr).toContain("--reference-sha256 is required");
    // The workload with its seeds, a scenario's inputs, a saved state and a reference.
    for (const name of ["set.json", "scenarios/short.json", "states/short/4.json", "references/short/4-8-advance.json"]) {
      const file = setFile(store, name), text = readFileSync(file, "utf8");
      writeFileSync(file, `${text} `);
      const run = exact(store, digest);
      writeFileSync(file, text);
      expect(run.status, name).not.toBe(0);
      expect(run.stderr, name).toContain("refusing to use it");
      expect(run.stdout, name).toBe("");
    }
    expect(exact(store, digest).status).toBe(0);
  }, 240_000);

  it("is read only through plain files", () => {
    const file = setFile(store, "set.json"), copy = join(store.outside, "set.json");
    cpSync(file, copy);
    rmSync(file);
    symlinkSync(copy, file);
    try { expect(exact(store, digest).status).not.toBe(0); } finally { rmSync(file); cpSync(copy, file); }
  }, 60_000);

  it("is refused when a folder on the way to it is writable by others", () => {
    chmodSync(join(store.dir, "sets"), 0o775);
    try { expect(exact(store, digest).stderr).toContain("writable by group or others"); } finally { chmodSync(join(store.dir, "sets"), 0o755); }
  }, 60_000);
});

describe("regen", () => {
  it("replaces a link planted at a file it writes instead of writing through it, and refuses a linked folder", () => {
    const store = makeStore();
    try {
      const victim = join(store.outside, "victim.txt"), elsewhere = join(store.outside, "elsewhere");
      writeFileSync(victim, "unchanged");
      mkdirSync(join(store.dir, "sets", HEAD, "scored"), { recursive: true });
      symlinkSync(victim, setFile(store, "set.json"));
      regen(store);
      expect(readFileSync(victim, "utf8")).toBe("unchanged");
      expect(lstatSync(setFile(store, "set.json")).isFile()).toBe(true);
      mkdirSync(elsewhere);
      rmSync(join(store.dir, "sets"), { recursive: true });
      symlinkSync(elsewhere, join(store.dir, "sets"));
      expect(() => regen(store)).toThrow("not a plain directory");
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally { store.remove(); }
  }, 240_000);
});

describe("store files", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "store-files-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("are written whole by rename, replacing a link rather than following it", () => {
    const victim = join(root, "..", `victim-${process.pid}.txt`);
    writeFileSync(victim, "unchanged");
    try {
      mkdirSync(join(root, "runs"));
      symlinkSync(victim, join(root, "runs", "report.json"));
      storeWrite(root, join(root, "runs", "report.json"), "{}");
      expect(readFileSync(victim, "utf8")).toBe("unchanged");
      expect(storeRead(root, join(root, "runs", "report.json")).toString()).toBe("{}");
    } finally { rmSync(victim, { force: true }); }
  });

  it("refuse links when read or checked", () => {
    writeFileSync(join(root, "real.json"), "{}");
    symlinkSync(join(root, "real.json"), join(root, "link.json"));
    expect(() => storeRead(root, join(root, "link.json"))).toThrow();
    expect(() => storeHas(root, join(root, "link.json"))).toThrow();
    expect(storeHas(root, join(root, "real.json"))).toBe(true);
    expect(storeHas(root, join(root, "missing.json"))).toBe(false);
  });
});

// Every store directory must be owned by the harness's user and not writable by group or others, so no other user can
// replace one with a link between the harness's check and its use. A same-user swap cannot be told apart from the
// harness's own work, so these tests prove the refusal of any directory another user could change.
describe("store directories", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "store-dirs-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const asDir = (uid: number, mode: number) => ({ uid, mode: 0o040000 | mode, isDirectory: () => true, isSymbolicLink: () => false });
  const me = process.getuid!();

  it("are refused when owned by another user, writable by group or others, or a link", () => {
    expect(directoryProblem(asDir(me, 0o755), me)).toBeNull();
    expect(directoryProblem(asDir(me + 1, 0o755), me)).toContain("not owned");
    expect(directoryProblem(asDir(me, 0o775), me)).toContain("writable by group or others");
    expect(directoryProblem(asDir(me, 0o757), me)).toContain("writable by group or others");
    expect(directoryProblem({ ...asDir(me, 0o755), isSymbolicLink: () => true }, me)).toContain("not a plain directory");
    // The sticky shared mode is accepted only where a shared directory is expected, and only exactly.
    expect(directoryProblem(asDir(me, 0o1777), me, true)).toBeNull();
    expect(directoryProblem(asDir(me, 0o1777), me)).toContain("writable by group or others");
    expect(directoryProblem(asDir(me, 0o777), me, true)).toContain("writable by group or others");
    expect(directoryProblem(asDir(me + 1, 0o1777), me, true)).toContain("not owned");
  });

  it.skipIf(me === 0)("refuse a store root owned by another user before writing anything", () => {
    expect(() => openStore("/usr")).toThrow("not owned by the user running the harness");
  });

  // Each kind of directory another user could replace, planted in the store: every access is refused before it reads a
  // byte or writes a file, with no race involved.
  const kinds: [string, (dir: string) => void][] = [
    ["group-writable", dir => chmodSync(dir, 0o775)],
    ["other-writable", dir => chmodSync(dir, 0o757)],
    ["sticky and world-writable outside the noise check", dir => chmodSync(dir, 0o1777)],
    ["owned by another user", () => { vi.spyOn(process, "getuid").mockReturnValue(me + 1); }],
    ["a link", dir => { const real = join(root, "..", `${basename(root)}-elsewhere`); renameSync(dir, real); symlinkSync(real, dir); }],
  ];
  for (const [kind, plant] of kinds) {
    it(`refuse a store directory that is ${kind} before reading or writing through it`, () => {
      const dir = join(root, "runs"), file = join(dir, "report.json");
      mkdirSync(dir);
      writeFileSync(file, "{}");
      plant(dir);
      try {
        const reason = kind === "owned by another user" ? "not owned" : kind === "a link" ? "not a plain directory" : "writable by group or others";
        expect(() => storeRead(root, file)).toThrow(reason);
        expect(() => storeHas(root, file)).toThrow(reason);
        expect(() => storeList(root, dir)).toThrow(reason);
        expect(() => storeWrite(root, join(dir, "other.json"), "{}")).toThrow(reason);
        expect(() => storeWrite(root, join(dir, "deeper", "other.json"), "{}")).toThrow(reason);
        expect(readdirSync(dir)).toEqual(["report.json"]);
        expect(readFileSync(file, "utf8")).toBe("{}");
      } finally {
        vi.restoreAllMocks();
        rmSync(join(root, "..", `${basename(root)}-elsewhere`), { recursive: true, force: true });
      }
    });
  }

  it("refuse a store root another user could change", () => {
    chmodSync(root, 0o777);
    expect(() => openStore(root)).toThrow("writable by group or others");
    chmodSync(root, 0o700);
    vi.spyOn(process, "getuid").mockReturnValue(me + 1);
    try { expect(() => openStore(root)).toThrow(/owned/); } finally { vi.restoreAllMocks(); }
  });

  it("refuse a store under an ancestor another user could change, before creating anything", () => {
    const ancestor = join(root, "open"), path = join(ancestor, "deeper", "store");
    mkdirSync(ancestor);
    chmodSync(ancestor, 0o777);
    expect(() => openStore(path)).toThrow("writable by group or others and not sticky");
    expect(readdirSync(ancestor)).toEqual([]);
    // The same ancestor made sticky, as /tmp usually is, is accepted.
    chmodSync(ancestor, 0o1777);
    expect(openStore(path)).toBe(path);
    expect(statSync(join(ancestor, "deeper")).mode & 0o7777).toBe(0o755);
    // A store reached through a link is checked, and used, at its real location.
    symlinkSync(ancestor, join(root, "linked"));
    expect(openStore(join(root, "linked", "deeper", "store"))).toBe(path);
    chmodSync(ancestor, 0o777);
    expect(() => openStore(join(root, "linked", "deeper", "store"))).toThrow("writable by group or others and not sticky");
    chmodSync(ancestor, 0o755);
  });

  it("check directories from / down, so one already checked cannot be swapped for another user's", () => {
    // Another user's directory holds a sticky directory of ours. If the bridge were checked before the directory holding
    // it, that user could swap a trusted directory in after the bridge passed and the store would resolve through a
    // bridge nobody checked. The probe reports the other user's directory as theirs and makes that swap the moment the
    // bridge passes; the checks must refuse first, before the bridge is looked at and before anything is created.
    const untrusted = join(root, "untrusted"), trusted = join(root, "trusted"), bridge = join(untrusted, "bridge");
    for (const dir of [untrusted, trusted]) { mkdirSync(join(dir, "bridge"), { recursive: true }); chmodSync(join(dir, "bridge"), 0o1777); }
    const theirs = lstatSync(untrusted).ino, passed: string[] = [];
    let swapped = false;
    const probe = {
      lstat: (path: string) => {
        const st = lstatSync(path);
        return st.ino === theirs ? Object.create(st, { uid: { value: me + 1 } }) : st;
      },
      passed: (path: string) => {
        passed.push(path);
        if (path === bridge) { renameSync(untrusted, join(root, "aside")); renameSync(trusted, untrusted); swapped = true; }
      },
    };
    expect(() => openStore(join(bridge, "store"), probe)).toThrow(`${untrusted}, above the store ${join(bridge, "store")}, is owned by another user`);
    expect(swapped).toBe(false);
    expect(existsSync(join(bridge, "store"))).toBe(false);
    // Every directory that passed is the parent of the next, from / down to the store's tree.
    expect(passed[0]).toBe("/");
    expect(passed.at(-1)).toBe(root);
    passed.slice(1).forEach((path, i) => expect(dirname(path)).toBe(passed[i]));
  });

  it("judge ancestors by the secure-path rule", () => {
    expect(ancestorProblem(asDir(0, 0o555), me)).toBeNull();
    expect(ancestorProblem(asDir(me, 0o755), me)).toBeNull();
    expect(ancestorProblem(asDir(0, 0o1777), me)).toBeNull();
    expect(ancestorProblem(asDir(me + 1, 0o755), me)).toContain("owned by another user");
    expect(ancestorProblem(asDir(0, 0o775), me)).toContain("not sticky");
    expect(ancestorProblem(asDir(me, 0o757), me)).toContain("not sticky");
    expect(ancestorProblem({ ...asDir(0, 0o755), isSymbolicLink: () => true }, me)).toContain("not a plain directory");
  });

  // A blocking open would stall the whole test process, beyond the reach of the test's own timer, so the reads run in a
  // child process that is killed if it has not finished in time: a regression fails the test instead of hanging it.
  it("refuse a FIFO or a socket in the store without blocking", () => {
    mkdirSync(join(root, "runs"));
    const fifo = join(root, "runs", "fifo.json"), socket = join(root, "runs", "socket.json");
    execFileSync("mkfifo", [fifo]);
    // A socket file stays in place after its listener has gone.
    const listener = spawnSync(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(socket)}, function () { process.exit(0); })`], { timeout: 10_000 });
    expect(listener.status).toBe(0);
    const script = `
      import { storeHas, storeList, storeRead } from ${JSON.stringify(join(ROOT, "scripts", "tuning", "store.ts"))};
      const attempt = f => { try { f(); return "accepted"; } catch (e) { return e.message; } };
      const files = ${JSON.stringify([fifo, socket])}, root = ${JSON.stringify(root)};
      console.log(JSON.stringify({ read: files.map(f => attempt(() => storeRead(root, f))), has: files.map(f => attempt(() => storeHas(root, f))),
        list: storeList(root, ${JSON.stringify(join(root, "runs"))}) }));`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
    expect(r.signal, "the store reads blocked and were killed").toBeNull();
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    for (const message of out.read) expect(message).not.toBe("accepted");
    expect(out.has).toEqual([expect.stringContaining("not a plain file"), expect.stringContaining("not a plain file")]);
    expect(out.list).toEqual([]);
  }, 30_000);

  it("are created by the harness with a mode only it can write, and the shared one sticky", () => {
    storeWrite(root, join(root, "a", "b", "c.json"), "{}");
    for (const dir of ["a", join("a", "b")]) expect(statSync(join(root, dir)).mode & 0o7777).toBe(0o755);
    storeSharedDir(root, join(root, "noise", "s"));
    expect(statSync(join(root, "noise")).mode & 0o7777).toBe(0o755);
    expect(statSync(join(root, "noise", "s")).mode & 0o7777).toBe(0o1777);
    // Outside the noise check, a sticky world-writable directory is refused like any other writable one.
    expect(() => storeWrite(root, join(root, "noise", "s", "x.json"), "{}")).toThrow("writable by group or others");
    storeWrite(root, join(root, "noise", "s", "x.json"), "{}", { shared: true });
    expect(storeReadText(root, join(root, "noise", "s", "x.json"), { shared: true })).toBe("{}");
  });

  it("refuse a link planted in the shared noise directory", () => {
    const dir = storeSharedDir(root, join(root, "noise", "s"));
    writeFileSync(join(root, "elsewhere.json"), "{}");
    symlinkSync(join(root, "elsewhere.json"), join(dir, "result-a.json"));
    expect(() => storeRead(root, join(dir, "result-a.json"), { shared: true })).toThrow();
    expect(storeList(root, dir, { shared: true })).toEqual([]);
  });
});
