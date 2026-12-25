/**
 * The flat whole-board fit and the initial view the 3D board frames itself from (board3d/view.ts viewPose): the fight
 * lane between the nests (fightLane), so a first-time viewer lands on the fight with the ants big enough to read, kept
 * inside the area of the screen between the page's panels. Also the fall's sizes and timing, reduced motion, and the
 * refusal of the browser's page zoom over the board.
 */
import { SUB_TILE, type StreamSetup } from "../../src/live/format.ts";
import { gridScale, type GridScaleSetup } from "./grid-scale.ts";

export interface View {
  /** Screen position (CSS px) of tile (0, 0). */
  ox: number;
  oy: number;
  /** CSS px per tile. */
  tilePx: number;
}

/** How far in the viewer may zoom, as a multiple of the whole-board scale. */
export const MAX_ZOOM = 8;
/** One press of the page's zoom buttons. */
export const ZOOM_STEP = 1.5;
/**
 * The fall window's zoom: at least this many times the
 * initial view's, a step in, never the nests' box fitted to the area...
 */
export const FALL_ZOOM = 1.4;
/**
 * ...and near enough that the fallen colony's nests (fallenNests: their zones and FALL_FRAME_PAD around) span this
 * share of the area on their larger side, so the fall is the match's dramatic moment with the fallen queen whole in
 * frame at every viewport, the ground around her still in view...
 */
export const FALL_FILL = 0.5;
/** ...reached by a short camera move of this length on the playback clock, eased (easeInOut); a cut for a viewer who prefers reduced motion. */
export const FALL_MOVE_MS = 900;

/** Smoothstep easing of t in 0..1: the camera's move into the fall starts and ends at rest. */
export function easeInOut(t: number): number {
  const u = Math.min(1, Math.max(0, t));
  return u * u * (3 - 2 * u);
}

/** Whether the viewer prefers reduced motion: the board's own moves cut instead of easing. */
export function reducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** A box on the board, in tiles: [x0, x1) by [y0, y1). */
export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
type Area = Box;

/** The fight lane reaches this far beyond the queens' tiles, in tiles, within the map. */
export const LANE_PAD = 10;
/**
 * The initial view shows at least this many CSS px per tile: an ant then spans 16 px
 * (web/src/ants.ts antLengthPx), big enough to read at a glance.
 */
export const HOME_TILE_PX = 12.5;

/**
 * The fight lane: the ground between the two nests, where the squads march and the colonies
 * meet, LANE_PAD tiles beyond the queens' tiles each way, within the map. Read from the stream's
 * setup alone, so every viewer lands on the same view.
 */
export function fightLane(setup: Pick<StreamSetup, "mapW" | "mapH" | "queens"> & GridScaleSetup): Box {
  return paddedQueens(setup, LANE_PAD);
}

/** Frame original physical cells, not the arbitrary finer cell containing a queen. */
function paddedQueens(setup: Pick<StreamSetup, "mapW" | "mapH" | "queens"> & GridScaleSetup, padding: number): Box {
  const scale = gridScale(setup);
  const xs = setup.queens.map(([x]) => Math.floor(x / SUB_TILE / scale) * scale);
  const ys = setup.queens.map(([, y]) => Math.floor(y / SUB_TILE / scale) * scale);
  return {
    x0: Math.max(0, Math.min(...xs) - padding * scale),
    y0: Math.max(0, Math.min(...ys) - padding * scale),
    x1: Math.min(setup.mapW, Math.max(...xs) + (1 + padding) * scale),
    y1: Math.min(setup.mapH, Math.max(...ys) + (1 + padding) * scale),
  };
}

/** The queens' box reaches this far beyond their tiles, in tiles: the nest's emblem and its zone's brackets. */
export const QUEENS_PAD = 3;

/**
 * Both queens' nests, QUEENS_PAD tiles around their tiles, within the map: what the initial view keeps in frame at
 * every viewport (the default view shows both queens), ahead of the
 * ant-size floor and the cover.
 */
export function queensBox(setup: Pick<StreamSetup, "mapW" | "mapH" | "queens"> & GridScaleSetup): Box {
  return paddedQueens(setup, QUEENS_PAD);
}

/**
 * A pinch on the board is the board's zoom, never the browser's page zoom, in either orientation: the canvas's touch-action none (index.html) asks the browser for that, and a
 * browser that pinches the page regardless (Safari, through its gesture events) is refused here: a two-finger touch
 * move and a gesture start on the board are not the page's.
 */
export function keepPinch(el: HTMLElement): void {
  // Trackpad pinch arrives as ctrl+wheel; cancel the page default, not the board's zoom handlers.
  el.addEventListener("wheel", (e) => e.preventDefault(), { passive: false });
  el.addEventListener(
    "touchmove",
    (e) => {
      if (e.touches.length > 1) e.preventDefault();
    },
    { passive: false },
  );
  el.addEventListener("gesturestart", (e) => e.preventDefault());
}

/** The whole of box centred in area, with a small margin. */
function fitView(box: Box, a: Area): View {
  const aw = a.x1 - a.x0;
  const ah = a.y1 - a.y0;
  const bw = box.x1 - box.x0;
  const bh = box.y1 - box.y0;
  const tilePx = Math.min(aw / bw, ah / bh) * 0.98;
  return { tilePx, ox: a.x0 + (aw - bw * tilePx) / 2 - box.x0 * tilePx, oy: a.y0 + (ah - bh * tilePx) / 2 - box.y0 * tilePx };
}

export class Camera {
  private readonly mapW: number;
  private readonly mapH: number;
  /** The whole-board view. */
  fit: View;
  /** The initial view, kept over the area. */
  view: View;
  /** The screen rectangle the board is shown in: the whole board fits into it (between the page's panels). */
  private area: Area;
  /** The box the initial view frames (fightLane), or null for the whole board. */
  private readonly home: Box | null;
  /** The box the initial view never lets leave the area (queensBox), or null. */
  private readonly keep: Box | null;

  /**
   * area: the screen rectangle the whole board fits into by default (between the overlay panels).
   * home: the box the initial view frames; without one, the whole board.
   * keep: the box the initial view keeps in frame however near it comes (both queens' nests).
   */
  constructor(mapW: number, mapH: number, screenW: number, screenH: number, area?: Area, home?: Box, keep?: Box, private readonly physicalScale = 1) {
    this.mapW = mapW;
    this.mapH = mapH;
    this.area = area ?? { x0: 0, y0: 0, x1: screenW, y1: screenH };
    this.fit = fitView({ x0: 0, y0: 0, x1: mapW, y1: mapH }, this.area);
    this.home = home ?? null;
    this.keep = keep ?? null;
    this.view = this.clamped(this.homeView());
  }

  /**
   * The initial view: the whole board, or the home box fitted in the area, at HOME_TILE_PX per
   * tile at least (the box's middle), never further out
   * than the whole board, and never so far out that the board leaves a band of the area empty
   * beside it: at least the zoom at which the board spans the area
   * both ways, the board then kept over the area (clamped).
   */
  private homeView(): View {
    if (this.home === null) return { ...this.fit };
    const h = this.home;
    const a = this.area;
    const cover = Math.max((a.x1 - a.x0) / this.mapW, (a.y1 - a.y0) / this.mapH);
    // Never so near that the box to keep (both queens' nests) leaves the area: that outranks the ant-size floor and the cover.
    const keep = this.keep === null ? Infinity : fitView(this.keep, this.area).tilePx;
    const tilePx = Math.min(this.fit.tilePx * MAX_ZOOM, keep, Math.max(fitView(h, this.area).tilePx, HOME_TILE_PX / this.physicalScale, this.fit.tilePx, cover));
    return { tilePx, ox: (a.x0 + a.x1) / 2 - ((h.x0 + h.x1) / 2) * tilePx, oy: (a.y0 + a.y1) / 2 - ((h.y0 + h.y1) / 2) * tilePx };
  }

  /** The screen or the board's area changed size: fit the board to the new area and take the initial view again. */
  resize(screenW: number, screenH: number, area?: Area): void {
    this.area = area ?? { x0: 0, y0: 0, x1: screenW, y1: screenH };
    this.fit = fitView({ x0: 0, y0: 0, x1: this.mapW, y1: this.mapH }, this.area);
    this.view = this.clamped(this.homeView());
  }

  /**
   * The board is kept covering its area where it is larger than the area, and inside it where it is smaller;
   * zoomed out it is the whole board.
   */
  private clamped(v: View): View {
    if (v.tilePx <= this.fit.tilePx + 1e-9) return { ...this.fit };
    const a = this.area;
    const clamp = (o: number, size: number, lo: number, hi: number) => (size <= hi - lo ? Math.min(Math.max(o, lo), hi - size) : Math.min(Math.max(o, hi - size), lo));
    return { tilePx: v.tilePx, ox: clamp(v.ox, this.mapW * v.tilePx, a.x0, a.x1), oy: clamp(v.oy, this.mapH * v.tilePx, a.y0, a.y1) };
  }
}
