// The 3D board's camera on the built site in a real browser. The page's two buttons that move it: Show on board, beside an
// agent's live mark, turns it to that mark's tile; Whole board, from above, puts it over the whole board, looking straight
// down. And the board's canvas refuses the browser's own zoom, so a pinch stays the board's.
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { decodeMessage, encodeMessage, type StreamMark } from "../../src/live/format.ts";
import { packMessages, unpackMessages } from "../../src/live/snapshot.ts";
import { boardReadiness, GROUPED_SEATS_REPLAY, viewport } from "../../web/render-check/check.ts";
import { ORIGIN, readFixtures, readSnapshot, serveSite } from "../../web/render-check/serve.ts";
import type { Antwar3dApi } from "../../web/src/board3d/main3d.ts";

const REPLAY = `/replays/${GROUPED_SEATS_REPLAY}`;
const TIMEOUT = 120_000;

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN ?? "/opt/chrome-for-testing/chrome-linux64/chrome",
    args: ["--no-sandbox", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
});
afterAll(async () => { await browser?.close(); });

/** The recording with two more marks by its first agent, on tiles in opposite corners of the board, each off the board's diagonals. */
function withMarks(replay: Buffer) {
  const packets = unpackMessages(replay);
  const full = decodeMessage(packets[0]!).full!, { mapW, mapH } = full.setup, { colony } = full.agents[0]!;
  const mark = (id: number, tileX: number, tileY: number, laidTick: number): StreamMark =>
    ({ id, agent: 0, colony, tileX, tileY, words: [], laidTick, answered: 0, verb: "GATHER", count: 5, claimed: 0, revision: 0 });
  const marks = [1, 2].map(i => {
    const m = decodeMessage(packets[i]!);
    const laid = i === 1 ? mark(900_001, 9, 5, m.tick - 1) : mark(900_002, mapW - 14, mapH - 8, m.tick - 1);
    packets[i] = encodeMessage({ ...m, events: [...m.events, { kind: "mark", mark: laid }] });
    return laid;
  });
  return { bytes: Buffer.from(packMessages(packets)), marks, mapW, mapH, colony };
}

/**
 * The whole board from straight above, worked out here from the board's size and the window it shows in, not read from
 * the page: the nearest view (a field of view of 0.6 radians down the screen) with every tile's nest, two tiles round
 * it, a pixel inside the window, and the board's middle at the window's middle.
 */
function fromAbove(mapW: number, mapH: number, area: { x0: number; y0: number; x1: number; y1: number }, w: number, h: number) {
  const tilePx = Math.min((area.x1 - area.x0 - 2) / (mapW + 4), (area.y1 - area.y0 - 2) / (mapH + 4));
  const right = ((area.x0 + area.x1) / 2 - w / 2) / tilePx, down = ((area.y0 + area.y1) / 2 - h / 2) / tilePx;
  return { tilePx, radius: h / 2 / Math.tan(0.3) / tilePx, target: [mapW / 2 - right, 0, mapH / 2 + down] };
}

const camera = (page: Page) => page.evaluate(() => (window.__antwar as Antwar3dApi).camera());
/** Moves the camera off its default: turned both ways by a drag on the board, as a viewer turns it, then to another place and distance. */
async function wander(page: Page) {
  const area = await page.evaluate(() => { const api = window.__antwar as Antwar3dApi; api.setView("tilted"); return api.boardArea(); });
  const x = (area.x0 + area.x1) / 2, y = (area.y0 + area.y1) / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 80, y - 80, { steps: 4 });
  await page.mouse.up();
  await page.evaluate(() => {
    const api = window.__antwar as Antwar3dApi;
    // A drag turns the camera as frames are drawn.
    for (let i = 0; i < 3; i++) api.frame();
    api.focusAt(40, 21, api.camera().radius / 2);
  });
}
/** The page runs no animation loop here: draws the panel's next state. */
const draw = (page: Page) => page.evaluate(() => { window.__antwar.frame(false); });

it.each([1280, 390])("turns to a mark's tile and returns to the top-down default at %i px", async width => {
  const fixtures = await readFixtures(["web/render-check/fixtures.json"]);
  const { bytes, marks, mapW, mapH, colony } = withMarks(fixtures[REPLAY]!.bytes!);
  const context = await browser.newContext({ ...viewport(width), reducedMotion: "reduce" });
  try {
    await serveSite(context, { dist: "web/dist", snapshot: await readSnapshot(), rulesPage: () => "",
      fixtures: { ...fixtures, [REPLAY]: { ...fixtures[REPLAY]!, bytes } } });
    const page = await context.newPage();
    await page.addInitScript(() => { Object.defineProperty(performance, "now", { value: () => 0, configurable: true }); });
    await page.goto(`${ORIGIN}/?replay=${GROUPED_SEATS_REPLAY}&capture=1`);
    await page.waitForFunction(() => !!window.__antwar);
    expect(await boardReadiness(page)).toEqual({ state: "ready" });
    // Play a second and a half, past both marks.
    await page.evaluate(() => { for (let t = 250; t <= 1500; t += 250) {
      Object.defineProperty(performance, "now", { value: () => t, configurable: true }); window.__antwar.frame(false);
    } });

    await page.locator(".d1-team").nth(colony).locator("button.d1-member").first().click();
    await draw(page);
    const show = page.getByRole("button", { name: /^Show on board: Mark/ });
    expect(await show.count()).toBe(2);
    // The newest first.
    for (const [i, mark] of [...marks].reverse().entries()) {
      await wander(page);
      const before = await camera(page);
      const target = [mark.tileX + 0.5, 0, mapH - (mark.tileY + 0.5)];
      expect(before.target).not.toEqual(target);
      await show.nth(i).click();
      expect(await page.evaluate(() => window.__antwar.focusedMark())).toBe(mark.id);
      const after = await camera(page);
      expect(after.target).toEqual(target);
      expect(after).toEqual({ ...before, target: after.target });
      await draw(page);
    }

    await wander(page);
    const { area, w, h } = await page.evaluate(() => ({ area: window.__antwar.boardArea(), w: innerWidth, h: innerHeight }));
    const above = fromAbove(mapW, mapH, area, w, h);
    const moved = await camera(page);
    expect(moved.view).toBe("tilted");
    expect(Math.abs(moved.alpha + Math.PI / 2)).toBeGreaterThan(0.1);
    expect(moved.beta).toBeGreaterThan(0.1);
    expect(moved.radius).toBeLessThan(above.radius * 0.8);
    expect(Math.hypot(moved.target[0]! - above.target[0]!, moved.target[2]! - above.target[2]!)).toBeGreaterThan(5);
    await page.getByRole("button", { name: "Whole board, from above", exact: true }).click();
    const { pressed, drawn, view } = await page.evaluate(() => {
      const api = window.__antwar as Antwar3dApi, pressed = api.camera();
      for (let i = 0; i < 3; i++) api.frame();
      return { pressed, drawn: api.camera(), view: api.view() };
    });
    // As the button leaves it, before a frame that fits the board again could mend it, and as the next frames draw it.
    for (const [when, now] of [["pressed", pressed], ["drawn", drawn]] as const) {
      expect(now.view, when).toBe("top");
      expect(now.alpha, when).toBeCloseTo(-Math.PI / 2, 3);
      expect(now.beta, when).toBeLessThan(0.02);
      // The ground's relief stands nearer the camera than the flat board, so it backs off a little further.
      expect(now.radius / above.radius, when).toBeGreaterThan(0.999);
      expect(now.radius / above.radius, when).toBeLessThan(1.015);
      expect(Math.hypot(now.target[0]! - above.target[0]!, now.target[2]! - above.target[2]!), when).toBeLessThan(0.75);
    }
    // And on the screen: the board's north-west corner is where that view puts it, to a pixel and a half.
    const corner = [(area.x0 + area.x1) / 2 - (mapW / 2) * above.tilePx, (area.y0 + area.y1) / 2 - (mapH / 2) * above.tilePx];
    expect(Math.hypot(view.ox - corner[0]!, view.oy - corner[1]!)).toBeLessThan(1.5);
  } finally { await context.close(); }
}, TIMEOUT);

// Regression caught: a pinch on a landscape phone zoomed the page, not the board.
it.each([1280, 390])("refuses the browser's own zoom on the board at %i px, and nothing else", async width => {
  const context = await browser.newContext({ ...viewport(width), reducedMotion: "reduce" });
  try {
    await serveSite(context, { dist: "web/dist", snapshot: await readSnapshot(), fixtures: await readFixtures(["web/render-check/fixtures.json"]), rulesPage: () => "" });
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/?replay=${GROUPED_SEATS_REPLAY}&capture=1`);
    await page.waitForFunction(() => !!window.__antwar);
    expect(await boardReadiness(page)).toEqual({ state: "ready" });
    const refused = await page.evaluate(() => {
      const area = window.__antwar.boardArea();
      // What a finger or the pointer meets in the middle of the board's window.
      const board = document.elementFromPoint((area.x0 + area.x1) / 2, (area.y0 + area.y1) / 2)!;
      const sent = (el: Element, event: Event) => { el.dispatchEvent(event); return event.defaultPrevented; };
      const options = { bubbles: true, cancelable: true };
      const wheel = (el: Element) => sent(el, new WheelEvent("wheel", { ...options, ctrlKey: true, deltaY: -120 }));
      const touch = (el: Element, fingers: number) => sent(el, new TouchEvent("touchmove", { ...options,
        touches: Array.from({ length: fingers }, (_, identifier) => new Touch({ identifier, target: el, clientX: 100 + 40 * identifier, clientY: 300 })) }));
      const gesture = (el: Element) => sent(el, new Event("gesturestart", options));
      const all = (el: Element) => ({ ctrlWheel: wheel(el), twoFingers: touch(el, 2), oneFinger: touch(el, 1), gesture: gesture(el) });
      return { on: board.tagName, board: all(board), page: all(document.body) };
    });
    expect(refused).toEqual({ on: "CANVAS",
      board: { ctrlWheel: true, twoFingers: true, oneFinger: false, gesture: true },
      page: { ctrlWheel: false, twoFingers: false, oneFinger: false, gesture: false } });
  } finally { await context.close(); }
}, TIMEOUT);
