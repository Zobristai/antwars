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
