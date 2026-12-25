// What stands in the board's place when the 3D board cannot run, on the built site in a real browser: the needs-WebGL
// message without WebGL, one reload after a lost graphics context, and the couldn't-start sentence once the board has failed. In
// every case the rest of the replay works, at the same position.
import { resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { unpackMessages } from "../../src/live/snapshot.ts";
import { sseFrame } from "../../src/live/hub.ts";
import { boardReadiness, FREE_FOR_ALL_REPLAY, GROUPED_SEATS_REPLAY, viewport } from "../../web/render-check/check.ts";
import { ORIGIN, readFixtures, readSnapshot, serveSite } from "../../web/render-check/serve.ts";
import { retry3dUrl, withoutBoardUrl } from "../../web/src/3d-recovery.ts";
import { REPLAY_POSITION_KEY } from "../../web/src/source.ts";
import { PAGE_COPY } from "../../web/src/story.ts";
import { BOARD_FAILED_TEXT, CONTEXT_LOST_KEY, NEEDS_WEBGL_HEADING, NEEDS_WEBGL_TEXT } from "../../web/src/webgl2.ts";

const web = resolve(import.meta.dirname, "../../web");
const SLIDER = 'input[aria-label="Replay position"]';
/** Short: a seek draws every batch of the recording on its way, and software-drawn 3D can take seconds a frame. */
const SEEK_MS = 2000;
const TIMEOUT = 120_000;
/** SwiftShader can fall over a minute behind on a busy machine, and the page then freezes, even after its controls say a seek has
 * landed. So each test's first seek may take this long to land, and so may the reload that follows it on a 3D board. */
const SLOW_DRAW_MS = 90_000;
/** A test's limit with one such wait, and with both: a minute more for each, past Playwright's own 30 seconds. */
const SEEK_TIMEOUT = TIMEOUT + 60_000, SEEK_AND_RELOAD_TIMEOUT = SEEK_TIMEOUT + 60_000;
const NOW = new Date("2026-12-01T00:00:00Z");
const launch = (flags: string[]) => chromium.launch({ executablePath: process.env.CHROME_BIN ?? "/opt/chrome-for-testing/chrome-linux64/chrome", args: ["--no-sandbox", ...flags] });

let withWebgl: Browser, withoutWebgl: Browser;
beforeAll(async () => {
  [withWebgl, withoutWebgl] = await Promise.all([launch(["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]), launch(["--disable-3d-apis"])]);
});
afterAll(async () => { await Promise.all([withWebgl?.close(), withoutWebgl?.close()]); });

async function open(browser: Browser, width: number, prepare: (page: Page) => Promise<unknown> = async () => {}, query = `?replay=${FREE_FOR_ALL_REPLAY}`, slowClock = false) {
  const context = await browser.newContext({ ...viewport(width), reducedMotion: "reduce" });
  // One wall-clock instant: however slowly the board loads, the time since a loss is what the test says.
  await context.clock.setFixedTime(NOW);
  await serveSite(context, { dist: resolve(web, "dist"), snapshot: await readSnapshot(), fixtures: await readFixtures([resolve(web, "render-check/fixtures.json")]), rulesPage: () => "" });
  const page = await context.newPage();
  // Run the animation clock for a second on first load. Freeze it from the start on recovery:
  // playback can now move past the saved position before the slider knows the length and can show it.
  // A slow clock is still running, for seconds more, when the slider first works, as on a busy machine.
  await page.addInitScript(([selector, slow, positionKey]) => {
    let t = sessionStorage.getItem(positionKey) ? 1000 : 0;
    Object.defineProperty(performance, "now", { value: () => t, configurable: true });
    const works = () => Number(document.querySelector<HTMLInputElement>(selector)?.max) > 0;
    const run = () => { if (t < 1000) { t += !slow || t < 500 ? 50 : works() ? 2 : 0; requestAnimationFrame(run); } };
    requestAnimationFrame(run);
  }, [SLIDER, slowClock, REPLAY_POSITION_KEY] as const);
  const documents: string[] = [];
  page.on("request", request => { if (request.isNavigationRequest()) documents.push(request.url()); });
  await prepare(page);
  await page.goto(`${ORIGIN}/${query}`);
  return { page, documents, close: () => context.close() };
}

const FAILED_PANEL = "#aw-waiting";
const failedPanel = (page: Page) => page.waitForFunction(([selector, text]) =>
  document.querySelector(selector!)?.firstElementChild?.textContent === text, [FAILED_PANEL, BOARD_FAILED_TEXT] as const);
/** The address a page is reloaded at once its board has failed. */
const WITHOUT_BOARD = new URL(withoutBoardUrl(`${ORIGIN}/?replay=${FREE_FOR_ALL_REPLAY}`)).search;
const position = (page: Page) => page.locator(SLIDER).inputValue().then(Number);
const seekable = (page: Page) => page.waitForFunction(selector => Number(document.querySelector<HTMLInputElement>(selector)?.max) > 0, SLIDER);
const landed = (page: Page, ms: number, timeout?: number) => page.waitForFunction(([selector, ms]) =>
  document.querySelector<HTMLInputElement>(selector as string)?.value === String(ms) && !!document.querySelector('.aw-replay-controls[aria-busy="false"]'), [SLIDER, ms] as const, { timeout });
/** The score shows the match's figures (Territory, from every recording's board). */
const scored = (page: Page) => expect.poll(() => page.locator(".sb-gauge").filter({ hasText: "Territory" }).locator(".sb-value").first().textContent()).toMatch(/\d/);
/** The page's animation clock has stopped: from here on only a seek moves the replay. */
const stopped = (page: Page) => page.waitForFunction(() => performance.now() >= 1000);
const seek = async (page: Page, ms: number, landingTimeout?: number) => {
  await seekable(page);
  // Until the clock stops the replay plays on, past the position it was sent to.
  await stopped(page);
  // The controls say they are seeking from the page's next frame on: before it, the seek could be taken for landed.
  await page.locator(SLIDER).evaluate((el, ms) => new Promise(next => { const input = el as HTMLInputElement; input.value = String(ms); input.dispatchEvent(new Event("change", { bubbles: true })); requestAnimationFrame(next); }), ms);
  await landed(page, ms, landingTimeout);
};
const firstSeek = (page: Page) => seek(page, SEEK_MS, SLOW_DRAW_MS);
const renderer = async (page: Page) => {
  await page.waitForFunction(() => !!window.__antwar);
  expect(await boardReadiness(page, 60_000)).toEqual({ state: "ready" });
  return page.evaluate(async () => (await window.__antwar.ready).rendererName);
};
const loseContext = (page: Page) => page.locator("canvas").first().evaluate(el =>
  (el as HTMLCanvasElement).getContext("webgl2")!.getExtension("WEBGL_lose_context")!.loseContext());

/** Every visible word inside the board's window, whatever element holds it, and how many canvases the page has. */
const boardArea = (page: Page) => page.evaluate(() => {
  const area = window.__antwar.boardArea(), words: string[] = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const el = node.parentElement!;
    if (!node.textContent!.trim() || /^(SCRIPT|STYLE|OPTION)$/.test(el.tagName) || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
    const range = document.createRange(); range.selectNodeContents(node);
    if ([...range.getClientRects()].some(r => r.right > area.x0 && r.left < area.x1 && r.bottom > area.y0 + 1 && r.top < area.y1 - 1)) words.push(node.textContent!.trim());
  }
  return { words, canvases: document.querySelectorAll("canvas").length, width: area.x1 - area.x0 };
});

/** The page runs without a board at `ms`: only the couldn't-start sentence in the board's area, and the score, slider and speed work. */
async function worksWithoutBoard(page: Page, ms: number) {
  await page.locator(".d1-hud").waitFor({ state: "visible" });
  await landed(page, ms);
  const area = await boardArea(page);
  expect(area).toMatchObject({ words: ["The 3D board couldn't start in this browser. Try reloading."], canvases: 0 });
  // Whole, over the board's window, and in the needs-WebGL message's panel style.
  expect(await page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>(".d1-frame > .aw-waiting")!, p = panel.getBoundingClientRect(), w = document.querySelector(".d1-window")!.getBoundingClientRect();
    const style = getComputedStyle(panel);
    return { inside: p.left >= w.left && p.right <= w.right && p.top >= w.top && p.bottom <= w.bottom, whole: panel.scrollHeight <= panel.clientHeight,
      align: style.textAlign, filled: style.backgroundColor !== "rgba(0, 0, 0, 0)", outlined: style.boxShadow !== "none" };
  })).toEqual({ inside: true, whole: true, align: "left", filled: true, outlined: true });
  expect(area.width).toBeGreaterThan(300);
  expect(await page.locator(".aw-waiting").count()).toBe(1);
  await scored(page);
  expect(await page.locator(".d1-controls").isVisible()).toBe(false);
  await seek(page, 5000);
  await page.locator('select[aria-label="Replay speed"]').selectOption({ index: 1 });
}

it.each([1280, 390])("without WebGL at %i px the message stands in the board's frame and the replay works", async width => {
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  const { page, documents, close } = await open(withoutWebgl, width, page => page.route("**/replays/*", async route => { await held; await route.fallback(); }));
  try {
    const message = page.locator("[data-needs-webgl]");
    const shown = async () => {
      expect(await message.locator("p").allTextContents()).toEqual([NEEDS_WEBGL_HEADING, NEEDS_WEBGL_TEXT]);
      expect(await page.getByText("Connecting…").filter({ visible: true }).count()).toBe(0);
    };
    await message.waitFor({ state: "visible" });
    await shown();
    release();
    await seekable(page);
    await shown();
    const box = await page.evaluate(() => {
      const at = (selector: string) => { const { left, right, top, bottom } = document.querySelector(selector)!.getBoundingClientRect(); return { left, right, top, bottom }; };
      const panel = document.querySelector<HTMLElement>("[data-needs-webgl]")!;
      return { window: at(".d1-window"), message: at("[data-needs-webgl]"), whole: panel.scrollHeight <= panel.clientHeight, exposed: !panel.closest("[aria-hidden]") };
    });
    expect(box.message.left).toBeGreaterThanOrEqual(box.window.left);
    expect(box.message.right).toBeLessThanOrEqual(box.window.right);
    expect(box.message.top).toBeGreaterThanOrEqual(box.window.top);
    expect(box.message.bottom).toBeLessThanOrEqual(box.window.bottom);
    expect(box).toMatchObject({ whole: true, exposed: true });
    // Nothing covers the slider: a tap or click where it is drawn seeks.
    const slider = (await page.locator(SLIDER).boundingBox())!;
    const x = slider.x + slider.width * 0.6, y = slider.y + slider.height / 2;
    expect(await page.evaluate(([x, y, selector]) => document.elementFromPoint(x as number, y as number)?.matches(selector as string), [x, y, SLIDER] as const)).toBe(true);
    const before = await position(page);
    if (width < 600) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y);
    await expect.poll(() => position(page)).toBeGreaterThan(before + 1000);
    await page.waitForFunction(() => !!document.querySelector('.aw-replay-controls[aria-busy="false"]'), undefined, { timeout: SLOW_DRAW_MS });
    await scored(page);
    expect(await page.locator(".d1-controls").isVisible()).toBe(false);
    if (width < 600) await page.locator(".d1-pages").click();
    await expect.poll(() => page.locator("#d1-site-pages").getByText("Matches", { exact: true }).isVisible()).toBe(true);
    await shown();
    expect(documents).toHaveLength(1);
  } finally { release(); await close(); }
}, SEEK_TIMEOUT);

it("an old 2D link opens the 3D board, with no control or link for another board", async () => {
  const { page, documents, close } = await open(withWebgl, 390, undefined, `?replay=${FREE_FOR_ALL_REPLAY}&board=2d`);
  try {
    expect(await renderer(page)).toMatch(/^babylon /);
    expect(documents).toHaveLength(1);
    expect(await page.locator(".d1-controls").locator("button, a").evaluateAll(all => all.map(el => el.getAttribute("aria-label")))).toEqual(["Whole board, from above", PAGE_COPY.zoomOut, PAGE_COPY.zoomIn]);
    expect(await page.locator('a[href*="board="]').count()).toBe(0);
  } finally { await close(); }
}, TIMEOUT);

/** A lost context as the page records it, on the replay's own page. */
const loss = (replay: string, at: number) => ({ match: replay, address: `/?replay=${replay}`, at });

it("a lost graphics context reloads on 3D at the same position, and is remembered", async () => {
  const { page, documents, close } = await open(withWebgl, 390);
  try {
    expect(await renderer(page)).toMatch(/^babylon /);
    await firstSeek(page);
    const address = page.url();
    await Promise.all([page.waitForEvent("load", { timeout: SLOW_DRAW_MS }), loseContext(page)]);
    expect(await renderer(page)).toMatch(/^babylon /);
    await landed(page, SEEK_MS);
    expect(documents).toEqual([address, address]);
    expect(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)!), CONTEXT_LOST_KEY)).toEqual([loss(FREE_FOR_ALL_REPLAY, NOW.getTime())]);
  } finally { await close(); }
}, SEEK_AND_RELOAD_TIMEOUT);

it("a loss while the replay length loads shows no earlier frame before resuming", async () => {
  // Let each document play the recording, but hold its independent read for the length.
  const length = Promise.withResolvers<void>();
  const { page, documents, close } = await open(withWebgl, 390, async page => {
    let playback = true;
    page.on("framenavigated", () => { playback = true; });
    await page.route("**/replays/*", async route => {
      if (playback) playback = false;
      else await length.promise;
      await route.fallback();
    });
  }, `?replay=${FREE_FOR_ALL_REPLAY}&capture=1`);
  const fullBatch = () => page.waitForFunction(() => window.__antwar.recording()?.stats.bufferedMessages === 20);
  const step = () => page.evaluate(() => window.__antwar.frame().playbackTick);
  try {
    expect(await renderer(page)).toMatch(/^babylon /);
    await fullBatch();
    // Play past one batch with the animation clock; the slider cannot seek yet.
    const start = await step();
    for (let i = 0; i < 10; i++) {
      await fullBatch();
      await page.evaluate(() => {
        const next = performance.now() + 250;
        Object.defineProperty(performance, "now", { value: () => next });
        window.__antwar.frame(false);
      });
    }
    const before = await step();
    expect(before).toBeGreaterThan(start + 20);
    expect(await page.locator(SLIDER).isDisabled()).toBe(true);
    const address = page.url();
    await Promise.all([page.waitForEvent("load"), loseContext(page)]);
    expect(await renderer(page)).toMatch(/^babylon /);
    expect(documents).toEqual([address, address]);
    await stopped(page);
    await fullBatch();
    await step();
    expect(await page.evaluate(() => window.__antwar.board()?.tick)).toBeUndefined();
    expect(await page.locator("#aw-waiting").isVisible()).toBe(true);
    await fullBatch();
    expect(await step()).toBe(before);
    expect(await page.locator("#aw-waiting").isVisible()).toBe(false);
    expect(await page.locator(SLIDER).isDisabled()).toBe(true);
    length.resolve();
    await page.waitForFunction(() => window.__antwar.recording()!.lastTick < Infinity);
    expect(await step()).toBe(before);
    expect(await page.locator(SLIDER).isEnabled()).toBe(true);
  } finally { length.resolve(); await close(); }
}, TIMEOUT);

it("a graphics context lost again within a minute is not reloaded on 3D: the board's area says it couldn't start, at the same position", async () => {
  // The loss the page before this one remembered.
  const { page, documents, close } = await open(withWebgl, 390, page => page.addInitScript(([key, at]) => sessionStorage.setItem(key!, at!), [CONTEXT_LOST_KEY, JSON.stringify([loss(FREE_FOR_ALL_REPLAY, NOW.getTime() - 59_000)])]));
  try {
    expect(await renderer(page)).toMatch(/^babylon /);
    await firstSeek(page);
    const address = page.url();
    await Promise.all([page.waitForEvent("load", { timeout: SLOW_DRAW_MS }), loseContext(page)]);
    expect(documents).toEqual([address, withoutBoardUrl(address)]);
    await worksWithoutBoard(page, SEEK_MS);
    expect(documents).toEqual([address, withoutBoardUrl(address)]);
    expect(page.url()).toBe(address);
  } finally { await close(); }
}, SEEK_AND_RELOAD_TIMEOUT);

it("a graphics context lost on the next replay opened in the tab within a minute is that replay's first and reloads on 3D; back on the first replay, it is the second", async () => {
  const { page, documents, close } = await open(withWebgl, 390);
  try {
    for (const replay of [FREE_FOR_ALL_REPLAY, GROUPED_SEATS_REPLAY]) {
      const address = `${ORIGIN}/?replay=${replay}`;
      if (page.url() !== address) await page.goto(address);
      expect(await renderer(page)).toMatch(/^babylon /);
      await Promise.all([page.waitForEvent("load"), loseContext(page)]);
      expect(await renderer(page)).toMatch(/^babylon /);
      expect(documents.splice(0)).toEqual([address, address]);
    }
    const first = `${ORIGIN}/?replay=${FREE_FOR_ALL_REPLAY}`;
    await page.goto(first);
    expect(await renderer(page)).toMatch(/^babylon /);
    await Promise.all([page.waitForEvent("load"), loseContext(page)]);
    await failedPanel(page);
    expect(documents).toEqual([first, withoutBoardUrl(first)]);
  } finally { await close(); }
}, TIMEOUT);

it("a board that throws while running says it couldn't start, at the same position", async () => {
  const { page, close } = await open(withWebgl, 390);
  try {
    expect(await renderer(page)).toMatch(/^babylon /);
    await firstSeek(page);
    const address = page.url();
    // The next drawn frame reads the window's size and throws.
    await Promise.all([page.waitForEvent("load", { timeout: SLOW_DRAW_MS }), page.evaluate(() => {
      Object.defineProperty(window, "innerWidth", { get() { throw new Error("thrown by the test"); } });
      window.dispatchEvent(new Event("resize"));
    })]);
    await worksWithoutBoard(page, SEEK_MS);
    expect(page.url()).toBe(address);
  } finally { await close(); }
}, SEEK_AND_RELOAD_TIMEOUT);

it("the viewer's own refresh of a page without its failed board tries 3D again", async () => {
  const { page, close } = await open(withWebgl, 390, undefined, WITHOUT_BOARD);
  try {
    await failedPanel(page);
    await page.reload();
    expect(await renderer(page)).toMatch(/^babylon /);
  } finally { await close(); }
}, TIMEOUT);

/** From here on, no canvas of the page's next documents gets a WebGL context. */
const refuseWebgl = (page: Page) => page.addInitScript(() => {
  const real = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: Parameters<typeof real>) {
    return /webgl/.test(args[0]) ? null : real.apply(this, args);
  } as typeof real;
});

it("when the browser gives no new context after a loss, the board's area still says the board couldn't start, not that WebGL is off", async () => {
  const { page, close } = await open(withWebgl, 390);
  try {
    expect(await renderer(page)).toMatch(/^babylon /);
    await firstSeek(page);
    await refuseWebgl(page);
    await Promise.all([page.waitForEvent("load", { timeout: SLOW_DRAW_MS }), loseContext(page)]);
    await worksWithoutBoard(page, SEEK_MS);
  } finally { await close(); }
}, SEEK_AND_RELOAD_TIMEOUT);

it("a page reloaded without its failed board says the board couldn't start, though the browser now gives no context", async () => {
  const { page, close } = await open(withoutWebgl, 390, undefined, WITHOUT_BOARD, true);
  try {
    await firstSeek(page);
    // A clock that ran on after the seek would have moved the replay past it by now.
    await stopped(page);
    await worksWithoutBoard(page, SEEK_MS);
  } finally { await close(); }
}, SEEK_TIMEOUT);

const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

it("a failed board is said at once, while a live match has not sent its first frame, and loading words never replace it", async () => {
  const { page, close } = await open(withWebgl, 390, async page => {
    await page.route("**/assets/main3d-*", route => route.abort());
    await page.route("**/watch/status/soon", route => route.fulfill(json({ lobbyId: "soon", started: true, playbackFinished: false, delaySeconds: 60 })));
    await page.route("**/watch/live/soon?*", () => {}); // Its delayed stream has released nothing yet.
  }, "?lobby=soon");
  try {
    await failedPanel(page);
    // The status is read when nothing has arrived in the first seconds; then an ordinary page says the match is starting.
    await page.waitForTimeout(6000);
    expect(await page.locator(FAILED_PANEL).isVisible()).toBe(true);
    expect(await page.locator(`${FAILED_PANEL} p`).allTextContents()).toEqual([BOARD_FAILED_TEXT]);
    expect(await page.getByText(/Connecting…|Live match starting/).filter({ visible: true }).count()).toBe(0);
  } finally { await close(); }
}, TIMEOUT);

it("a live match Watch chose stays the match when the board fails after its stream has opened", async () => {
  const recording = (await readFixtures([resolve(web, "render-check/fixtures.json")]))[`/replays/${FREE_FOR_ALL_REPLAY}`]!.bytes!;
  const body = unpackMessages(recording).slice(0, 5).map(sseFrame).join("");
  const streams: string[] = [];
  const { page, documents, close } = await open(withWebgl, 390, async page => {
    await page.route("**/watch/catalog", route => route.fulfill(json({ matches: ["first", "last"].map(lobbyId => ({ lobbyId, startedAt: 0, rated: false, delaySeconds: 0 })), lobbies: [] })));
    await page.route("**/watch/live/*", route => { streams.push(new URL(route.request().url()).pathname.split("/").at(-1)!); return route.fulfill({ status: 200, contentType: "text/event-stream", body }); });
    await page.addInitScript(() => {
      // Left to chance, the first document watches the first match and every later one the last.
      const seen = sessionStorage.getItem("test-documents");
      sessionStorage.setItem("test-documents", "1");
      Math.random = () => seen ? 0.99 : 0;
      // The page's probe, the board and the overlay library's own probe get a context (refused that one, the library draws
      // in 2D and the board runs); the overlay's canvas, made once the stream has opened, does not.
      const real = HTMLCanvasElement.prototype.getContext, given = new Set<HTMLCanvasElement>();
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: Parameters<typeof real>) {
        if (!/webgl/.test(args[0])) return real.apply(this, args);
        if (given.size >= 3 && !given.has(this)) return null;
        given.add(this);
        return real.apply(this, args);
      } as typeof real;
    });
  }, "?watch=1");
  try {
    await page.locator(".d1-frame > .aw-waiting").waitFor({ state: "visible" });
    expect((await boardArea(page)).words).toEqual([BOARD_FAILED_TEXT]);
    expect(documents).toEqual([page.url(), withoutBoardUrl(page.url())]);
    expect(streams.length).toBeGreaterThanOrEqual(2);
    expect(new Set(streams)).toEqual(new Set(["first"]));
  } finally { await close(); }
}, TIMEOUT);

it("a context lost before Watch's match sends its first frame counts against that match, not the next one Watch opens", async () => {
  const recording = (await readFixtures([resolve(web, "render-check/fixtures.json")]))[`/replays/${FREE_FOR_ALL_REPLAY}`]!.bytes!;
  const body = unpackMessages(recording).slice(0, 5).map(sseFrame).join("");
  let listed = "silent";
  const streams: string[] = [];
  const { page, documents, close } = await open(withWebgl, 390, async page => {
    await page.route("**/watch/catalog", route => route.fulfill(json({ matches: [{ lobbyId: listed, startedAt: 0, rated: false, delaySeconds: 0 }], lobbies: [] })));
    await page.route("**/watch/live/*", route => {
      const lobby = new URL(route.request().url()).pathname.split("/").at(-1)!;
      streams.push(lobby);
      // The silent match's stream opens and sends nothing.
      return lobby === "silent" ? undefined : route.fulfill({ status: 200, contentType: "text/event-stream", body });
    });
  }, "?watch=1");
  const address = `${ORIGIN}/?watch=1`;
  /** Watch has chosen the match and asked for its stream; one that sends frames is on the board. */
  const watching = async (lobby: string) => {
    await expect.poll(() => streams, { timeout: 60_000 }).toContain(lobby);
    if (lobby !== "silent") expect(await renderer(page)).toMatch(/^babylon /);
  };
  const lose = async () => {
    documents.length = streams.length = 0;
    await Promise.all([page.waitForEvent("load"), loseContext(page)]);
  };
  const openWatch = async (lobby: string) => {
    listed = lobby; streams.length = 0;
    await page.goto(address);
    await watching(lobby);
  };
  try {
    await watching("silent");
    await lose();
    await watching("silent");
    expect(documents).toEqual([address]);

    await openWatch("playing");
    await lose();
    await watching("playing");
    expect(documents).toEqual([address]);

    await openWatch("silent");
    await lose();
    await failedPanel(page);
    expect(documents).toEqual([withoutBoardUrl(address)]);
  } finally { await close(); }
}, TIMEOUT);

it("a context lost on Watch, then on the same match's own link while the fonts are still loading, is that match's second", async () => {
  const recording = (await readFixtures([resolve(web, "render-check/fixtures.json")]))[`/replays/${FREE_FOR_ALL_REPLAY}`]!.bytes!;
  const body = unpackMessages(recording).slice(0, 5).map(sseFrame).join("");
  const { page, documents, close } = await open(withWebgl, 390, async page => {
    await page.route("**/watch/catalog", route => route.fulfill(json({ matches: [{ lobbyId: "one", startedAt: 0, rated: false, delaySeconds: 0 }], lobbies: [] })));
    await page.route("**/watch/status/one", route => route.fulfill(json({ lobbyId: "one", started: true, playbackFinished: false, delaySeconds: 0 })));
    await page.route("**/watch/live/one?*", route => route.fulfill({ status: 200, contentType: "text/event-stream", body }));
  }, "?watch=1");
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  try {
    expect(await renderer(page)).toMatch(/^babylon /);
    await Promise.all([page.waitForEvent("load"), loseContext(page)]);
    expect(await renderer(page)).toMatch(/^babylon /);

    const link = `${ORIGIN}/?lobby=one`;
    let fonts = 0, streams = 0;
    await page.route("**/*.woff2", async route => { fonts++; await held; await route.fallback(); });
    page.on("request", request => { if (request.url().includes("/watch/live/one")) streams++; });
    await page.goto(link, { waitUntil: "commit" });
    documents.length = streams = 0;
    await page.locator("canvas").first().waitFor({ state: "attached" });
    await expect.poll(() => fonts).toBeGreaterThan(0);
    // The source opens only once the fonts have loaded.
    expect(streams).toBe(0);
    await loseContext(page);
    await expect.poll(() => documents).toEqual([withoutBoardUrl(link)]);
    release();
    await failedPanel(page);
  } finally { release(); await close(); }
}, TIMEOUT);

it("a board that fails to start says so in its area", async () => {
  // The WebGL2 probe passes; the board's own context is refused.
  const { page, close } = await open(withWebgl, 390, page => page.addInitScript(() => {
    const real = HTMLCanvasElement.prototype.getContext;
    let asked = 0;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: Parameters<typeof real>) {
      return /webgl/.test(args[0]) && asked++ > 0 ? null : real.apply(this, args);
    } as typeof real;
  }));
  try {
    await firstSeek(page);
    await worksWithoutBoard(page, SEEK_MS);
    expect(page.url()).not.toContain("aw-3d-");
  } finally { await close(); }
}, SEEK_TIMEOUT);

it("a board whose code fails to download is retried in one fresh document, then its area says it couldn't start", async () => {
  const { page, documents, close } = await open(withWebgl, 390, page => page.route("**/assets/main3d-*", route => route.abort()));
  try {
    await firstSeek(page);
    await worksWithoutBoard(page, SEEK_MS);
    expect(documents).toEqual([page.url(), retry3dUrl(page.url())]);
  } finally { await close(); }
}, SEEK_TIMEOUT);
