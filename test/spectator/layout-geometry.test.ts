// The dock's and the landing page's resolved geometry, checked as relations between measured
// boxes. First on substituted measurements (the served build's own boxes, then each broken one way), then in headless
// Chromium against a fresh build of the client. dock.test.ts keeps its CSS source pins as cheap guards beside these.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeMessage, encodePublicMessage } from "../../src/live/format.ts";
import { openBoard } from "../../web/capture/board-page.ts";
import { CHROMIUM_FLAGS, servePage } from "../../web/capture/browser.ts";
import { statusRowProblems, statusRows } from "../../web/capture/empty-server.ts";
import { scale2Packets, storedRecording } from "../../web/capture/scale2-recording.ts";
import { SCORE_BAND, SCORE_BAND_SCROLL, LANDING, scoreBandLayoutProblems, landingLayoutProblems, measureLayout, type Box, type LayoutSnapshot } from "./layout-geometry.ts";

const box = (x: number, y: number, width: number, height: number): Box => ({ x, y, width, height });
const snapshot = (width: number, height: number, boxes: Record<string, Box>): LayoutSnapshot => ({ viewport: { width, height }, boxes, scrollWidth: width });
const landing = {
  portrait: () => snapshot(393, 659, { mast: box(16, 0, 361, 97), hero: box(0, 97, 393, 600), records: box(16, 753, 361, 140), agent: box(16, 949, 361, 156) }),
  landscape: () => snapshot(844, 390, { mast: box(32, 0, 780, 64), hero: box(0, 64, 844, 540), records: box(32, 700, 780, 109), agent: box(32, 905, 780, 168) }),
  desktop: () => snapshot(1280, 800, { mast: box(40, 0, 1200, 64), hero: box(0, 64, 1280, 576), records: box(40, 736, 1200, 109), agent: box(40, 941, 1200, 168) }),
};

// Labelled geometry fixtures for the approved responsive structure, not capture evidence.
const scoreBand = (width: number, height: number) => {
  const narrow = width < 1200;
  return snapshot(width, height, narrow ? {
    top: box(0, 0, width, 48), stage: box(0, 56, width, height * .55),
    board: box(0, 80, width, height * .3),
    scroll: box(0, 56 + height * .55, width, height * .45 - 56),
    deck: box(0, 56 + height * .55, width, 900), foot: box(0, 956 + height * .55, width, 100),
  } : {
    top: box(12, 0, width - 24, 48), deck: box(12, 56, width - 24, 200),
    stage: box(12, 272, width - 24, height - 320), board: box(12, 296, width - 24, height - 400),
    foot: box(12, height - 36, width - 24, 36),
  });
};
describe("Score Band geometry on substituted measurements", () => {
  for (const [width, height] of [[393, 659], [844, 390], [1280, 800]] as const) {
    it(`accepts the responsive structure at ${width}px and rejects missing, invalid, overflowing and collapsed parts`, () => {
      const good = scoreBand(width!, height!);
      expect(scoreBandLayoutProblems(good)).toEqual([]);
      for (const name of Object.keys(good.boxes)) {
        const missing = structuredClone(good); missing.boxes[name] = null;
        expect(scoreBandLayoutProblems(missing)).toContain(`${name}: missing`);
        const empty = structuredClone(good); empty.boxes[name]!.height = 0;
        expect(scoreBandLayoutProblems(empty)).toContain(`${name}: empty or invalid box`);
        const overflow = structuredClone(good); overflow.boxes[name]!.width = width! + 1;
        expect(scoreBandLayoutProblems(overflow)).toContain(`${name}: outside viewport width`);
      }
      const sideways = structuredClone(good); sideways.scrollWidth++;
      expect(scoreBandLayoutProblems(sideways)).toContain("page: horizontal overflow");
      const collapsed = structuredClone(good); collapsed.boxes.board!.height = 1;
      expect(scoreBandLayoutProblems(collapsed)).toContain("board: under a fifth of the viewport");
      collapsed.boxes.board!.width = width! * .4;
      expect(scoreBandLayoutProblems(collapsed)).toContain("board: narrower than half the viewport");
      const offscreen = structuredClone(good); offscreen.boxes.stage!.y = height!;
      expect(scoreBandLayoutProblems(offscreen)).toContain("stage: outside viewport height");
    });
  }
  it("rejects overlapping or reordered deck, board and footer in either layout", () => {
    const desktop = scoreBand(1280, 800); desktop.boxes.stage!.y = 100;
    expect(scoreBandLayoutProblems(desktop)).toContain("deck overlaps or follows stage");
    const narrow = scoreBand(393, 659); narrow.boxes.deck!.y = 100;
    expect(scoreBandLayoutProblems(narrow)).toContain("stage overlaps or follows deck");
    for (const s of [scoreBand(393, 659), scoreBand(1280, 800)]) {
      s.boxes.foot!.y = 100;
      expect(scoreBandLayoutProblems(s)).toContain(s.viewport.width < 1200 ? "deck overlaps or follows foot" : "stage overlaps or follows foot");
    }
  });
  it("rejects a scrolling pane over the board, offscreen, or hiding the initial deck", () => {
    const overlap = scoreBand(393, 659); overlap.boxes.scroll!.y = 100;
    expect(scoreBandLayoutProblems(overlap)).toContain("scroll: overlaps the board");
    const absent = scoreBand(393, 659); absent.boxes.scroll!.y = 659;
    expect(scoreBandLayoutProblems(absent)).toContain("scroll: starts below the screen");
    const hidden = scoreBand(393, 659); hidden.boxes.deck!.y = 700;
    expect(scoreBandLayoutProblems(hidden)).toContain("deck: not initially visible in scroll region");
  });
});

describe("landing geometry on substituted measurements", () => {
  it("accepts the served build's landing page at phone portrait, phone landscape and desktop", () => {
    for (const view of Object.values(landing)) expect(landingLayoutProblems(view())).toEqual([]);
  });
  it("rejects sections out of order, a mast off the top and a hero below the first screen", () => {
    const s = landing.desktop(); s.boxes.records!.y = 500;
    expect(landingLayoutProblems(s)).toContain("hero overlaps or follows records");
    const t = landing.portrait(); t.boxes.mast!.y = 20;
    expect(landingLayoutProblems(t)).toContain("mast: not at the top");
    const u = landing.landscape(); u.boxes.mast!.height = 400; u.boxes.hero!.y = 400;
    expect(landingLayoutProblems(u)).toContain("hero: below the first screen");
  });
  it("rejects sideways overflow and a section wider than the screen", () => {
    const s = landing.portrait(); s.scrollWidth = 420; s.boxes.records!.width = 400;
    expect(landingLayoutProblems(s)).toEqual(expect.arrayContaining(["page: horizontal overflow", "records: outside viewport width"]));
  });
});

// One fresh build of today's client into a temporary directory (never web/dist, which other runs serve), shared by every
// viewport; Chromium on SwiftShader as the capture harness runs it. Fails, never skips, without Chromium.
const VIEWPORTS = [{ name: "phone portrait", width: 393, height: 659 }, { name: "phone landscape", width: 844, height: 390 }, { name: "desktop", width: 1280, height: 800 }] as const;
let browser: Browser, webDir: string;
beforeAll(async () => {
  webDir = mkdtempSync(join(tmpdir(), "antwar-layout-"));
  await build({ configFile: "web/vite.config.ts", logLevel: "silent", build: { outDir: webDir, emptyOutDir: true } });
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN ?? "/opt/chrome-for-testing/chrome-linux64/chrome", headless: true, args: [...CHROMIUM_FLAGS, "--no-sandbox", "--disable-dev-shm-usage"] });
}, 120_000);
afterAll(async () => { await browser?.close(); if (webDir) rmSync(webDir, { recursive: true, force: true }); });

async function open(kind: "landing" | "dock", width: number, height: number): Promise<{ page: Page; errors: string[] }> {
  const { page, url, errors } = await servePage(browser, { recording: "unused", replay: kind === "dock", width, height, phone: width < 900, webDir });
  // The two reads servePage leaves unanswered, answered empty as a server with no lobbies and no stored ratings does.
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", headers: { "cache-control": "no-store" }, body: JSON.stringify(body) });
  await page.route("**/watch/catalog", route => route.fulfill(json({ matches: [], lobbies: [] })));
  await page.route("**/watch/ratings/*", route => route.fulfill(json({ ratings: [] })));
  page.on("response", response => { if (response.status() >= 400) errors.push(`${response.status()} ${new URL(response.url()).pathname}`); });
  const target = new URL(url);
  if (kind === "landing") target.search = "";
  await page.goto(target.href);
  await page.evaluate(() => document.fonts.ready);
  if (kind === "landing") await page.waitForSelector(LANDING.hero);
  else {
    await page.waitForFunction(() => !!window.__antwar);
    await page.evaluate(() => window.__antwar.ready);
    await page.clock.runFor(5000);
    await page.evaluate(() => window.__antwar.frame());
  }
  return { page, errors };
}

describe("headless-browser smoke of the landing and dock pages", () => {
  for (const { name, width, height } of VIEWPORTS) {
    it(`lays out the landing page at ${name} ${width}x${height}`, async () => {
      const { page, errors } = await open("landing", width, height);
      try {
        expect(landingLayoutProblems(await measureLayout(page, LANDING))).toEqual([]);
        expect(errors).toEqual([]);
      } finally { await page.context().close(); }
    }, 60_000);
    it(`lays out the dock at ${name} ${width}x${height}`, async () => {
      const { page, errors } = await open("dock", width, height);
      try {
        const selectors = width < 1200 ? { ...SCORE_BAND, scroll: SCORE_BAND_SCROLL } : SCORE_BAND;
        const initial = await measureLayout(page, selectors);
        expect(scoreBandLayoutProblems(initial)).toEqual([]);
        // Below the desktop breakpoint the footer is inside the deliberately scrolling deck.
        // It must be reachable whole, not merely present outside a clipped scroll container.
        if (width < 1200) {
          const scrolling = page.locator(SCORE_BAND_SCROLL);
          expect(await scrolling.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0.5);
          await scrolling.evaluate(node => { node.scrollTop = node.scrollHeight; });
        }
        expect(await shownText(page, ".score-band", [".d1-foot"])).not.toEqual(expect.arrayContaining([expect.stringMatching(/missing|not drawn|off screen|cut by/)]));
        const after = await measureLayout(page, selectors);
        expect(after.boxes.board).toEqual(initial.boxes.board);
        expect(errors).toEqual([]);
      } finally { await page.context().close(); }
    }, 60_000);
  }
});

// Score Band carries recording state on the board frame and Back to live directly under the board in stacked layout.
// Each remains drawn in full, inside every clipping ancestor and on screen.
describe("the Score Band recording state and return link", () => {
  // The longest rating label leaves the least room for the date and forces a wrap on the smallest phone.
  const packets = scale2Packets(120);
  const first = decodeMessage(packets[0]!);
  first.full!.setup.rated = false;
  packets[0] = encodePublicMessage(first);
  const stored = storedRecording(packets);

  for (const [width, height] of [[1280, 800], [1280, 900], [844, 390], [667, 375], [390, 844], [320, 568]] as const) {
    it(`keeps Back to live tappable and clear of the date at ${width}×${height}`, async () => {
      const phone = width < 900;
      const client = await openBoard(browser, { recording: "", replay: true, stored, width, height, phone, webDir });
      try {
        await client.advance(5000);
        await client.frame();
        const { page } = client;
        const shown = await shownText(page, ".score-band", [".d1-mode", ".d1-back"]);
        expect(shown[0]).toMatch(/^\.d1-mode: RECORDING/);
        expect(shown[1]).toBe(".d1-back: Back to live");
        const rows = await statusRows(client);
        expect(rows.facts.map(f => f.text)).toContain("unrated match");
        expect(statusRowProblems(rows, true)).toEqual([]);
        const target = await page.locator(".d1-back").evaluate(link => {
          const r = link.getBoundingClientRect();
          const hits = (y: number) => link.contains(document.elementFromPoint(r.left + r.width / 2, y));
          return { height: Math.round(r.height), top: hits(r.top + 1), bottom: hits(r.bottom - 1) };
        });
        expect(target).toEqual({ height: phone ? 44 : 16, top: true, bottom: true });
        if (phone && width >= 667) {
          expect((await page.locator(".sb-metadata").boundingBox())!.height).toBe(44);
          expect(await page.locator(".d1-controls").evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(height);
        }
      } finally { await client.close(); }
    }, 60_000);
  }
});

it("rejects a missing, hidden, offscreen or ancestor-clipped return link on Score Band", async () => {
  const { page } = await open("dock", 390, 844);
  try {
    const back = page.locator(".d1-back");
    expect(await shownText(page, ".score-band", [".d1-back"])).toEqual([".d1-back: Back to live"]);
    await back.evaluate(node => { node.style.visibility = "hidden"; });
    expect(await shownText(page, ".score-band", [".d1-back"])).toEqual([".d1-back: not drawn"]);
    await back.evaluate(node => { node.style.visibility = ""; node.style.transform = "translateX(1000px)"; });
    expect(await shownText(page, ".score-band", [".d1-back"])).toEqual([".d1-back: off screen"]);
    await back.evaluate(node => {
      node.style.transform = "";
      const clip = document.createElement("span");
      clip.style.cssText = "display:block;width:1px;height:20px;overflow:hidden;flex:none";
      node.before(clip); clip.append(node);
    });
    expect((await shownText(page, ".score-band", [".d1-back"]))[0]).toMatch(/^\.d1-back: cut by/);
    await back.evaluate(node => node.remove());
    expect(await shownText(page, ".score-band", [".d1-back"])).toEqual([".d1-back: missing"]);
  } finally { await page.context().close(); }
}, 60_000);

function shownText(page: Page, root: string, selectors: string[]) {
  return page.evaluate(({ root, selectors }) => selectors.map(selector => {
          const node = document.querySelector<HTMLElement>(`${root} ${selector}`);
          if (!node) return `${selector}: missing`;
          const box = node.getBoundingClientRect();
          if (box.width < 1 || box.height < 1 || getComputedStyle(node).visibility !== "visible") return `${selector}: not drawn`;
          if (box.left < -0.5 || box.top < -0.5 || box.right > innerWidth + 0.5 || box.bottom > innerHeight + 0.5) return `${selector}: off screen`;
          for (let up = node.parentElement; up; up = up.parentElement) {
            const style = getComputedStyle(up);
            if (style.overflowX === "visible" && style.overflowY === "visible") continue;
            const clip = up.getBoundingClientRect();
            if (box.left < clip.left - 0.5 || box.top < clip.top - 0.5 || box.right > clip.right + 0.5 || box.bottom > clip.bottom + 0.5) return `${selector}: cut by .${[...up.classList].join(".")}`;
          }
          return `${selector}: ${node.textContent?.trim()}`;
        }), { root, selectors });
}
