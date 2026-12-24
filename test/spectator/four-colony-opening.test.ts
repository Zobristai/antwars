/**
 * A four-colony match's opening: every colony's start box and starting nest counts, and one malformed box or missing
 * queen is enough for no opening. four-colony3d.test.ts frames and draws it on the board.
 */
import { describe, expect, it } from "vitest";
import type { StreamQueen, StreamSetup, StreamStartBox } from "../../src/live/format.ts";
import { visibleStartBoxes } from "../../web/src/start-boxes.ts";
import { openingBounds, openingPhase } from "../../web/src/start-framing.ts";

/** A four-colony setup on a square test board: one nest and one start box near each corner. */
function fourColonies() {
  const scale = 2, mapW = 64 * scale, mapH = 64 * scale;
  const at = (tx: number, ty: number) => [(tx + 0.5) * 256, (ty + 0.5) * 256] as [number, number];
  const nests = [at(16, 16), at(111, 16), at(16, 111), at(111, 111)];
  const boxes: StreamStartBox[] = [{ x: 4, y: 4, width: 24, height: 24 }, { x: 100, y: 4, width: 24, height: 24 },
    { x: 4, y: 100, width: 24, height: 24 }, { x: 100, y: 100, width: 24, height: 24 }];
  const setup: StreamSetup = { mapW, mapH, gridScale: scale, ticksPerSecond: 10, matchTicks: 1000, idleTicks: 100, overrunRadiusTiles: 2 * scale,
    colonies: 4, queens: nests, startBoxes: boxes, startingQueenIds: [[0], [0], [0], [0]] };
  const queens: StreamQueen[] = nests.map(([x, y], colony) => ({ id: 0, colony, x, y, foundedTick: 0, lostTick: null, overrun: 0 }));
  return { setup, boxes, queens, result: null };
}

describe("start areas", () => {
  it("drops only a malformed box, keeping every other colony's", () => {
    const { setup, boxes } = fourColonies();
    boxes[2]!.width = 0;
    expect(visibleStartBoxes(setup).map((b) => b.colony)).toEqual([0, 1, 3]);
  });
});

describe("opening view", () => {
  it("frames every colony's start box and starting nest at tick zero", () => {
    const board = fourColonies();
    expect(openingPhase(0, board)).toBe(true);
    const bounds = openingBounds(board)!;
    // The four boxes and each nest's ground (max(3 x scale, overrun radius) = 6 fine tiles around its tile).
    expect(bounds).toEqual({ x0: 4, y0: 4, x1: 124, y1: 124 });
  });

  it("is not an opening, and frames nothing, while any colony's box or starting queen is missing", () => {
    const noBox = fourColonies();
    noBox.boxes[3]!.x = -1;
    expect(openingPhase(0, noBox)).toBe(false);
    expect(openingBounds(noBox)).toBeNull();
    const noQueen = fourColonies();
    noQueen.queens.pop();
    expect(openingBounds(noQueen)).toBeNull();
  });
});
