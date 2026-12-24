/**
 * The stills run's pages stay on the 3D board (web/capture/board-page.ts): an older build can start on 2D or reload onto it.
 * Also the emulated phone's record of the board's quality tiers (web/capture/stills.ts watchQuality).
 */
import type { Page } from "playwright-core";
import { afterEach, expect, it, vi } from "vitest";
import { boardStill, requireBoard } from "../../web/capture/board-page.ts";
import type { ClientPage } from "../../web/capture/browser.ts";
import { rowsLater } from "../../web/capture/empty-server.ts";
import { watchQuality } from "../../web/capture/stills.ts";
import { PASS_MS, TIERS } from "../../web/src/board3d/quality.ts";

afterEach(() => vi.unstubAllGlobals());

/** A page whose document starts on `renderer`; a reload swaps it. */
function pageOn(renderer: string, onShot: () => void = () => {}) {
  const load = (rendererName: string) => vi.stubGlobal("window", { __antwar: { ready: Promise.resolve({ rendererName }) } });
  load(renderer);
  const page = {
    waitForFunction: async () => {},
    evaluate: async (read: () => unknown) => read(),
    screenshot: async () => { onShot(); return Buffer.from("still"); },
  } as unknown as Page;
  return { page, load };
}

it("accepts the 3D board and refuses a page on the 2D board", async () => {
  await expect(requireBoard(pageOn("babylon 9.30.0 webgl2").page)).resolves.toEqual({ rendererName: "babylon 9.30.0 webgl2" });
  await expect(requireBoard(pageOn("webgl").page)).rejects.toThrow("not on the 3D board (renderer webgl)");
});

it("returns a still only while the page is still on the 3D board after the shot", async () => {
  const steady = pageOn("babylon 9.30.0 webgl2");
  await expect(boardStill(steady.page, {})).resolves.toEqual(Buffer.from("still"));
  const reloading = pageOn("babylon 9.30.0 webgl2", () => reloading.load("webgl"));
  await expect(boardStill(reloading.page, {})).rejects.toThrow("not on the 3D board");
});

it("fails when the page has no board at all", async () => {
  vi.stubGlobal("window", { __antwar: { ready: Promise.reject(new Error("The game view needs WebGL")) } });
  const page = { waitForFunction: async () => {}, evaluate: async (read: () => unknown) => read() } as unknown as Page;
  await expect(requireBoard(page)).rejects.toThrow("needs WebGL");
});

it("refuses the status line of a page that reloads onto 2D in the ten seconds after its last still", async () => {
  vi.stubGlobal("document", { querySelector: () => null, querySelectorAll: () => [] });
  const playing = (at: number, onto: string) => {
    const { page, load } = pageOn("babylon 9.30.0 webgl2");
    let played = 0;
    return { page, frame: async () => {}, advance: async (ms: number) => { if ((played += ms) === at) load(onto); } } as unknown as ClientPage;
  };
  await expect(rowsLater(playing(5000, "babylon 9.30.0 webgl2"))).resolves.toMatchObject({ label: null });
  await expect(rowsLater(playing(5000, "webgl"))).rejects.toThrow("not on the 3D board");
  await expect(rowsLater(playing(10_000, "webgl"))).rejects.toThrow("not on the 3D board");
});

/** 64 frames of a phone that starts at tier 1 and reads `tier` and `median` from frame `at` on. */
const phone = (at: number, tier: number, median: number) => {
  let drawn = 0;
  return watchQuality(async () => (drawn >= at ? { tier, median } : { tier: 1, median: null }), async () => { drawn++; }, () => drawn < 64);
};

it("records a step to the last tier that falls after the last ten-frame read", async () => {
  const last = TIERS.length - 1;
  for (const at of [60, 61, 64]) {
    const seen = await phone(at, last, 400);
    expect(seen.events.map((e) => e.tier)).toEqual([1, last]);
    expect(seen).toMatchObject({ frames: 64, steppedDown: true, heldSmooth: false });
  }
});

it("fails a slow phone that stops short of the last tier, and passes a smooth one", async () => {
  expect(await phone(61, TIERS.length - 2, 400)).toMatchObject({ steppedDown: false, heldSmooth: false });
  expect(await phone(61, 1, PASS_MS)).toMatchObject({ steppedDown: false, heldSmooth: true });
});
