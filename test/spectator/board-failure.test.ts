// What stands in the board's place when no board can run, on the built site in a real browser: the needs-WebGL
// message without WebGL, while the rest of the replay works.
import { resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { FREE_FOR_ALL_REPLAY, viewport } from "../../web/render-check/check.ts";
import { ORIGIN, readFixtures, readSnapshot, serveSite } from "../../web/render-check/serve.ts";
import { NEEDS_WEBGL_HEADING, NEEDS_WEBGL_TEXT } from "../../web/src/webgl2.ts";

const web = resolve(import.meta.dirname, "../../web");
const SLIDER = 'input[aria-label="Replay position"]';
const TIMEOUT = 120_000;
const launch = (flags: string[]) => chromium.launch({ executablePath: process.env.CHROME_BIN ?? "/opt/chrome-for-testing/chrome-linux64/chrome", args: ["--no-sandbox", ...flags] });

let withoutWebgl: Browser;
beforeAll(async () => { withoutWebgl = await launch(["--disable-3d-apis"]); });
afterAll(async () => { await withoutWebgl?.close(); });

async function open(browser: Browser, width: number, prepare: (page: Page) => Promise<unknown> = async () => {}, query = `?replay=${FREE_FOR_ALL_REPLAY}`) {
  const context = await browser.newContext({ ...viewport(width), reducedMotion: "reduce" });
  await serveSite(context, { dist: resolve(web, "dist"), snapshot: await readSnapshot(), fixtures: await readFixtures([resolve(web, "render-check/fixtures.json")]), rulesPage: () => "" });
  const page = await context.newPage();
  // The animation clock runs a second into each document and stops, so a position can only change by seeking or resuming.
  await page.addInitScript(() => {
    let t = 0;
    Object.defineProperty(performance, "now", { value: () => t, configurable: true });
    const run = () => { if (t < 1000) { t += 50; requestAnimationFrame(run); } };
    requestAnimationFrame(run);
  });
  const documents: string[] = [];
  page.on("request", request => { if (request.isNavigationRequest()) documents.push(request.url()); });
  await prepare(page);
  await page.goto(`${ORIGIN}/${query}`);
  return { page, documents, close: () => context.close() };
}

const position = (page: Page) => page.locator(SLIDER).inputValue().then(Number);
const seekable = (page: Page) => page.waitForFunction(selector => Number(document.querySelector<HTMLInputElement>(selector)?.max) > 0, SLIDER);
/** The score shows the match's figures (Territory, from every recording's board). */
const scored = (page: Page) => expect.poll(() => page.locator(".sb-gauge").filter({ hasText: "Territory" }).locator(".sb-value").first().textContent()).toMatch(/\d/);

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
    await page.waitForFunction(() => !!document.querySelector('.aw-replay-controls[aria-busy="false"]'));
    await scored(page);
    expect(await page.locator(".d1-controls").isVisible()).toBe(false);
    if (width < 600) await page.locator(".d1-pages").click();
    await expect.poll(() => page.locator("#d1-site-pages").getByText("Matches", { exact: true }).isVisible()).toBe(true);
    await shown();
    expect(documents).toHaveLength(1);
  } finally { release(); await close(); }
}, TIMEOUT);
