/**
 * Launches the spectator client for capture: SwiftShader for evidence checks;
 * GPU-first for clip drivers. Playwright serves the built client
 * (web/dist) and recordings (out/recordings) served from disk through request
 * routing (no server), the
 * capture tools' real-time source saved BEFORE page.clock.install, and the clock
 * paused so time only moves when the capture tool steps it.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, normalize, resolve } from "node:path";
import { chromium, devices, webkit, type Browser, type BrowserContext, type Page } from "playwright-core";
import { PUBLIC_CONFIG, type SimConfig } from "../../src/sim/config.ts";
import { renderRules } from "../rules.ts";
import type { ClientInfo, FrameResult, SceneOptions } from "../src/main.ts";
import type { Antwar3dApi } from "../src/board3d/main3d.ts";
import type { Rect } from "../src/words.ts";
import { scale2Packets, storedHistory, storedRecording, type StoredRecording } from "./scale2-recording.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../..");
export const OUT_DIR = join(REPO_ROOT, "out");
export const WEB_DIR = join(REPO_ROOT, "web/dist");
export const RECORDING_DIR = join(OUT_DIR, "recordings");
export const HEADLESS_SHELL =
  process.env.HEADLESS_SHELL ?? join(homedir(), ".cache/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-linux64/chrome-headless-shell");
export const CHROMIUM_FLAGS = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"];
export const REQUIRED_RENDERER = "SwiftShader";
// localhost is a secure context (crypto.subtle for frame hashes); every request is answered by the route below.
const ORIGIN = "http://localhost:4718";

const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".bin": "application/octet-stream",
};

/**
 * Readers for the two client members window.__antwar.boardArea() and frameTimes(), that also read a
 * build from before them (9c689f1 and older), which a script loads through --dist, --baseline-dist or a live origin.
 * Each tests for the member when called, so after the script's own readiness wait; without window.__antwar they throw
 * as a direct call does.
 * - boardArea on an older build: the mounted HUD's window by that HUD's own rule at 9c689f1. The 3D deck (ui/deck/hud.ts
 *   230-235) clamps the window's top below the legend; the 2D and no-board HUD (ui/hud.ts 703-708) takes the lane off
 *   its bottom. Either falls back to the whole screen; so does no HUD, as Overlays.area() does.
 * - frameTimes on an older build: the ?frametime=1 readout element, .aw-frametimes, the base scripts read.
 */
export interface CaptureReaders {
  boardArea(): Rect;
  frameTimes(): string | null;
}

declare global {
  interface Window {
    __antwarCapture: CaptureReaders;
  }
}

/** Installed as an init script, so it is serialized: it may use nothing outside its own body. */
function installCaptureReaders(): void {
  const api = () => {
    if (!window.__antwar) throw new TypeError("window.__antwar is undefined");
    return window.__antwar;
  };
  const whole = () => ({ x0: 0, y0: 0, x1: window.innerWidth, y1: window.innerHeight });
  window.__antwarCapture = {
    boardArea() {
      const a = api();
      if (typeof a.boardArea === "function") return a.boardArea();
      const deck = document.querySelector(".d1-window");
      if (deck) {
        const r = deck.getBoundingClientRect();
        const top = Math.max(r.top, document.querySelector(".d1-legend")!.getBoundingClientRect().bottom);
        return r.width > 0 && r.bottom - top > 0 ? { x0: r.left, y0: top, x1: r.right, y1: r.bottom } : whole();
      }
      const hole = document.querySelector(".d2-window");
      if (hole) {
        const r = hole.getBoundingClientRect();
        const laneH = document.querySelector(".d2-lane")!.getBoundingClientRect().height;
        return r.width > 0 && r.height > laneH ? { x0: r.left, y0: r.top, x1: r.right, y1: r.bottom - laneH } : whole();
      }
      return whole();
    },
    frameTimes() {
      const a = api();
      if (typeof a.frameTimes === "function") return a.frameTimes();
      return document.querySelector(".aw-frametimes")?.textContent ?? null;
    },
  };
}

/** Give every page of the context window.__antwarCapture. */
export async function addCaptureReaders(context: BrowserContext): Promise<void> {
  await context.addInitScript(installCaptureReaders);
}

interface ChromiumLaunch { executable: string; flags: string[]; gpuRenderer?: string; clip?: true }
const launches = new WeakMap<Browser, ChromiumLaunch>();

/** Settings supplied to Chromium (not Playwright's own switches). */
export function chromiumLaunch(browser: Browser): ChromiumLaunch {
  return launches.get(browser) ?? { executable: HEADLESS_SHELL, flags: CHROMIUM_FLAGS };
}

/** A high-performance WebGL2 context still isn't proof of hardware: drivers can expose a software adapter. */
function hardwareRenderer(name: string): boolean {
  // Fail closed on masked strings, virtual/software adapters and unknown devices.
  if (/swiftshader|llvmpipe|softpipe|software|swrast|lavapipe|basic render|virtualbox|svga3d|virgl|warp\b|synthetic|emulat/i.test(name)) return false;
  return /\b(?:Apple (?:M\d+|A\d+|GPU)|NVIDIA|GeForce|Quadro|Radeon|Intel(?:\(R\))? (?:Arc|Iris|Xe|U?HD|Graphics)|Adreno|Mali|PowerVR)\b/i.test(name);
}

/** webgl false deliberately disables WebGL for evidence checks. Only clip capture probes the GPU. */
export async function launchBrowser(o: { webgl?: boolean; clip?: boolean } = {}): Promise<Browser> {
  if (o.clip && o.webgl === false) throw new Error("clip capture requires WebGL2");
  const executable = o.clip && process.platform === "darwin" && !process.env.HEADLESS_SHELL ? chromium.executablePath() : HEADLESS_SHELL;
  if (o.clip) {
    const flags = process.platform === "darwin" ? ["--use-angle=metal"] : ["--enable-gpu"];
    let candidate: Browser | undefined;
    let selected = false;
    try {
      candidate = await chromium.launch({ executablePath: executable, args: flags, ignoreDefaultArgs: ["--enable-unsafe-swiftshader"] });
      const page = await candidate.newPage();
      const name = await page.evaluate(() => {
        const gl = document.createElement("canvas").getContext("webgl2", { failIfMajorPerformanceCaveat: true });
        const ext = gl?.getExtension("WEBGL_debug_renderer_info");
        return gl && ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "";
      });
      await page.close();
      if (hardwareRenderer(name)) {
        launches.set(candidate, { executable, flags, clip: true, gpuRenderer: name });
        selected = true;
        return candidate;
      }
    } catch (error) {
      // Even a browser that cannot start a hardware context can still run the
      // original software launch. Do not hide an error in that second launch.
      console.warn("Hardware WebGL2 probe failed; trying SwiftShader:", error);
    } finally {
      if (candidate && !selected) await candidate.close();
    }
  }
  const flags = o.webgl === false ? [...CHROMIUM_FLAGS, "--disable-3d-apis"] : CHROMIUM_FLAGS;
  const browser = await chromium.launch({ executablePath: executable, args: flags });
  launches.set(browser, { executable, flags, ...(o.clip ? { clip: true } : {}) });
  return browser;
}

/**
 * The phone engine beside Chromium: Playwright WebKit under its
 * iPhone 15 profile (Safari user agent, 3x pixels, mobile viewport, touch), each phone scene at its own size. A WebKit
 * browser needs no SwiftShader; it runs the 3D board only where it has WebGL2.
 */
export const WEBKIT_DEVICE = "iPhone 15";
export function launchWebKit(): Promise<Browser> {
  return webkit.launch();
}
export const isWebKit = (browser: Browser): boolean => browser.browserType().name() === "webkit";
/** The prefix a WebKit pass puts on its stills and records: webkit-; Chromium has none. */
export const enginePrefix = (browser: Browser): string => (isWebKit(browser) ? "webkit-" : "");

export interface ClientPage {
  page: Page;
  info: ClientInfo;
  /** Page errors and console errors seen so far, in order. */
  errors: string[];
  /** render false: the board updates without drawing, for catching up. */
  frame(render?: boolean): Promise<FrameResult>;
  /** Advance Playwright's clock by ms (whole milliseconds). */
  advance(ms: number): Promise<void>;
  setOptions(o: SceneOptions): Promise<void>;
  close(): Promise<void>;
}

export interface OpenOptions {
  /** A recording in out/recordings, written by src/live/record.ts; ignored with replay. */
  recording: string;
  /** Open ?replay instead: it plays the newest stored match, which is `stored` (the bundled one is deleted). */
  replay?: boolean;
  /**
   * The one stored match the server's history lists and serves. With replay or emptyServer it defaults to an in-process
   * grid-scale-2 recording as long as the deleted bundled excerpt (1,801 messages); null serves empty history.
   */
  stored?: StoredRecording | null;
  /** Open the live page on an empty server instead: /live/status says idle and /live/current has no match. */
  emptyServer?: boolean;
  /** The server's finished-match recordings (/live/replays), which the masthead lists; none by default. */
  replays?: readonly { seq: number; match: number; replayId: string }[];
  width: number;
  height: number;
  /** The built client to serve; defaults to this checkout's web/dist (stills.ts serves an older build beside it). */
  webDir?: string;
  /**
   * An extra substring the WebGL renderer string must also contain. It can only
   * narrow the check: SwiftShader is always required.
   */
  requireRenderer?: string;
  /** Named in the address when given. The page has one board and no tilt-shift, and ignores both; an older build served
   * through webDir still obeys them. Kept until every script stops passing them. */
  tilt?: boolean;
  board?: "2d" | "3d";
  /** Requests whose path matches are aborted (a board whose code fails to load). */
  abort?: RegExp;
  /** A phone: mobile viewport and touch, so the page sees a coarse pointer (emulated-phone timing). */
  phone?: boolean;
  /** The rules the Rules page (/rules) is rendered with for this context, as the live server renders it from the match's; the public rules without. */
  rules?: SimConfig;
}

/** Registered before the fake clock. Only mask handoffs get native paints; game time stays paused. */
export function installClipIconClock(): void {
  const pending = new Set<Promise<void>>();
  const later = window.setTimeout.bind(window), cancel = window.clearTimeout.bind(window);
  window.__antwarClipIcons = {
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    begin() {
      let finished!: () => void;
      const p = new Promise<void>(resolve => { finished = resolve; });
      pending.add(p);
      return () => { pending.delete(p); finished(); };
    },
    async settled() {
      // Let the HUD's MutationObserver register handoffs for newly inserted icons first.
      await Promise.resolve();
      if (!pending.size) return;
      let timer = 0;
      const timeout = new Promise<never>((_, reject) => { timer = later(() => reject(new Error("clip icon handoff timed out")), 30_000); });
      try { while (pending.size) await Promise.race([Promise.all(pending), timeout]); } finally { cancel(timer); }
    },
  };
}

/**
 * A page with the client and recordings served from disk, the paused clock installed, and its
 * page and console errors collected (and logged) as they happen; goto the returned URL.
 */
let defaultStored: StoredRecording | undefined;
/** Made once, on first use: a full snapshot and 1,800 one-tick deltas of today's match. */
export function defaultStoredRecording(): StoredRecording {
  return defaultStored ??= storedRecording(scale2Packets(1801));
}

export async function servePage(browser: Browser, o: Pick<OpenOptions, "recording" | "replay" | "emptyServer" | "replays" | "stored" | "width" | "height" | "tilt" | "webDir" | "board" | "abort" | "phone" | "rules">): Promise<{ page: Page; errors: string[]; url: string }> {
  const stored = o.stored === undefined ? (o.replay || o.emptyServer ? defaultStoredRecording() : null) : o.stored;
  const viewport = { width: o.width, height: o.height };
  const context = await browser.newContext(isWebKit(browser) && o.phone ? { ...devices[WEBKIT_DEVICE], viewport } : { viewport, deviceScaleFactor: 1, ...(o.phone ? { isMobile: true, hasTouch: true } : {}) });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => {
    errors.push(`page error: ${e.message}`);
    console.error(`[page] ${e.message}`);
  });
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console error: ${m.text()}`);
  });
  // Must precede clock.install: a handle saved afterwards is the fake clock. On the context, so that WebKit, which
  // runs a context's init scripts before a page's, saves it before the clock's too.
  await context.addInitScript(() => {
    window.__antwarRealNow = performance.now.bind(performance);
  });
  if (launches.get(browser)?.clip && o.replay) await context.addInitScript(installClipIconClock);
  await addCaptureReaders(context);
  await page.clock.install({ time: 0 });
  await page.clock.pauseAt(1000);
  // The whole context is served, so a page the client opens beside itself (the Rules page, the tab stills) loads too.
  await context.route(`${ORIGIN}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (o.abort?.test(path)) return route.abort();
    // Match the real no-storage server; unrelated missing resources must still fail below.
    if (route.request().method() === "GET" && path === "/live/replays") {
      return route.fulfill({ status: 200, contentType: "application/json", headers: { "cache-control": "no-store" }, body: JSON.stringify({ replays: o.replays ?? [] }) });
    }
    // The stored-match history (replay.ts newestStoredReplay), the match's record and its recording.
    const history = stored && route.request().method() === "GET" ? storedHistory(path, stored) : null;
    if (history) return route.fulfill({ status: 200, contentType: history.type, headers: { "cache-control": "no-store" }, body: Buffer.from(history.body) });
    // Otherwise one empty page, as a server with no stored matches answers.
    if (route.request().method() === "GET" && path === "/matches") {
      return route.fulfill({ status: 200, contentType: "application/json", headers: { "cache-control": "no-store" }, body: JSON.stringify({ matches: [], nextPageToken: null }) });
    }
    if (o.emptyServer && path === "/live/status") {
      return route.fulfill({ status: 200, contentType: "application/json", headers: { "cache-control": "no-store" }, body: JSON.stringify({ kind: "idle", match: null }) });
    }
    if (path === "/rules") return route.fulfill({ body: renderRules(o.rules ?? PUBLIC_CONFIG), contentType: "text/html; charset=utf-8" });
    const file = path.startsWith("/recordings/") ? join(RECORDING_DIR, normalize(path.slice("/recordings/".length))) : join(o.webDir ?? WEB_DIR, normalize(path));
    try {
      await route.fulfill({ body: await readFile(file), contentType: TYPES[extname(file)] ?? "application/octet-stream" });
    } catch {
      await route.fulfill({ status: 404, body: "not found" });
    }
  });
  return { page, errors, url: `${ORIGIN}/index.html?${captureQuery(o)}` };
}

/** The capture page's address: its recording, or the replay, drawn only when the script steps it. */
export function captureQuery(o: Pick<OpenOptions, "recording" | "replay" | "emptyServer" | "tilt" | "board">): URLSearchParams {
  return new URLSearchParams({ ...(o.emptyServer ? {} : o.replay ? { replay: "" } : { recording: o.recording }), capture: "1",
    ...(o.tilt === undefined ? {} : { tilt: o.tilt ? "1" : "0" }), ...(o.board === undefined ? {} : { board: o.board }) });
}

export async function openClient(browser: Browser, o: OpenOptions): Promise<ClientPage> {
  const { page, errors, url } = await servePage(browser, o);
  const context = page.context();
  await page.goto(url);
  // The entry script loads the board's page module, which sets the API, after the load event.
  await page.waitForFunction(() => window.__antwar !== undefined);
  const info = await page.evaluate(() => window.__antwar.ready);
  const webKit = isWebKit(browser);
  const mismatch = webKit ? null : checkRenderer(info.rendererString, o.requireRenderer, browser);
  if (mismatch) {
    await context.close();
    throw mismatch;
  }
  if (!info.webgl2) {
    await context.close();
    throw new Error(`client is not on WebGL2 (renderer ${info.rendererName})`);
  }
  return {
    page,
    info,
    errors,
    frame: (render) => page.evaluate((r) => window.__antwar.frame(r), render),
    advance: (ms) => page.clock.runFor(ms),
    setOptions: (opts) => page.evaluate((x) => window.__antwar.setOptions(x), opts),
    close: () => context.close(),
  };
}

/**
 * Clip mode pins the client to the adapter actually probed; all other Chromium launches
 * must name SwiftShader. An extra requirement may only narrow either check.
 */
export function checkRenderer(rendererString: string, extra?: string, browser?: Browser): RendererMismatch | null {
  const gpu = browser && launches.get(browser)?.gpuRenderer;
  if (gpu && rendererString !== gpu) return new RendererMismatch(gpu, rendererString);
  for (const required of [gpu ?? REQUIRED_RENDERER, ...(extra ? [extra] : [])]) {
    if (!rendererString.includes(required)) return new RendererMismatch(required, rendererString);
  }
  return null;
}

export class RendererMismatch extends Error {
  readonly required: string;
  readonly actual: string;
  constructor(required: string, actual: string) {
    super(`WebGL renderer string "${actual}" does not contain "${required}"; refusing to capture (a software or other fallback cannot stand in as evidence)`);
    this.required = required;
    this.actual = actual;
  }
}

/** Advance a settled manual replay between saved frames. Keep exactly the original
 * round(j*d/n) state and quality samples. With no elapsed time first draw the settled state. */
export async function stepClipFrame(page: Page, from: number, to: number): Promise<FrameResult> {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from) throw new Error("invalid clip clocks");
  const d = to - from, n = Math.max(1, Math.ceil(d / 34));
  let pos = from;
  for (let j = 1; j <= n; ++j) {
    const next = from + Math.round(j * d / n);
    if (next > pos) await page.clock.runFor(next - pos);
    const result = await page.evaluate(async final => {
      const api = window.__antwar as Antwar3dApi;
      if (!api.clipSubstep) throw new Error("stepClipFrame requires a capture-mode replay");
      const result = final ? api.frame() : api.clipSubstep();
      await window.__antwarClipIcons?.settled();
      return result;
    }, j === n);
    if (result.clockMs !== next) throw new Error(`clip clock ${result.clockMs} != ${next}`);
    if (j === n) return result;
    pos = next;
  }
  throw new Error("no clip frame");
}

/** Clock time of frame k at fps, in whole ms, starting at the render delay so frame 0 shows tick 0. */
export function frameClockMs(k: number, fps: number, startMs: number): number {
  return startMs + Math.round((k * 1000) / fps);
}

/**
 * Scale a PNG down to `width` px wide in the browser (the bundled ffmpeg cannot
 * read PNG), losslessly from the full frame: used for the 1080p frame scaled to
 * 640 px wide that the readability evidence keeps.
 */
export async function scalePng(browser: Browser, png: Buffer, width: number, sourceWidth: number, sourceHeight: number): Promise<Buffer> {
  const height = Math.round((sourceHeight * width) / sourceWidth);
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.setContent(`<html><body style="margin:0;background:#000"><img style="display:block;width:${width}px;height:${height}px" src="data:image/png;base64,${png.toString("base64")}"></body></html>`);
  await page.waitForFunction(() => (document.querySelector("img") as HTMLImageElement).complete);
  const out = await page.screenshot({ type: "png" });
  await context.close();
  return out;
}
