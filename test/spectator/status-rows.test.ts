/**
 * The empty-server scene's status-row check (web/capture/empty-server.ts statusRowProblems), against the HUD's visible
 * status line: the deck's mode line, the match's facts, which end with the recording's date, and Back to live.
 * Regression caught: an iPhone showed a recording's status line with its
 * items over one another; a check that only looked at control centres would pass them.
 */
import { describe, expect, it } from "vitest";
import { statusRowProblems, type Rect, type StatusRows } from "../../web/capture/empty-server.ts";

const r = (x: number, y: number, w: number, h: number): Rect => ({ x0: x, y0: y, x1: x + w, y1: y + h });
const screen = r(0, 0, 390, 844);

/** A recording's state on a phone: the mode line, and under it the facts, which wrap onto a second line that Back to live ends. */
const recording: StatusRows = {
  label: [r(30, 45, 71, 14)],
  facts: [r(14, 61, 40, 14), r(66, 61, 70, 14), r(148, 61, 52, 14), r(14, 79, 72, 14)],
  dateText: "21 Oct 2026",
  back: [r(98, 79, 86, 14)],
  backUncovered: true,
  screen,
};

describe("status rows: the mode line, the facts and Back to live", () => {
  it("passes the visible line, idle and recording", () => {
    expect(statusRowProblems(recording, true)).toEqual([]);
    expect(statusRowProblems({ ...recording, back: null, backUncovered: null }, false)).toEqual([]);
  });

  it("fails Back to live covered at its centre", () => {
    expect(statusRowProblems({ ...recording, backUncovered: false }, true)).toEqual(["Back to live is covered at its centre"]);
  });

  it("fails a recording without its date or Back to live, and an idle line with Back to live", () => {
    expect(statusRowProblems({ ...recording, dateText: "", back: null, backUncovered: null }, true)).toEqual(['no date line (it reads "")', "no Back to live"]);
    expect(statusRowProblems({ ...recording, dateText: "— Recorded match, 15 Oct 2026" }, true)).toEqual(['no date line (it reads "— Recorded match, 15 Oct 2026")']);
    // Facts cut to no width are not laid out.
    expect(statusRowProblems({ ...recording, facts: null }, true)).toEqual(['no date line (it reads "21 Oct 2026")']);
    expect(statusRowProblems(recording, false)).toEqual(["the idle line shows Back to live"]);
  });

  it("fails an item off the screen", () => {
    expect(statusRowProblems({ ...recording, back: [r(330, 79, 86, 14)] }, true)).toEqual(["Back to live is not whole on screen"]);
  });

  it("fails items over one another, judged line by line", () => {
    expect(statusRowProblems({ ...recording, back: [r(20, 79, 86, 14)] }, true)).toEqual(["the match facts line overlaps Back to live"]);
    expect(statusRowProblems({ ...recording, label: [r(30, 55, 71, 14)] }, true)).toEqual(["the mode line overlaps the match facts line"]);
  });
});
