import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { clear3dMarkersUrl, NO_BOARD_PARAM, RETRY_3D_DELAY_MS, RETRY_3D_PARAM, retry3dUrl, start3dWithRecovery, withoutBoardUrl } from "../../web/src/3d-recovery.ts";
import { install3dRecoveryMap } from "../../web/vite.config.ts";

const base = "https://example.test/watch?match=7&replay=recorded&lobby=private&x=1&x=2#invite=fixture-secret";
const module = { renderer: "fixture" };

function startup(href = base) {
  const state = { href, navigations: [] as string[] };
  const s = {
    load: vi.fn(async () => module),
    start: vi.fn(async (_loaded: typeof module) => {}),
    href: () => state.href,
    replace: vi.fn((next: string) => { state.href = next; state.navigations.push(next); }),
    clean: vi.fn(() => { state.href = clear3dMarkersUrl(state.href); }),
    wait: vi.fn(async (_ms: number) => {}),
  };
  return { state, s };
}

function identity(href: string) {
  const url = new URL(href);
  url.searchParams.delete(RETRY_3D_PARAM);
  url.searchParams.delete(NO_BOARD_PARAM);
  return { path: url.pathname, query: [...url.searchParams], hash: url.hash };
}

describe("fresh-document 3D loading recovery", () => {
  it("imports and starts once on success, removing internal state before initialization", async () => {
    const { s, state } = startup(retry3dUrl(base)!);
    s.start.mockImplementation(async (loaded) => {
      expect(loaded).toBe(module);
      expect(state.href).toBe(base);
    });
    await start3dWithRecovery(s);
    expect(s.load).toHaveBeenCalledTimes(1);
    expect(s.start).toHaveBeenCalledTimes(1);
    expect(s.wait).not.toHaveBeenCalled();
    expect(s.replace).not.toHaveBeenCalled();
  });

  it("a failed file navigates once, then a fresh document can genuinely load and start", async () => {
    const { s, state } = startup();
    s.load.mockRejectedValueOnce(new TypeError("module load failed"));
    await start3dWithRecovery(s);
    expect(s.load).toHaveBeenCalledTimes(1); // Never re-import a rejected graph in this document.
    expect(s.start).not.toHaveBeenCalled();
    expect(s.clean).not.toHaveBeenCalled();
    expect(s.wait).toHaveBeenCalledExactlyOnceWith(RETRY_3D_DELAY_MS);
    expect(state.navigations).toEqual([retry3dUrl(base)]);
    await start3dWithRecovery(s); // The next invocation represents the fresh document.
    expect(s.load).toHaveBeenCalledTimes(2);
    expect(s.start).toHaveBeenCalledExactlyOnceWith(module);
    expect(state.href).toBe(base);
  });

  it("exhaustion throws the original error, for a page without a board, without another retry", async () => {
    const { s, state } = startup();
    const failure = new TypeError("module load failed; status unknown");
    s.load.mockRejectedValue(failure);
    await start3dWithRecovery(s);
    await expect(start3dWithRecovery(s)).rejects.toBe(failure);
    expect(state.navigations).toHaveLength(1);
    expect(s.start).not.toHaveBeenCalled();
    expect(s.wait).toHaveBeenCalledTimes(1);
  });

  it("never retries initialization after a loaded renderer partially starts", async () => {
    const { s } = startup(retry3dUrl(base)!);
    const failure = new Error("renderer failed after canvas creation");
    s.start.mockRejectedValue(failure);
    await expect(start3dWithRecovery(s)).rejects.toBe(failure);
    expect(s.load).toHaveBeenCalledTimes(1);
    expect(s.start).toHaveBeenCalledTimes(1);
    expect(s.wait).not.toHaveBeenCalled();
    expect(s.replace).not.toHaveBeenCalled();
  });

  it("does not touch storage, even if reading it would throw", async () => {
    const storage = new Proxy({}, { get() { throw new Error("storage denied"); } });
    vi.stubGlobal("sessionStorage", storage);
    vi.stubGlobal("localStorage", storage);
    try {
      const { s } = startup();
      s.load.mockRejectedValueOnce(new TypeError("failed file"));
      await start3dWithRecovery(s);
      expect(s.replace).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it("does not repeatedly schedule navigation if a marked URL has duplicate or malformed markers", async () => {
    for (const suffix of ["", "=wrong", "=1&aw-3d-retry=1"]) {
      const href = `https://example.test/?aw-3d-retry${suffix}`;
      expect(retry3dUrl(href)).toBeNull();
      expect(new URL(clear3dMarkersUrl(href)).searchParams.has(RETRY_3D_PARAM)).toBe(false);
    }
  });
});

describe("the reload without a board", () => {
  it.each([
    base, "https://example.test/?replay#frame", "https://example.test/?board=2d&recording=fixture&capture=1",
    "https://example.test/?board=3d&board=3d&match=7&x=1&x=2#view",
  ])("preserves match/replay/lobby/query/hash, and its marker clears to the page's own address: %s", (href) => {
    const without = withoutBoardUrl(retry3dUrl(href)!);
    expect(identity(without)).toEqual(identity(href));
    expect(new URL(without).searchParams.getAll(NO_BOARD_PARAM)).toEqual(["1"]);
    expect(new URL(without).searchParams.has(RETRY_3D_PARAM)).toBe(false);
    expect(withoutBoardUrl(without)).toBe(without);
    // The viewer's own refresh is a plain 3D start again, with its automatic retry unspent.
    const cleared = clear3dMarkersUrl(without);
    expect(new URL(cleared).searchParams.has(NO_BOARD_PARAM)).toBe(false);
    expect(retry3dUrl(cleared)).not.toBeNull();
  });
});

describe("pre-entry graph refresh", () => {
  function install(href: string) {
    const inserted: { type?: string; id?: string; textContent?: string }[] = [];
    const doc = { baseURI: "https://example.test/spectator/index.html", createElement: vi.fn(() => ({})), currentScript: { after: (map: object) => inserted.push(map) } };
    vi.stubGlobal("location", { href });
    vi.stubGlobal("document", doc);
    try { install3dRecoveryMap(["./assets/main3d.js", "./assets/dependency.js"]); }
    finally { vi.unstubAllGlobals(); }
    return { inserted, doc };
  }
  it("does nothing for an ordinary load, an old board link or a page without a board", () => {
    for (const query of ["replay=1", "board=2d", `${NO_BOARD_PARAM}=1`]) {
      const { inserted, doc } = install(`https://example.test/?${query}`);
      expect(inserted).toHaveLength(0);
      expect(doc.createElement).not.toHaveBeenCalled();
    }
  });
  it("maps entry AND dependency to the same fresh identity on the retry", () => {
    const href = `https://example.test/?replay=1&${RETRY_3D_PARAM}=1#invite=not-an-asset-token`;
    const first = install(href).inserted[0]!;
    const second = install(href).inserted[0]!;
    expect(first).toMatchObject({ type: "importmap", id: "aw-3d-importmap" });
    const { imports } = JSON.parse(first.textContent!) as { imports: Record<string, string> };
    const tokens = Object.entries(imports).map(([original, target]) => {
      expect(original).toMatch(/^https:\/\/example.test\/spectator\/assets\//);
      const url = new URL(target);
      expect(url.pathname).toBe(new URL(original).pathname);
      expect(url.hash).toBe("");
      expect([...url.searchParams.keys()]).toEqual(["aw-3d-load"]);
      return url.searchParams.get("aw-3d-load");
    });
    expect(tokens).toHaveLength(2);
    expect(new Set(tokens).size).toBe(1);
    expect(first.textContent).not.toContain("invite");
    expect(second.textContent).not.toBe(first.textContent);
  });
});
