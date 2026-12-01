import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureLayers, compareSavedFrames } from "./clip-capture-compare.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { checkRenderer, CHROMIUM_FLAGS, launchBrowser, stepClipFrame } from "../../web/capture/browser.ts";
import { provenance } from "../../web/capture/capture.ts";
import type { Antwar3dApi } from "../../web/src/board3d/main3d.ts";

const gpu = "ANGLE (Apple, ANGLE Metal Renderer: Apple GPU, Unspecified Version)";
const software = "ANGLE (Google, SwiftShader driver)";
function fakeBrowser(adapter: string) {
  const page = { evaluate: vi.fn(async () => adapter), close: vi.fn() };
  return { newPage: vi.fn(async () => page), close: vi.fn(), version: () => "test" };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
describe("clip browser", () => {
  it("pins the real page to the probed adapter and records the GPU launch, not the fallback flags", async () => {
    const b = fakeBrowser(gpu), launch = vi.spyOn(chromium, "launch").mockResolvedValue(b as unknown as Browser);
    const browser = await launchBrowser({ clip: true });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch.mock.calls[0]![0]!.args).not.toContain("--use-angle=swiftshader");
    expect(provenance(browser).browser.flags).toEqual(launch.mock.calls[0]![0]!.args);
    expect(checkRenderer(gpu, "Metal", browser)).toBeNull();
    expect(checkRenderer(gpu, "absent", browser)).not.toBeNull();
    expect(checkRenderer(software, undefined, browser)).not.toBeNull();
    expect(checkRenderer(gpu)).not.toBeNull(); // independent software-only evidence
  });
  it("selects Metal and verifies the Apple adapter on macOS", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const metal = "ANGLE (Apple, ANGLE Metal Renderer: Apple M5 Max, Unspecified Version)";
    const launch = vi.spyOn(chromium, "launch").mockResolvedValue(fakeBrowser(metal) as unknown as Browser);
    const browser = await launchBrowser({ clip: true });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch.mock.calls[0]![0]).toMatchObject({
      executablePath: process.env.HEADLESS_SHELL ?? chromium.executablePath(), args: ["--use-angle=metal"],
    });
    expect(checkRenderer(metal, undefined, browser)).toBeNull();
    expect(checkRenderer("WebKit WebGL", undefined, browser)).not.toBeNull();
    expect(checkRenderer(software, undefined, browser)).not.toBeNull();
  });
  it("keeps the probed Intel Xe adapter", async () => {
    const xe = "ANGLE (Intel, Intel(R) Xe Graphics, OpenGL 4.6)";
    const probe = fakeBrowser(xe), launch = vi.spyOn(chromium, "launch").mockResolvedValue(probe as unknown as Browser);
    const browser = await launchBrowser({ clip: true });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(checkRenderer(xe, undefined, browser)).toBeNull();
    expect(checkRenderer(software, undefined, browser)).not.toBeNull();
  });
  it.each(["", "WebKit WebGL", "ANGLE (unknown device)", "WebGL 2.0", "ANGLE (Mesa, softpipe)", software, "Mesa llvmpipe", "ANGLE (Microsoft Basic Render Driver)"])("relaunches in verified SwiftShader on %j", async name => {
    const probe = fakeBrowser(name), fallback = fakeBrowser(software);
    const launch = vi.spyOn(chromium, "launch").mockResolvedValueOnce(probe as unknown as Browser).mockResolvedValueOnce(fallback as unknown as Browser);
    const browser = await launchBrowser({ clip: true });
    expect(probe.close).toHaveBeenCalledTimes(1);
    expect(launch.mock.calls[1]![0]!.args).toEqual(CHROMIUM_FLAGS);
    expect(provenance(browser).browser.flags).toEqual(CHROMIUM_FLAGS);
    expect(checkRenderer(software, undefined, browser)).toBeNull();
    expect(checkRenderer(gpu, undefined, browser)).not.toBeNull();
  });
  it("falls back if the hardware browser cannot launch", async () => {
    const fallback = fakeBrowser(software);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(chromium, "launch").mockRejectedValueOnce(new Error("GPU process failed")).mockResolvedValueOnce(fallback as unknown as Browser);
    const browser = await launchBrowser({ clip: true });
    expect(checkRenderer(software, undefined, browser)).toBeNull();
    expect(provenance(browser).browser.flags).toEqual(CHROMIUM_FLAGS);
  });
  it("does not probe in evidence or disabled-WebGL mode", async () => {
    const b = fakeBrowser(gpu), launch = vi.spyOn(chromium, "launch").mockResolvedValue(b as unknown as Browser);
    await launchBrowser(); await launchBrowser({ webgl: false });
    expect(b.newPage).not.toHaveBeenCalled();
    expect(launch.mock.calls.map(([o]) => o!.args)).toEqual([CHROMIUM_FLAGS, [...CHROMIUM_FLAGS, "--disable-3d-apis"]]);
  });
});

describe("saved frame clock", () => {
  it.each([[0, [0]], [34, [34]], [133, [33, 67, 100, 133]], [134, [34, 67, 101, 134]]])("preserves rounded samples for %i ms and paints only the last", async (d, expected) => {
    let clockMs = 0;
    const at: number[] = [];
    const sample = () => { at.push(clockMs); return { clockMs }; };
    const api = { frame: vi.fn(sample), clipSubstep: vi.fn(sample) };
    vi.stubGlobal("window", { __antwar: api });
    const page = { clock: { runFor: (ms: number) => { clockMs += ms; } }, evaluate: (fn: (final: boolean) => unknown, arg: boolean) => fn(arg) };
    expect(await stepClipFrame(page as unknown as Page, 0, d as number)).toEqual({ clockMs: d });
    expect(at).toEqual(expected); expect(api.frame).toHaveBeenCalledTimes(1); expect(api.clipSubstep).toHaveBeenCalledTimes(at.length - 1);
  });
  it("refuses a non-capture board rather than silently painting it", async () => {
    vi.stubGlobal("window", { __antwar: {} as Antwar3dApi });
    const page = { evaluate: (fn: (final: boolean) => unknown) => fn(true) };
    await expect(stepClipFrame(page as unknown as Page, 0, 0)).rejects.toThrow("capture-mode 3D replay");
  });
});

// Exercise the actual PNG comparison, not a second implementation of its gate.
it("only admits coordinates observed between controls, even if another frame has more differences", () => {
  const { PNG } = createRequire(import.meta.url)("playwright-core/lib/utilsBundle");
  const dir = mkdtempSync(join(tmpdir(), "clip-pixels-"));
  function save(mode: string, k: number, red: number[]) {
    const img = new PNG({ width: 2, height: 2 });
    for (let i = 0; i < 4; i++) img.data.writeUInt32BE(red.includes(i) ? 0xff0000ff : 0xff, i * 4);
    writeFileSync(join(dir, `${mode}-${k}.board.png`), PNG.sync.write(img));
    writeFileSync(join(dir, `${mode}-${k}.dom.json`), "[]");
  }
  try {
    for (const k of [0, 1]) save("before", k, []);
    save("control", 0, []); save("control", 1, [0, 1]);
    save("after", 1, []); save("after", 0, [2]); // one difference, but outside both control positions
    expect(() => compareSavedFrames(dir, 2)).toThrow("frame 0: differing pixels outside control coordinates: [[0,1]]");
    save("after", 0, [1]); // control varied here on the other frame
    expect(compareSavedFrames(dir, 2).frames[0]?.outsideControl).toEqual([]);
    writeFileSync(join(dir, "after-0.dom.json"), "[1]");
    expect(() => compareSavedFrames(dir, 2)).toThrow("frame 0: after overlay DOM differs");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("hides only DOM paint for the board image and reads the unmodified overlay state", async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROME_BIN ?? (process.platform === "darwin" ? chromium.executablePath() : "/opt/chrome-for-testing/chrome-linux64/chrome") });
  try {
    const page = await b.newPage({ viewport: { width: 100, height: 100 } });
    const crop = { x: 0, y: 0, width: 100, height: 100 };
    await page.setContent('<style>canvas,aside {position:fixed;inset:0} aside {background:red}</style><canvas width="100" height="100"></canvas><canvas width="100" height="100"></canvas><aside class="d1-hud"><span>hatch</span><svg><circle stroke-dasharray="5 3"/></svg></aside>');
    await page.evaluate(() => { const ctx = document.querySelector("canvas")!.getContext("2d")!; ctx.fillStyle = "blue"; ctx.fillRect(0, 0, 100, 100); });
    const visible = await page.screenshot(), a = await captureLayers(page, crop);
    expect(await page.screenshot()).toEqual(visible); // diagnostic style was removed
    const { PNG } = createRequire(import.meta.url)("playwright-core/lib/utilsBundle");
    expect([...PNG.sync.read(a.board).data.subarray(0, 4)]).toEqual([0, 0, 255, 255]);
    await page.locator("circle").evaluate(el => el.setAttribute("stroke-dasharray", "4 4"));
    await page.locator("span").evaluate(el => { el.textContent = "ready"; el.setAttribute("hidden", ""); });
    const c = await captureLayers(page, crop);
    expect(c.board).toEqual(a.board); expect(c.dom).not.toEqual(a.dom);
    expect(c.dom.at(-1)!.markup).toContain('stroke-dasharray="4 4"');
    expect(c.dom.at(-1)!.markup).toContain("ready"); expect(c.dom.at(-1)!.state[1]![0]).toBe(false);
    await page.locator("svg").evaluate(el => { el.innerHTML = '<g data-icon-layer=""><defs><mask id="aw-icon-mask-9"/><mask id="aw-icon-mask-10"/></defs><rect mask="url(#aw-icon-mask-9)"/></g>'; });
    const linked = (await captureLayers(page, crop)).dom;
    await page.locator("mask").first().evaluate(el => { el.id = "aw-icon-mask-57"; });
    await page.locator("rect").evaluate(el => el.setAttribute("mask", "url(#aw-icon-mask-57)"));
    expect((await captureLayers(page, crop)).dom).toEqual(linked); // same definition under a different name
    await page.locator("rect").evaluate(el => el.setAttribute("mask", "url(#aw-icon-mask-10)"));
    expect((await captureLayers(page, crop)).dom).not.toEqual(linked); // different definition
  } finally { await b.close(); }
});
