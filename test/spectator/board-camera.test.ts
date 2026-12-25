// The page's two buttons that move the 3D board's camera, pressed on the built site in a real browser: Show on board,
// beside an agent's live mark, turns it to that mark's tile; Whole board, from above, puts it back at the top-down default.
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { decodeMessage, encodeMessage, type StreamMark } from "../../src/live/format.ts";
import { packMessages, unpackMessages } from "../../src/live/snapshot.ts";
import { boardReadiness, GROUPED_SEATS_REPLAY, viewport } from "../../web/render-check/check.ts";
import { ORIGIN, readFixtures, readSnapshot, serveSite } from "../../web/render-check/serve.ts";
import type { Antwar3dApi } from "../../web/src/board3d/main3d.ts";
import { TOP_BETA } from "../../web/src/board3d/view.ts";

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
  return { bytes: Buffer.from(packMessages(packets)), marks, mapH, colony };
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
  const { bytes, marks, mapH, colony } = withMarks(fixtures[REPLAY]!.bytes!);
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

    const top = await page.evaluate(() => { const api = window.__antwar as Antwar3dApi; api.setView("top"); return api.camera(); });
    expect(top).toMatchObject({ view: "top", beta: TOP_BETA });
    await wander(page);
    const moved = await camera(page);
    expect(moved.view).toBe("tilted");
    expect(Math.abs(moved.alpha - top.alpha)).toBeGreaterThan(0.1);
    expect(Math.abs(moved.beta - top.beta)).toBeGreaterThan(0.1);
    expect(moved.radius).toBeLessThan(top.radius * 0.8);
    expect(moved.target).not.toEqual(top.target);
    await page.getByRole("button", { name: "Whole board, from above", exact: true }).click();
    expect(await camera(page)).toEqual(top);
  } finally { await context.close(); }
}, TIMEOUT);
