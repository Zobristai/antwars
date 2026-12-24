/**
 * The empty-server scene's status-row check (web/capture/empty-server.ts statusRowProblems), against the HUD's visible
 * status line: the deck's mode line, the match's facts, which end with the recording's date, and Back to live.
 * Regression caught: an iPhone showed a recording's status line with its
 * items over one another; a check that only looked at control centres would pass them.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientPage } from "../../web/capture/browser.ts";
import { held, statusRowProblems, statusRows, type Rect, type StatusRows } from "../../web/capture/empty-server.ts";

afterEach(() => vi.unstubAllGlobals());

const r = (x: number, y: number, w: number, h: number): Rect => ({ x0: x, y0: y, x1: x + w, y1: y + h });
const screen = r(0, 0, 390, 844);

/** A recording's state on a phone: the mode line, and under it the facts, which wrap onto a second line that Back to live ends. */
const recording: StatusRows = {
  label: [r(30, 45, 71, 14)],
  facts: [
    { text: "not live", boxes: [r(14, 61, 40, 14)] },
    { text: "unrated match", boxes: [r(66, 61, 70, 14)] },
    { text: "4 agents", boxes: [r(148, 61, 52, 14)] },
    { text: "21 Oct 2026", boxes: [r(14, 79, 72, 14)] },
  ],
  back: [r(98, 79, 86, 14)],
  backUncovered: true,
  screen,
};

/** The idle line: the same facts, the first of them the reason, and no Back to live. */
const idle: StatusRows = { ...recording, facts: [{ ...recording.facts[0]!, text: "no live match" }, ...recording.facts.slice(1)], back: null, backUncovered: null };

/** `rows` with the fact at `index` changed. */
const withFact = (rows: StatusRows, index: number, change: Partial<StatusRows["facts"][number]>): StatusRows =>
  ({ ...rows, facts: rows.facts.map((f, i) => (i === index ? { ...f, ...change } : f)) });

describe("status rows: the mode line, the facts and Back to live", () => {
  it("passes the visible line, idle and recording", () => {
    expect(statusRowProblems(recording, true)).toEqual([]);
    expect(statusRowProblems(idle, false)).toEqual([]);
  });

  it("fails Back to live covered at its centre", () => {
    expect(statusRowProblems({ ...recording, backUncovered: false }, true)).toEqual(["Back to live is covered at its centre"]);
  });

  it("fails a recording without its date or Back to live, and an idle line with Back to live", () => {
    expect(statusRowProblems({ ...recording, facts: [], back: null, backUncovered: null }, true)).toEqual(['no date line (it reads "")', "no Back to live"]);
    expect(statusRowProblems(withFact(recording, 3, { text: "— Recorded match, 15 Oct 2026" }), true)).toEqual(['no date line (it reads "— Recorded match, 15 Oct 2026")']);
    expect(statusRowProblems({ ...idle, back: recording.back, backUncovered: true }, false)).toEqual(["the idle line shows Back to live"]);
  });

  it("fails a hidden date or idle reason while the other facts are visible", () => {
    expect(statusRowProblems(withFact(recording, 3, { boxes: null }), true)).toEqual(['"21 Oct 2026" is not laid out']);
    expect(statusRowProblems(withFact(idle, 0, { boxes: null }), false)).toEqual(['"no live match" is not laid out']);
    expect(statusRowProblems(withFact(idle, 0, { text: "live feed unavailable" }), false)).toEqual(['the idle line does not say "no live match"']);
  });

  it("reads each fact's words with its own boxes, and none for a hidden one", async () => {
    const cell = (textContent: string, box: Rect, shown = true) =>
      ({ textContent, checkVisibility: () => shown, getClientRects: () => [{ left: box.x0, top: box.y0, right: box.x1, bottom: box.y1, width: box.x1 - box.x0, height: box.y1 - box.y0 }] });
    vi.stubGlobal("window", { innerWidth: 390, innerHeight: 844 });
    vi.stubGlobal("document", { querySelector: () => null, querySelectorAll: () => [cell(" no live\n match ", r(14, 61, 70, 14)), cell("4 agents", r(96, 61, 0, 14)), cell("21 Oct 2026", r(160, 61, 72, 14), false)] });
    const page = { evaluate: async (read: () => unknown) => read() };
    expect((await statusRows({ page } as unknown as ClientPage)).facts).toEqual([
      { text: "no live match", boxes: [r(14, 61, 70, 14)] },
      { text: "4 agents", boxes: null },
      { text: "21 Oct 2026", boxes: null },
    ]);
  });

  it("fails an item off the screen", () => {
    expect(statusRowProblems({ ...recording, back: [r(330, 79, 86, 14)] }, true)).toEqual(["Back to live is not whole on screen"]);
  });

  it("fails items over one another, judged line by line", () => {
    expect(statusRowProblems({ ...recording, back: [r(20, 79, 86, 14)] }, true)).toEqual(['"21 Oct 2026" overlaps Back to live']);
    expect(statusRowProblems({ ...recording, label: [r(30, 55, 71, 14)] }, true)).toEqual(['the mode line overlaps "not live"', 'the mode line overlaps "unrated match"']);
    expect(statusRowProblems(withFact(recording, 1, { boxes: [r(40, 61, 70, 14)] }), true)).toEqual(['"not live" overlaps "unrated match"']);
  });

  it("fails a fact that goes or moves during play", () => {
    expect(held(recording, recording)).toEqual([]);
    expect(held(recording, withFact(recording, 3, { boxes: null }))).toEqual(['"21 Oct 2026" went during play']);
    expect(held(recording, withFact(recording, 3, { boxes: [r(14, 97, 72, 14)] }))).toEqual(['"21 Oct 2026" moved during play (top 79.0 to 97.0)']);
  });
});
