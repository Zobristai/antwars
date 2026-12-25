// A two-colony match's drawn colony names show their source notes under the pointer in the score, each on its own name.
// The HUD is mounted on the test port, written out as markup and laid out in headless Chromium with the page's tokens and
// stylesheets, so media rules and ancestor selectors take part in the hit test. This checks that the tooltip is reached,
// not how the browser draws it.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright-core";
import { Frame, type Board } from "../../../web/src/buffer.ts";
import { SUPERCOLONY_NAMES, colonyNameNote } from "../../../src/sim/colonyNames.ts";
import { mountDeckHud } from "../../../web/src/ui/deck/hud.ts";
import type { HudActions, HudHost, HudView } from "../../../web/src/ui/types.ts";
import { dom, type ElementPort } from "../pages/dom.ts";
import { markup } from "./port-markup.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const TOKENS = /:root \{[^}]*\}/.exec(read("../../../web/index.html"))![0];
const STYLES = [TOKENS, ...["ui/ui.css", "design-system/tokens.css", "ui/deck/deck.css"].map(path => read(`../../../web/src/${path}`))].join("\n");
const DRAWN = ["Sweetwater Colony", "Lake Skinner Colony"] as const;
let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME_BIN ?? "/opt/chrome-for-testing/chrome-linux64/chrome", headless: true, args: ["--no-sandbox"] }); });
afterAll(async () => { await browser?.close(); });

/** An unrated match with these drawn names, or a rated one, which draws none. */
function frameOf(drawn: readonly [string, string] | null): Frame {
  const f = new Frame();
  f.tick = 400; f.targetMs = 40_000; f.match = 1;
  f.ensure(0); f.count = 0;
  const b: Board = {
    setup: { mapW: 64, mapH: 48, ticksPerSecond: 10, matchTicks: 18000, idleTicks: 1800, overrunRadiusTiles: 3,
      queens: [[8, 20], [50, 20]], rated: drawn === null, rules: "redesign", ...(drawn ? { colonyNames: drawn } : {}) },
    queens: [], territory: new Uint8Array(0), held: [500, 500], marks: [], agents: [],
    overrun: [0, 0], overrunRequired: 100, deaths: [0, 0], result: null,
    food: new Uint32Array(0), hatch: { cost: 3, intervalTicks: 20, cap: 512 },
    stores: [{ food: 5, nextHatchTick: 410, nextCost: 3 }, { food: 5, nextHatchTick: 410, nextCost: 3 }],
  };
  f.board = b;
  return f;
}

const actions = { hover() {}, focusMark() {}, select() {}, selectAgent() {}, openSheet() {}, pointOrder() {} } as unknown as HudActions;

/** The HUD after showing these matches in turn. */
function mounted(wide: boolean, ...matches: (readonly [string, string] | null)[]): ElementPort {
  const port = dom({ search: "", wide });
  Object.assign(port.win.location, { href: "https://antwars.example/?watch=1", pathname: "/" });
  const host = port.doc.createElement("div") as unknown as ElementPort;
  port.body.append(host);
  const hud = mountDeckHud({ doc: port.doc, host, tips: [], replay: null, teamView: null, waiting: null, actions } as unknown as HudHost);
  for (const drawn of matches) hud.update({ frame: frameOf(drawn), connection: "live", board: "3d", selected: null, selectedAgent: -1, mode: null, stalled: false } as HudView);
  return host;
}

describe("the score's drawn colony names in a two-colony match", () => {
  for (const width of [390, 1280]) {
    it(`show each source note at both ends of its own name at ${width}px`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      try {
        await page.setContent(`<!doctype html><html><head><style>${STYLES}</style></head><body><div class="aw-hud">${markup(mounted(width >= 760, DRAWN))}</div></body></html>`);
        const names = page.locator(".d1-name:visible");
        expect(await names.allTextContents()).toEqual([...DRAWN]);
        for (const colony of [0, 1]) {
          const name = names.nth(colony);
          await name.scrollIntoViewIfNeeded();
          // The words' own box, not the heading's, which may run wider.
          const words = await name.evaluate(node => { const range = document.createRange(); range.selectNodeContents(node); const r = range.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
          expect(words.width).toBeGreaterThan(20);
          for (const x of [words.x + 1, words.x + words.width - 1]) {
            const y = words.y + words.height / 2;
            await page.mouse.move(x, y);
            const hit = await page.evaluate(({ x, y }) => {
              const node = document.elementFromPoint(x, y)?.closest("[title]");
              return { name: node?.textContent ?? null, hovered: node?.matches(".d1-name:hover") ?? false, tooltip: node?.getAttribute("title") ?? null };
            }, { x, y });
            expect(hit).toEqual({ name: DRAWN[colony], hovered: true, tooltip: `${DRAWN[colony]} · ${colonyNameNote(DRAWN[colony]!)}` });
          }
        }
      } finally { await page.close(); }
    });
  }

  for (const [when, matches] of [["shown first", [null]], ["after a match with drawn names", [DRAWN, null]]] as const) {
    it(`have no source note in a rated match ${when}`, () => {
      const host = mounted(true, ...matches);
      const names = host.byClass("d1-name").slice(0, 2);
      expect(names.map(name => [name.textContent, name.title])).toEqual([["Very Large Colony", "Very Large Colony"], ["Lake Hodges Colony", "Lake Hodges Colony"]]);
      const titles = host.all().map(node => node.getAttribute("title") ?? node.title).filter(Boolean);
      expect(titles.length).toBeGreaterThan(0);
      for (const { note } of SUPERCOLONY_NAMES) expect(titles.filter(title => title.includes(note))).toEqual([]);
    });
  }
});
