/**
 * The flat initial view the board frames itself from (web/src/camera.ts), in an area that is not the whole screen: the
 * fight lane between the panels, both nests kept in frame; and the browser's own zoom refused over the board.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { antLengthPx } from "../../web/src/ants.ts";
import { Camera, FALL_MOVE_MS, HOME_TILE_PX, LANE_PAD, MAX_ZOOM, QUEENS_PAD, easeInOut, fightLane, keepPinch, queensBox } from "../../web/src/camera.ts";
import { boardBox, covers, fitTilted, project, viewTilePx } from "../../web/src/board3d/view.ts";
import { QUEEN_FRAME_TILES, fallenQueenBox } from "../../web/src/buffer.ts";

/** Where the flat view puts tile (tx, ty) on the screen, and how far it is zoomed in from the whole board. */
const screenOf = (cam: Camera, tx: number, ty: number): [number, number] => [cam.view.ox + tx * cam.view.tilePx, cam.view.oy + ty * cam.view.tilePx];
const zoomOf = (cam: Camera) => cam.view.tilePx / cam.fit.tilePx;

describe("the initial view frames the fight lane", () => {
  /** The public map at grid scale 2: 64x48 physical tiles, 128x96 fine tiles; the nests in physical tiles (8, 24)
   * and (55, 24). Every tile coordinate below is a fine tile: S times the physical one. */
  const S = 2 as const, W = 64 * S, H = 48 * S;
  const setup = { mapW: W, mapH: H, gridScale: S, queens: [[8 * S * 256 + 128, 24 * S * 256 + 128], [55 * S * 256 + 128, 24 * S * 256 + 128]] as [[number, number], [number, number]] };
  const lane = fightLane(setup);

  it("is the ground between the nests, LANE_PAD tiles beyond their tiles, within the map", () => {
    expect(lane).toEqual({ x0: 0, y0: (24 - LANE_PAD) * S, x1: W, y1: (25 + LANE_PAD) * S });
    expect(fightLane({ mapW: 8, mapH: 8, queens: [[16, 16], [100, 100]] })).toEqual({ x0: 0, y0: 0, x1: 8, y1: 8 });
  });

  // Regression caught: a first-time viewer landing on the whole board, most of it empty, with ants too small to read.
  it("on a 1080p desktop stage shows the lane end to end, both nests in view, with the ants at their largest", () => {
    const area = { x0: 194, y0: 106, x1: 1726, y1: 916 };
    const cam = new Camera(W, H, 1920, 1080, area, lane, undefined, S);
    expect(zoomOf(cam)).toBeGreaterThan(1);
    const [x0] = screenOf(cam, lane.x0, lane.y0);
    const [x1] = screenOf(cam, lane.x1, lane.y1);
    expect(x0).toBeGreaterThanOrEqual(area.x0);
    expect(x1).toBeLessThanOrEqual(area.x1);
    expect(antLengthPx(cam.view.tilePx * S)).toBe(28);
    // The lane's middle row sits at the area's middle.
    expect(screenOf(cam, 32 * S, 24.5 * S)[1]).toBeCloseTo((area.y0 + area.y1) / 2);
    // The board spans the area both ways, so no band of it lies empty beside the board.
    expect(screenOf(cam, 0, 0)[0]).toBeLessThanOrEqual(area.x0 + 1e-6);
    expect(screenOf(cam, W, H)[0]).toBeGreaterThanOrEqual(area.x1 - 1e-6);
    expect(screenOf(cam, 0, 0)[1]).toBeLessThanOrEqual(area.y0 + 1e-6);
    expect(screenOf(cam, W, H)[1]).toBeGreaterThanOrEqual(area.y1 - 1e-6);
    // A panel opening beside the board: fitted to the narrower area as a new view of it is, the lane's middle in its middle.
    const railed = { ...area, x1: 1380 }, wide = { ...cam.view };
    cam.resize(1920, 1080, railed);
    expect(cam.view).toEqual(new Camera(W, H, 1920, 1080, railed, lane, undefined, S).view);
    expect(cam.fit).toEqual(new Camera(W, H, 1920, 1080, railed).fit);
    expect(screenOf(cam, (lane.x0 + lane.x1) / 2, 0)[0]).toBeCloseTo((railed.x0 + railed.x1) / 2);
    expect(screenOf(cam, W, H)[0]).toBeGreaterThanOrEqual(railed.x1 - 1e-6);
    cam.resize(1920, 1080, area);
    expect(cam.view).toEqual(wide);
  });

  it("the move into the fall is a short one, eased from rest to rest", () => {
    expect(FALL_MOVE_MS).toBeGreaterThanOrEqual(500);
    expect(FALL_MOVE_MS).toBeLessThanOrEqual(1500);
    expect([easeInOut(-1), easeInOut(0), easeInOut(0.5), easeInOut(1), easeInOut(2)]).toEqual([0, 0, 0.5, 1, 1]);
    expect(easeInOut(0.1)).toBeLessThan(0.1);
    expect(easeInOut(0.9)).toBeGreaterThan(0.9);
  });

  // Regression: on phones no queen in frame, the ant-size
  // floor having taken the view in to the lane's middle.
  it("on a phone's stage keeps both queens in frame, ahead of the ant-size floor, the lane's middle at the area's middle; the floor still holds where the queens allow", () => {
    const area = { x0: 0, y0: 112, x1: 390, y1: 404 };
    const queens = queensBox(setup);
    expect(queens).toEqual({ x0: (8 - QUEENS_PAD) * S, y0: (24 - QUEENS_PAD) * S, x1: (56 + QUEENS_PAD) * S, y1: (25 + QUEENS_PAD) * S });
    const cam = new Camera(W, H, 390, 844, area, lane, queens, S);
    expect(cam.view.tilePx * S).toBeLessThan(HOME_TILE_PX);
    for (const [qx, qy] of [[8 * S + 0.5, 24 * S + 0.5], [55 * S + 0.5, 24 * S + 0.5]]) {
      const [sx, sy] = screenOf(cam, qx, qy);
      expect(sx).toBeGreaterThanOrEqual(area.x0 + 2 * cam.view.tilePx);
      expect(sx).toBeLessThanOrEqual(area.x1 - 2 * cam.view.tilePx);
      expect(sy).toBeGreaterThanOrEqual(area.y0 + 2 * cam.view.tilePx);
      expect(sy).toBeLessThanOrEqual(area.y1 - 2 * cam.view.tilePx);
    }
    const [sx, sy] = screenOf(cam, (lane.x0 + lane.x1) / 2, (lane.y0 + lane.y1) / 2);
    expect(sx).toBeCloseTo((area.x0 + area.x1) / 2);
    expect(sy).toBeCloseTo((area.y0 + area.y1) / 2);
    expect(zoomOf(cam)).toBeLessThanOrEqual(MAX_ZOOM);
    // With nothing to keep, the floor as before: HOME_TILE_PX, where an ant reads at 16 px.
    expect(new Camera(W, H, 390, 844, area, lane, undefined, S).view.tilePx * S).toBe(HOME_TILE_PX);
    expect(antLengthPx(HOME_TILE_PX)).toBeGreaterThanOrEqual(16);
    // On the 1080p stage the queens were in frame already: the view is unchanged.
    const desktop = { x0: 194, y0: 106, x1: 1726, y1: 916 };
    expect(new Camera(W, H, 1920, 1080, desktop, lane, queens, S).view).toEqual(new Camera(W, H, 1920, 1080, desktop, lane, undefined, S).view);
    // Without a lane the camera starts, as before, at the whole board.
    expect(new Camera(W, H, 390, 844, area, undefined, undefined, S).view).toEqual(new Camera(W, H, 390, 844, area, undefined, undefined, S).fit);
  });

  // Regression caught: the tilted 3D view leaving much of the viewport dark void below the board, the ants small; then
  // (the c969822 stills) the board a tilted patch leaving every corner of the stage empty.
  it("brings the tilted 3D view onto the lane: both nests in view at 1080p, the ants at their largest, the lane's middle at the area's middle, the board filling the area", () => {
    const w = 1920, h = 1080;
    const area = { x0: 194, y0: 106, x1: 1726, y1: 916 };
    const { pose, converged } = fitTilted(W, H, w, h, area, lane);
    expect(converged).toBe(true);
    const middle = project(pose, w, h, [32 * S, 0, (48 - 24.5) * S])!;
    expect(middle[0]).toBeCloseTo((area.x0 + area.x1) / 2, 0);
    expect(middle[1]).toBeCloseTo((area.y0 + area.y1) / 2, 0);
    for (const nest of [[8 * S + 0.5, 0, H - (24 * S + 0.5)], [55 * S + 0.5, 0, H - (24 * S + 0.5)]] as const) {
      const s = project(pose, w, h, nest)!;
      expect(s[0]).toBeGreaterThan(area.x0 + 40);
      expect(s[0]).toBeLessThan(area.x1 - 40);
      expect(s[1]).toBeGreaterThan(area.y0);
      expect(s[1]).toBeLessThan(area.y1);
    }
    expect(antLengthPx(viewTilePx(pose, w, h) * S)).toBe(28);
    expect(covers(pose, W, H, w, h, area)).toBe(true);
    // The ground's near edge (fine tile row 96) lands under the area, so no void shows below the board.
    const near = project(pose, w, h, [32 * S, 0, 0])!;
    expect(near[1]).toBeGreaterThanOrEqual(area.y1 - 0.5);
    // Closer than the whole board's fit, whose near edge leaves the area's bottom dark.
    const whole = fitTilted(W, H, w, h, area).pose;
    expect(pose.radius).toBeLessThan(whole.radius);
    expect(project(whole, w, h, [32 * S, 0, 0])![1]).toBeLessThan(area.y1 - 20);
    // A portrait phone and a landscape one: HOME_TILE_PX at the lane's middle, the near edge under the area, the board
    // filling the area, the whole board's fit otherwise untouched.
    for (const [pw, ph, a] of [[390, 844, { x0: 0, y0: 112, x1: 390, y1: 404 }], [844, 390, { x0: 0, y0: 0, x1: 504, y1: 390 }]] as const) {
      const p = fitTilted(W, H, pw, ph, a, lane).pose;
      expect(viewTilePx(p, pw, ph)).toBeGreaterThanOrEqual(HOME_TILE_PX - 0.01);
      expect(project(p, pw, ph, [32 * S, 0, 0])![1]).toBeGreaterThanOrEqual(a.y1 - 0.5);
      expect(covers(p, W, H, pw, ph, a)).toBe(true);
      const c = project(p, pw, ph, [32 * S, 0, (48 - 24.5) * S])!;
      expect(c[0]).toBeCloseTo((a.x0 + a.x1) / 2, 0);
      expect(c[1]).toBeCloseTo((a.y0 + a.y1) / 2, 0);
      // The whole board's own fit, with no frame, is as it was: its middle row within the area's width.
      const whole = fitTilted(W, H, pw, ph, a).pose;
      const box = boardBox(whole, W, H, pw, ph)!;
      expect(box.y0).toBeGreaterThanOrEqual(a.y0 - 1);
      expect(box.y1).toBeLessThanOrEqual(a.y1 + 1);
      expect(viewTilePx(whole, pw, ph)).toBeLessThan(HOME_TILE_PX);
    }
  });

  // Regression: at 1080p the nests cropped by the stage's
  // edge, and on phones no queen in frame.
  it("keeps both queens in frame on the tilted view at every viewport, backing off from the cover and the ant-size floor only as far as that asks", () => {
    const queens = queensBox(setup);
    for (const [pw, ph, a] of [[1920, 1080, { x0: 194, y0: 106, x1: 1726, y1: 916 }], [390, 844, { x0: 0, y0: 112, x1: 390, y1: 404 }], [844, 390, { x0: 0, y0: 0, x1: 504, y1: 390 }]] as const) {
      const p = fitTilted(W, H, pw, ph, a, lane, queens).pose;
      const box = boardBox(p, W, H, pw, ph, queens)!;
      expect(box.x0).toBeGreaterThanOrEqual(a.x0 - 0.5);
      expect(box.x1).toBeLessThanOrEqual(a.x1 + 0.5);
      expect(box.y0).toBeGreaterThanOrEqual(a.y0 - 0.5);
      expect(box.y1).toBeLessThanOrEqual(a.y1 + 0.5);
      // The lane's middle stays at the area's middle, and the view is no farther than the lane's own fit.
      const c = project(p, pw, ph, [32 * S, 0, (48 - 24.5) * S])!;
      expect(c[0]).toBeCloseTo((a.x0 + a.x1) / 2, 0);
      expect(c[1]).toBeCloseTo((a.y0 + a.y1) / 2, 0);
      expect(p.radius).toBeLessThanOrEqual(fitTilted(W, H, pw, ph, a).pose.radius + 1e-6);
    }
  });
});

describe("board wheel zoom stays on the board", () => {
  // Node has EventTarget but no WheelEvent; supply the wheel fields read by the camera.
  const wheel = (ctrlKey: boolean) => Object.assign(new Event("wheel", { cancelable: true }), { ctrlKey, deltaY: -120, offsetX: 300, offsetY: 200 });

  it.each([false, true])("keepPinch cancels wheel with ctrlKey=%s only on its element, without blocking other wheel listeners", (ctrlKey) => {
    const board = new EventTarget();
    const outside = new EventTarget();
    const registration = vi.spyOn(board, "addEventListener");
    keepPinch(board as unknown as HTMLElement);
    expect(registration).toHaveBeenCalledWith("wheel", expect.any(Function), { passive: false });
    let delivered = false;
    board.addEventListener("wheel", () => { delivered = true; });
    const onBoard = wheel(ctrlKey);
    expect(board.dispatchEvent(onBoard)).toBe(false);
    expect(onBoard.defaultPrevented).toBe(true);
    expect(delivered).toBe(true);
    const offBoard = wheel(ctrlKey);
    expect(outside.dispatchEvent(offBoard)).toBe(true);
    expect(offBoard.defaultPrevented).toBe(false);
    registration.mockRestore();
  });

  it("the 3D board's own canvas refuses the browser's zoom", () => {
    const three = readFileSync("web/src/board3d/main3d.ts", "utf8");
    expect(three).toMatch(/^ {2}keepPinch\(canvas\);$/m);
  });
});

describe("a pinch on the board", () => {
  function element() {
    const listeners = new Map<string, ((e: unknown) => void)[]>();
    const el = { addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, [...(listeners.get(type) ?? []), fn]) } as unknown as HTMLElement;
    return { el, fire: (type: string, e: unknown) => listeners.get(type)?.forEach((fn) => fn(e)) };
  }

  // Regression caught: a pinch on a landscape phone zoomed the page, not the board.
  // A browser may take the pinch for itself: the touch moves of a two-finger
  // gesture, and Safari's gesture start, are refused on the board, so the pinch stays the board's in either orientation.
  it("keeps a pinch the board's: a two-finger touch move and a gesture start on the board are refused to the browser, a one-finger move is not", () => {
    const { el, fire } = element();
    keepPinch(el);
    const touch = (fingers: number) => {
      let prevented = false;
      fire("touchmove", { touches: Array.from({ length: fingers }, () => ({})), preventDefault: () => (prevented = true) });
      return prevented;
    };
    expect(touch(2)).toBe(true);
    expect(touch(1)).toBe(false);
    let gesture = false;
    fire("gesturestart", { preventDefault: () => (gesture = true) });
    expect(gesture).toBe(true);
  });
});

describe("the fallen queens' box", () => {
  /** A queen on tile (tx, ty), lost at lostTick, or standing (null). */
  const queen = (id: number, colony: number, tx: number, ty: number, lostTick: number | null) => ({ id, colony, x: tx * 256 + 128, y: ty * 256 + 128, hp: 0, lostTick });
  /** Lake Hodges Colony founded a second nest far across the board and lost both; Very Large Colony stands. */
  const board = { setup: { overrunRadiusTiles: 2 }, queens: [queen(0, 0, 55, 24, null), queen(0, 1, 5, 24, 900), queen(1, 1, 58, 30, 1000)] } as unknown as Parameters<typeof fallenQueenBox>[0];

  it("fallenQueenBox spans every fallen queen's own box; a colony of one, hers alone", () => {
    const q = QUEEN_FRAME_TILES;
    expect(fallenQueenBox(board)).toEqual({ x0: 5 - q, y0: 24 - q, x1: 58 + 1 + q, y1: 30 + 1 + q });
    const one = { queens: [queen(0, 0, 55, 24, null), queen(0, 1, 8, 24, 900)] } as unknown as Parameters<typeof fallenQueenBox>[0];
    expect(fallenQueenBox(one)).toEqual({ x0: 8 - q, y0: 24 - q, x1: 8 + 1 + q, y1: 24 + 1 + q });
    // A colony still standing (one of its two queens left) has no fall to frame.
    expect(fallenQueenBox({ queens: [queen(0, 0, 55, 24, null), queen(0, 1, 8, 24, 900), queen(1, 1, 44, 30, null)] } as unknown as Parameters<typeof fallenQueenBox>[0])).toBeNull();
  });
});
