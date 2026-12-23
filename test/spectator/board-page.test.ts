/** The stills run's pages stay on the 3D board (web/capture/board-page.ts): an older build can start on 2D or reload onto it. */
import type { Page } from "playwright-core";
import { afterEach, expect, it, vi } from "vitest";
import { boardStill, requireBoard } from "../../web/capture/board-page.ts";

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
