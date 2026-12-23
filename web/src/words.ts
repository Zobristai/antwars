/// <reference types="vite/client" />
/**
 * Marks on the board:
 * each live mark is a small marker at its tile, like an RTS map
 * ping: a dot in its squad's shade of the colony hue, every one at full size
 * and opacity, fading only over the mark's 180 s life (compose.ts MARK_DOT),
 * holding its command symbol, or its owner's glyph without a verb.
 * Beside a count mark's marker, where the layout has room, its label in the owner's shade on a translucent backing:
 * its caste's icon (worker, soldier or flyer), then its answered/requested count, the count alone with no caste. Labels can be hidden without
 * hiding markers or badges. Word marks have their marker only. Hovering or tapping
 * a marker, or tapping a label (the label is its own target, never shadowed by
 * an ant), shows a tooltip
 * beside it, with no leader, in the page's own type above every panel
 * (tipContent; web/src/tip.ts draws it): the mark's reading
 * as the stream carries it (markReading: a count mark's verb, count and answered
 * ants, a word mark's words as written, never a gloss composed here), then who
 * laid it (its agent handle) and how long ago, kept current about once a second.
 * Each newly laid mark is also a chat line (overlays.ts). The markers
 * and labels sit in the layout so the squads' badges keep clear of them
 * (placeBadges). Sizes follow the screen and are rebuilt on resize and rotation.
 * A LINE mark (rules 26) keeps that marker and label at its first tile and adds a dotted line to its
 * second, ending in a larger dot (lineDots); one drawing for both boards, through each board's toScreen.
 * A chain of flyer PATROL marks (the chains the simulation links, airRoutes) keeps each mark's marker and joins them
 * into an air route: straight dashes on a light halo from marker to marker in chain order, closed into a loop for three
 * or more (airRouteDashes), each of its markers in a light ring, unlike any ground mark; a lone flyer mark, and every
 * ground PATROL mark, is its marker alone. A colony's view links its chains from the whole board (Frame.chainMarks), so
 * where it hides some of a chain's waypoints the route keeps only the legs between waypoints it shows, never a leg
 * between two the chain does not fly from one to the other.
 * A flyer LINE mark, a wall its flyers hold in the air, keeps the same marker and label but draws an air segment
 * instead (airSegment): a solid bar lifted above the ground between its two ends, a post down to the ground at each
 * end and a faint shadow on the ground under it, so it never reads as a ground line.
 *
 * Font: IBM Plex Mono, Copyright 2017 IBM Corp., licensed under the
 * SIL Open Font License, Version 1.1 (OFL-1.1), bundled from @fontsource.
 */
import { IconSprites } from "./icons/sprites.ts";
import { glyphIconKey } from "./icons/set.ts";
import { BitmapFont, BitmapText, Container, Graphics, GraphicsPath } from "pixi.js";
import plexMono500 from "@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2?url";
import { WORDS } from "../../src/sim/types.ts";
import { linkPatrolMarks } from "../../src/sim/patrol.ts";
import { SUB_TILE, type StreamAgent, type StreamMark, type StreamSetup } from "../../src/live/format.ts";
import { MARK_LIFE_MS, type Board, type Frame } from "./buffer.ts";
import { boardPatrolLinkTiles } from "./variant.ts";
import { agentShade } from "./squads.ts";
import { MARK_DOT, TOUCH_TARGET_PX, agentHandle, glyphPolygon, markLabelPx } from "./compose.ts";
import { OPEN_COPY } from "./story.ts";
import { markSymbol, markSymbolPolygon } from "./mark-symbols.ts";
import { CASTE_ICON_PATH } from "./ui/deck/icons.ts";
import { EVERYWHERE, clipToRect, projectedPath, type Project, type ScreenRect } from "./screen-path.ts";

export const FONT_FAMILY = "IBM Plex Mono";
export const FONT_LICENCE = "IBM Plex Mono, Copyright 2017 IBM Corp., SIL Open Font License 1.1 (OFL-1.1)";
export const GLOSS_FONT = "antwar-plex-500";
const FADE_IN_MS = 350;

export async function loadFonts(): Promise<void> {
  const face = new FontFace(FONT_FAMILY, `url(${plexMono500})`, { weight: "500" });
  await face.load();
  document.fonts.add(face);
  const shadow = { color: 0x000000, alpha: 0.9, blur: 4, distance: 0, angle: 0 };
  // The one board font: the counts on the labels beside the count marks' markers. A dark outline under the shadow, so
  // a count reads on light ground through its translucent backing; tinted, the white fill takes the shade.
  BitmapFont.install({ name: GLOSS_FONT, style: { fontFamily: FONT_FAMILY, fontWeight: "500", fontSize: 40, fill: 0xffffff, stroke: { color: 0x000000, width: 6, join: "round" }, dropShadow: shadow }, chars: [["a", "z"], ["A", "Z"], ["0", "9"], " /-.,:!?'+·"], resolution: 1, padding: 6 });
}

// ---------------------------------------------------------------- readings

/** A mark's words, as the vocabulary spells them, each set off ("ATTACK · W · FEW", shown as written). */
export function wordsText(words: readonly number[]): string {
  return words.map((w) => WORDS[w] ?? "?").join(" · ");
}

export function markText(m: StreamMark): string {
  return wordsText(m.words);
}

/** A count mark: a wordless mark that directs free ants, carrying its verb, count and claimed ants. */
export function isCountMark(m: { words: readonly number[]; verb?: string }): boolean {
  return m.verb !== undefined || m.words.length === 0;
}

// ---------------------------------------------------------------- layout

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Clear space kept around everything placed, so neighbours read as separate. */
const GAP = 4;
const CELL = 64;

/**
 * Occupied screen space with a grid index: the HTML overlays, the markers and
 * the squads' badges, so a badge is placed clear of the others.
 */
export class Placer {
  private w: number;
  private h: number;
  private cells = new Map<number, Rect[]>();
  /** Every rect placed or blocked, in order. */
  readonly rects: Rect[] = [];

  constructor(w: number, h: number, blocked: readonly Rect[] = []) {
    this.w = w;
    this.h = h;
    for (const r of blocked) this.occupy(r);
  }

  /** The screen size this placer covers. */
  get size(): [number, number] {
    return [this.w, this.h];
  }

  occupy(r: Rect): void {
    this.rects.push(r);
    for (const k of this.keys(r)) {
      const list = this.cells.get(k);
      if (list) list.push(r);
      else this.cells.set(k, [r]);
    }
  }

  free(r: Rect): boolean {
    if (r.x0 < 0 || r.y0 < 0 || r.x1 > this.w || r.y1 > this.h) return false;
    const g = { x0: r.x0 - GAP, y0: r.y0 - GAP, x1: r.x1 + GAP, y1: r.y1 + GAP };
    for (const k of this.keys(g)) {
      for (const o of this.cells.get(k) ?? []) if (g.x0 < o.x1 && o.x0 < g.x1 && g.y0 < o.y1 && o.y0 < g.y1) return false;
    }
    return true;
  }

  private *keys(r: Rect): Generator<number> {
    const cx0 = Math.max(0, Math.floor(r.x0 / CELL));
    const cy0 = Math.max(0, Math.floor(r.y0 / CELL));
    // A nest near the 3D camera plane can project millions of pixels away. free() only queries the screen plus GAP.
    const cx1 = Math.floor(Math.min(r.x1, this.w + GAP) / CELL);
    const cy1 = Math.floor(Math.min(r.y1, this.h + GAP) / CELL);
    for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) yield cy * 4096 + cx;
  }
}

export function overlaps(a: Rect, b: Rect): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

/** Where a badge may sit, in steps of (radius + 6) px from its anchor ant, in order of preference. */
const BADGE_SPOTS = [[0, -1], [0, 1], [1, 0], [-1, 0], [1, -1], [-1, -1], [1, 1], [-1, 1], [0, -2], [0, 2], [2, 0], [-2, 0]] as const;

/** A badge's (radius r) candidate spots around its anchor ant at (sx, sy), in BADGE_SPOTS order. */
function badgeSpots(sx: number, sy: number, r: number): Rect[] {
  return BADGE_SPOTS.map(([dx, dy]) => {
    const cx = Math.round(sx + dx * (r + 6));
    const cy = Math.round(sy + dy * (r + 6));
    return { x0: cx - r, y0: cy - r, x1: cx + r, y1: cy + r };
  });
}

/**
 * Further spots for a badge that has none of its BADGE_SPOTS clear of the markers and labels (a crowded phone board,
 * Review): centre offsets on a NEAR_STEP px grid within NEAR_MAX px of the anchor ant, nearest first.
 */
const NEAR_STEP = 4;
const NEAR_MAX = 56;
const NEAR_OFFSETS: readonly (readonly [number, number])[] = (() => {
  const out: [number, number][] = [];
  for (let dy = -NEAR_MAX; dy <= NEAR_MAX; dy += NEAR_STEP) {
    for (let dx = -NEAR_MAX; dx <= NEAR_MAX; dx += NEAR_STEP) if ((dx !== 0 || dy !== 0) && Math.hypot(dx, dy) <= NEAR_MAX) out.push([dx, dy]);
  }
  return out.sort((a, b) => Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1]) || a[1] - b[1] || a[0] - b[0]);
})();

/** A badge's (radius r) further spots around its anchor ant at (sx, sy), nearest first (NEAR_OFFSETS). */
function nearSpots(sx: number, sy: number, r: number): Rect[] {
  return NEAR_OFFSETS.map(([dx, dy]) => {
    const cx = Math.round(sx + dx);
    const cy = Math.round(sy + dy);
    return { x0: cx - r, y0: cy - r, x1: cx + r, y1: cy + r };
  });
}

function onScreen(s: Rect, [w, h]: readonly [number, number]): boolean {
  return s.x0 >= 0 && s.y0 >= 0 && s.x1 <= w && s.y1 <= h;
}

function clearOf(s: Rect, rects: readonly Rect[]): boolean {
  return !rects.some((d) => overlaps(s, d));
}

/** A fallback badge keeps the same gap from bite text as a free Placer spot. */
function clearOfCues(s: Rect, cues: readonly Rect[]): boolean {
  return !cues.some(c => s.x0 - GAP < c.x1 && c.x0 < s.x1 + GAP && s.y0 - GAP < c.y1 && c.y0 < s.y1 + GAP);
}

/**
 * Place each squad's badge (radius r) beside its anchor ant, in the order given,
 * into a placer that already holds the overlays and the markers (dots): the
 * first spot that is free; else the first that covers no marker and no mark label
 * (labels); else the nearest further spot (nearSpots) that is free, else
 * on screen and clear of the markers and labels; else the first that covers no
 * marker, the label it covers moving instead (Words.paint); else just above the ant. A badge is never dropped
 * and never covers a marker while a spot clear of the markers exists, since taps
 * go to badges before marks.
 */
export function placeBadges(placer: Placer, anchors: readonly (readonly [number, number, number])[], r: number, dots: readonly Rect[], labels: readonly Rect[] = [], cues: readonly Rect[] = []): Map<number, Rect> {
  const out = new Map<number, Rect>();
  for (const [agent, sx, sy] of anchors) {
    const spots = badgeSpots(sx, sy, r);
    const away = (s: Rect) => clearOf(s, dots) && (!cues.length || (onScreen(s, placer.size) && clearOfCues(s, cues)));
    const clear = (s: Rect) => away(s) && clearOf(s, labels);
    let further: Rect[] | undefined;
    const near = () => further ??= nearSpots(sx, sy, r);
    const spot =
      spots.find((s) => placer.free(s)) ??
      spots.find(clear) ??
      near().find((s) => placer.free(s)) ??
      near().find((s) => onScreen(s, placer.size) && clear(s)) ??
      spots.find(away) ??
      (cues.length ? near().find((s) => onScreen(s, placer.size) && away(s)) : undefined) ??
      spots.find((s) => onScreen(s, placer.size) && clearOf(s, dots)) ??
      spots.find((s) => clearOf(s, dots)) ??
      spots[0]!;
    placer.occupy(spot);
    out.set(agent, spot);
  }
  return out;
}

/** The screen rect a marker at (x, y) takes in the layout: the whole ping and its halo, so a badge does not touch it. */
export function markerRect(x: number, y: number, h = MARK_DOT.ring + 3): Rect {
  return { x0: x - h, y0: y - h, x1: x + h, y1: y + h };
}

// ---------------------------------------------------------------- markers

export interface MarkStats {
  /** Live marks this frame, each drawn as a marker. */
  marks: number;
  markers: number;
  /** Count marks with their label drawn beside them: the ones the layout had room for. */
  labels: number;
  /** Id of the live mark the most ants answered, and how many answered it. */
  topMark: number | null;
  topAnswered: number;
  /** Badges drawn over a marker: only when every spot beside the badge's ant is taken (placeBadges' last resort). */
  badgesOnDots: number;
}

/**
 * A mark's reading, as the stream carries it, for the tooltip, the feed and the agent's card: a count mark's verb, count and the ants answering it,
 * "ATTACK · 20 requested · 12 answered" (the board label keeps its own form, markLabel); a word mark's
 * words as written, "ATTACK · W · FEW", never glossed into a sentence. "" for a count mark from a stream that
 * carries no verb or count (an older recording): its marker, byline and card line stand without words,
 * since a raw identifier is never copy, and its tooltip says the details are unavailable (tipContent).
 */
export function markReading(m: { words: readonly number[]; verb?: string; count?: number; claimed?: number; caste?: string }): string {
  // A word mark is the agent's own words: in quotation marks wherever it is read, so it never reads as a game value.
  if (!isCountMark(m)) return `“${wordsText(m.words)}”`;
  if (m.verb === undefined || m.count === undefined) return "";
  const order = `${m.verb} · ${m.caste === undefined ? "" : `${m.caste} · `}${m.count} ${OPEN_COPY.requested}`;
  return m.claimed === undefined ? order : `${order} · ${m.claimed} ${OPEN_COPY.answered}`;
}

/**
 * The detail of a wordless mark the stream carries no verb for, when its marker is pointed at or tapped:
 * "Triangle's mark · tile 30, 32", with the one line under
 * it that the recording lacks the command's details; such a mark has no line in the feed.
 */
export function wordlessMarkTip(m: Pick<StreamMark, "agent" | "tileX" | "tileY">): string {
  return `${agentHandle(m.agent)}'s mark · tile ${m.tileX}, ${m.tileY}`;
}

/** A count mark's compact reading, caste word and answered/requested count (the HUD's line); full tooltip/feed copy stays in markReading. */
export function markLabel(m: { words: readonly number[]; verb?: string; count?: number; claimed?: number; caste?: string }): string | null {
  return isCountMark(m) && markSymbol(m.verb) !== null && m.count !== undefined && m.claimed !== undefined ? `${m.caste === undefined ? "" : `${m.caste} · `}${m.claimed}/${m.count}` : null;
}

/** The castes a board label shows as an icon (CASTE_ICON_PATH); "any" and an absent caste have none. */
export type LabelCaste = keyof typeof CASTE_ICON_PATH;

/**
 * What a count mark's board label draws: its caste as the caste's
 * icon, in place of the word, and its answered/requested count, "10/10"; a mark with no caste, or any caste, its count
 * alone. No kind symbol (its marker beside it carries that) and never an icon without its count. Null where markLabel
 * gives no label. The tooltip keeps the whole reading (markReading).
 */
export function boardLabel(m: { words: readonly number[]; verb?: string; count?: number; claimed?: number; caste?: string }): { figure: string; caste: LabelCaste | null } | null {
  if (markLabel(m) === null) return null;
  const caste = m.caste === "worker" || m.caste === "soldier" || m.caste === "flyer" ? m.caste : null;
  return { figure: `${m.claimed}/${m.count}`, caste };
}

/**
 * A mark laid at `laidTick`, its age at playback tick `now`: the match clock's whole seconds
 * since the second it was laid in, "12s ago", "1m 05s ago". It changes only as the playback
 * second turns, so the log line and the tooltip, re-texted at different ticks within a
 * second, read the same.
 */
export function markAge(laidTick: number, now: number, tps: number): string {
  const t = Math.max(1, tps);
  const s = Math.max(0, Math.floor(now / t) - Math.floor(laidTick / t));
  return s < 60 ? `${s}s ago` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s ago`;
}

/**
 * The tooltip's line under a mark's gloss: who laid it and how long ago, at playback tick
 * `now`. Only characters the tooltip's bitmap font carries.
 */
export function markByline(m: Pick<StreamMark, "agent" | "laidTick">, now: number, tps: number): string {
  return `by ${agentHandle(m.agent)}, ${markAge(m.laidTick, now, tps)}`;
}

/** One block of a tooltip (web/src/tip.ts): a head line, a line under it and a meta line, each empty where there is none. */
export interface TipRow {
  head: string;
  body: string;
  meta: string;
}

/** What a tooltip shows and where: beside `target` (a screen rect), its edge in `colour` (an RGB number), its rows in order. */
export interface TipContent {
  target: Rect;
  colour: number;
  rows: TipRow[];
}

/** How near (CSS px) a pointer must come to a marker to show its tooltip. */
const FOCUS_PX = 16;

/** A mark's label on the board: its count as bitmap text, its caste's icon or none, and the box it takes in the layout. */
interface Label {
  text: BitmapText;
  caste: LabelCaste | null;
  w: number;
  h: number;
  /** Its box on screen, the plate's, while placed. */
  rect: Rect | null;
}

/** The backing behind a label's icon and count: its padding each side, CSS px. */
const LABEL_PAD = { x: 4, y: 2 } as const;
/**
 * The backing's opacity: translucent, so the ground shows through and the label covers little of the board
 * (small and translucent rather than an opaque black plate). The count's and the icon's dark outlines keep both readable on light ground; the
 * backing deepens dark ground behind them. Constant through the mark's life (the marker's ring shows the age).
 */
export const LABEL_PLATE_ALPHA = 0.4;
/** A caste icon's stroke in its 24-unit box (as the HUD draws it, ui/deck/icons.ts), and its dark outline each side, CSS px. */
const ICON_STROKE = 2.6;
const ICON_OUTLINE_PX = 1.25;
/** Each caste's icon path, parsed once. */
const CASTE_PATHS: Record<LabelCaste, GraphicsPath> = { worker: new GraphicsPath(CASTE_ICON_PATH.worker), soldier: new GraphicsPath(CASTE_ICON_PATH.soldier),
  flyer: new GraphicsPath(CASTE_ICON_PATH.flyer) };

/**
 * Each standing queen's nest on screen, her tile and the queen zone's radius around it, as a rect for the layout to
 * keep the marks' labels and the squads' badges clear of (labels sit beside clusters,
 * never across nests or queens). Positions are the stream's, in sub-tiles.
 */
export function nestRects(queens: readonly { x: number; y: number; lostTick: number | null }[], radiusTiles: number, toScreen: (tx: number, ty: number) => [number, number]): Rect[] {
  return queens
    .filter((q) => q.lostTick === null)
    .map((q) => {
      const tx = Math.floor(q.x / SUB_TILE);
      const ty = Math.floor(q.y / SUB_TILE);
      const [ax, ay] = toScreen(tx - radiusTiles, ty - radiusTiles);
      const [bx, by] = toScreen(tx + 1 + radiusTiles, ty + 1 + radiusTiles);
      return { x0: Math.min(ax, bx), y0: Math.min(ay, by), x1: Math.max(ax, bx), y1: Math.max(ay, by) };
    });
}

/**
 * The ground around one queen (her tile and radiusTiles around it) as the screen box of its four corners through the
 * board's camera, lost or standing: on the tilted 3D board that ground is a trapezoid, so its box takes every corner.
 * The stills' fall check reads it (web/capture/scene-checks.ts: the fallen queen whole in frame at every viewport).
 */
export function nestZoneRect(q: { x: number; y: number }, radiusTiles: number, toScreen: (tx: number, ty: number) => [number, number]): Rect {
  const tx = Math.floor(q.x / SUB_TILE);
  const ty = Math.floor(q.y / SUB_TILE);
  const r: Rect = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const [cx, cy] of [[tx - radiusTiles, ty - radiusTiles], [tx + 1 + radiusTiles, ty - radiusTiles], [tx - radiusTiles, ty + 1 + radiusTiles], [tx + 1 + radiusTiles, ty + 1 + radiusTiles]] as const) {
    const [x, y] = toScreen(cx, cy);
    r.x0 = Math.min(r.x0, x); r.x1 = Math.max(r.x1, x);
    r.y0 = Math.min(r.y0, y); r.y1 = Math.max(r.y1, y);
  }
  return r;
}

/**
 * The short leader from a marker's ring to its label's plate: from the ring's edge
 * to the plate's near edge, on the side the plate lies (labelSpots: right, left, under, over), as [x0, y0, x1, y1].
 */
export function leaderLine(x: number, y: number, plate: Rect): [number, number, number, number] {
  const r = MARK_DOT.ring;
  if (plate.x0 >= x + r) return [x + r, y, plate.x0, y];
  if (plate.x1 <= x - r) return [x - r, y, plate.x1, y];
  if (plate.y0 >= y + r) return [x, y + r, x, plate.y0];
  return [x, y - r, x, plate.y1];
}

/**
 * Where a label of w x h may sit beside the marker at (x, y), in order of preference: to its
 * right, to its left, under it, over it, each clear of the marker's halo (markerRect) by the
 * layout's gap. Rounded to whole px, so the text stays crisp.
 */
export function labelSpots(x: number, y: number, w: number, h: number): Rect[] {
  const d = MARK_DOT.ring + 8;
  const at = (x0: number, y0: number): Rect => ({ x0: Math.round(x0), y0: Math.round(y0), x1: Math.round(x0) + w, y1: Math.round(y0) + h });
  return [at(x + d, y - h / 2), at(x - d - w, y - h / 2), at(x - w / 2, y + d), at(x - w / 2, y - d - h)];
}

/**
 * A LINE mark's dotted line, CSS px: each
 * dot's radius, the spacing between dot centres along the projected line, and the larger dot at its far end.
 */
export const LINE_DOTS = { r: 2, step: 8, endR: 3.5 } as const;

/** A LINE mark's second endpoint, when the stream carries both of its fields (version 22); null for every other mark. */
export function lineEnd(m: Pick<StreamMark, "verb" | "toTileX" | "toTileY">): { tileX: number; tileY: number } | null {
  return m.verb === "LINE" && m.toTileX !== undefined && m.toTileY !== undefined ? { tileX: m.toTileX, tileY: m.toTileY } : null;
}

/**
 * The closest a LINE mark's dot is drawn to the dot drawn before it, CSS px. Closer dots would only pile onto the same
 * solid bar, as they do where a line end near the 3D camera spreads the line's samples far past the screen.
 */
const LINE_DOT_MIN_GAP = 0.5;

/** A point in homogeneous screen coordinates [X, Y, w]: on screen at (X / w, Y / w), CSS px, w being its clip w. */
export type ClipPoint = readonly [number, number, number];

/** One row of the 3D board's projection: a world point (x, y, z) gives x r[0] + y r[1] + z r[2] + r[3], summed in that order. */
export type ClipRow = readonly [number, number, number, number];

/**
 * The 3D board's projection of a world point (x, y up, z) as its X, Y and w rows: toScreen divides X and Y by w, sign
 * and all, from exactly these sums (Babylon's Vector3.ProjectToRef), so a point behind the camera is mirrored onto the
 * screen and one at w = 0 has no screen point.
 */
export type Clip = readonly [ClipRow, ClipRow, ClipRow];

/**
 * A 3D board's ground relief as groundSpan reads it: its height (world y) at tile (tx, ty); slope, its steepest rise per
 * tile anywhere; and, where it is made of pieces on each of which heightAt is bilinear in tx and ty, cuts: where the
 * straight tile segment (ax, ay) to (bx, by) passes from one piece to the next, as fractions of the way along it in
 * order, or null where it does so more than most times. reach: how far, in tiles, heightAt's own rounding reaches past
 * u (|tx| + |ty|), u = 2^-53: at a tile point on the board it is within 4u |h| + u slope (|tx| + |ty| + reach) of the
 * relief's height h there (CLIP_ROUNDING); none is 0.
 */
export type Relief = {
  heightAt(tx: number, ty: number): number;
  readonly slope: number;
  readonly reach?: number;
  cuts?(ax: number, ay: number, bx: number, by: number, most: number): readonly number[] | null;
};

/**
 * The ground of a 3D board on screen, as lineDots reads it. span: the ground on the straight tile segment (ax, ay) to
 * (bx, by), ends included, as homogeneous points. Where curve is true they are quadratic Bézier pieces end to end (the
 * first end, then each piece's control point and far end), which are that ground exactly but for rounding; otherwise
 * the corners of a hull that holds it. Either way the ground lies in their convex hull. error: a bound on the rounding,
 * in X, Y and w, of every point the spans along the segment (ax, ay) to (bx, by) give, and of toScreen's own for each
 * tile point along it, against the projection of the ground itself.
 */
export type GroundSpan = {
  span(ax: number, ay: number, bx: number, by: number): { readonly curve: boolean; readonly points: readonly ClipPoint[] };
  error(ax: number, ay: number, bx: number, by: number): readonly [number, number, number];
};

/** The most relief pieces groundSpan follows piece by piece along one segment; past them it bounds it by slope alone. */
const SPAN_PIECES = 16;

/**
 * groundSpan's rounding bound, as a share of S = |r0| X + |r1| Y + |r2| Z + |r3| for each row r of the clip, where X, Y
 * and Z are the magnitudes error() gives each world coordinate over the line: X = max |tx| + 1; Z = max(|ty|,
 * |mapH - ty|) + 1, as z = mapH - ty is rounded from ty; Y = 3 (H + slope len) + slope (X + Z + reach) + 1, where H is
 * the larger end height and reach the relief's (Relief). Counted to first order in u = 2^-53, the unit roundoff of a
 * double, each operation rounding within u of its result:
 * - The sum x r0 + y r1 + z r2 + r3: the first product passes through four roundings, so the sum is within 4u S of the
 *   same sum of its inputs as rounded, which are within X, Y and Z.
 * - A tile point a + (b - a) t: a cut t, (line - a) / (b - a), is within 3u of itself and a midpoint (t0 + t1) / 2
 *   within 4u; b - a, the product and the sum add three more, so each coordinate is within 6u |b - a| + u |p|, at most
 *   13u X (or 13u max |ty|), and z = mapH - p within 14u Z. A midpoint is within 8.5u len + u (X + Z) of where it
 *   should be, and a cut point (t within 3u, so 5u |b - a|) within 7.1u len + u (X + Z), as |dx| + |dy| <= 1.42 len.
 * - A height, heightAt (ground.ts): the grid index lo + f is rounded within u (lo + 1) cells and f within 3u of a cell,
 *   which with its bilinear sum, within 4u |h| + 5u slope cell, keeps it within 4u |h| + u slope (|tx| + |ty| + reach)
 *   (Relief's reach); at a point off by d it is off by slope d more.
 * - A control height 2 hm - (h0 + h1) / 2 doubles hm's error, halves the sum of h0's and h1's and rounds twice. With
 *   H' the most |h| along the line, hm is within 4u H' + 8.5u slope len + u slope (2 (X + Z) + reach), h0 and h1
 *   each within 4u H' + 7.1u slope len + u slope (2 (X + Z) + reach), and the two roundings within u H' (h0 + h1) and
 *   3u H' (the difference); so the control height is within (8 + 4 + 1 + 3)u H' + (2 x 8.5 + 7.1)u slope len +
 *   u slope (6 (X + Z) + 3 reach). As H' <= H + slope len / 2, 16u H' adds 8u slope len: 16u H + (8 + 2 x 8.5 + 7.1 =
 *   32.1)u slope len + u slope (6 (X + Z) + 3 reach), at most 10.7u Y (16/3 of its 3 H, 32.1/3 of its 3 slope len, 6
 *   of its slope (X + Z + reach)). An end height is within 4/3 u Y. A hull corner's (h0 + h1) / 2 -+ band: its band,
 *   slope hypot(bx - ax, by - ay) / 2, is within 4u of itself (one for the subtractions, two for Math.hypot, one for
 *   the product), so with the ends' heights, the sum and the difference it is within 6u H + 2.5u slope len +
 *   u slope (X + Z + reach), at most 2u Y.
 * So each point, and toScreen's own for each tile point (4u for its sum, 4/3 u Y for its height, u Z for z), is within
 * 4u S + 14u S = 18u S, under 32u; twice that leaves room for the tests lineDots evaluates on the points.
 */
const CLIP_ROUNDING = 64 * 2 ** -53;

/**
 * The 3D board's GroundSpan: its toScreen projects tile (tx, ty) as world point (tx, relief.heightAt(tx, ty), mapH - ty)
 * through clip. Over a relief piece where heightAt is bilinear, the ground along a straight tile segment is quadratic in
 * the distance along it (x and z linear, y quadratic), and clip is linear in the world point, so its homogeneous screen
 * coordinates are exactly the quadratic Bézier curve whose control points are both ends and the point over the middle
 * at twice the middle's height less the mean of the ends'. Where the segment crosses more pieces than SPAN_PIECES, or the
 * relief gives none, the relief keeps within relief.slope of both ends' heights, so the ground lies in the upright
 * quadrilateral over the two ends spanning the heights it can reach, whose corners hold it in their hull.
 */
export function groundSpan(clip: Clip, relief: Relief, mapH: number): GroundSpan {
  const [rx, ry, rw] = clip;
  const project = (x: number, y: number, z: number): ClipPoint => [
    x * rx[0] + y * rx[1] + z * rx[2] + rx[3],
    x * ry[0] + y * ry[1] + z * ry[2] + ry[3],
    x * rw[0] + y * rw[1] + z * rw[2] + rw[3],
  ];
  return {
    span(ax, ay, bx, by) {
      const ha = relief.heightAt(ax, ay), hb = relief.heightAt(bx, by);
      const cuts = relief.cuts?.(ax, ay, bx, by, SPAN_PIECES - 1) ?? null;
      if (cuts === null) {
        const band = relief.slope * Math.hypot(bx - ax, by - ay) / 2;
        const lo = Math.min(ha, hb, (ha + hb) / 2 - band), hi = Math.max(ha, hb, (ha + hb) / 2 + band);
        return { curve: false, points: [project(ax, lo, mapH - ay), project(ax, hi, mapH - ay), project(bx, lo, mapH - by), project(bx, hi, mapH - by)] };
      }
      const points: ClipPoint[] = [project(ax, ha, mapH - ay)];
      let t0 = 0, h0 = ha;
      for (const t1 of [...cuts, 1]) {
        const tm = (t0 + t1) / 2;
        const mx = ax + (bx - ax) * tm, my = ay + (by - ay) * tm;
        const [qx, qy] = t1 === 1 ? [bx, by] : [ax + (bx - ax) * t1, ay + (by - ay) * t1];
        const h1 = t1 === 1 ? hb : relief.heightAt(qx, qy);
        points.push(project(mx, 2 * relief.heightAt(mx, my) - (h0 + h1) / 2, mapH - my), project(qx, h1, mapH - qy));
        t0 = t1; h0 = h1;
      }
      return { curve: true, points };
    },
    error(ax, ay, bx, by) {
      // The largest magnitude each world coordinate takes, as CLIP_ROUNDING counts them: control points' heights reach
      // three times the ground's, and z is rounded from tile y.
      const len = Math.hypot(bx - ax, by - ay);
      const x = Math.max(Math.abs(ax), Math.abs(bx)) + 1, z = Math.max(Math.abs(mapH - ay), Math.abs(mapH - by), Math.abs(ay), Math.abs(by)) + 1;
      const y = 3 * (Math.max(Math.abs(relief.heightAt(ax, ay)), Math.abs(relief.heightAt(bx, by))) + relief.slope * len) + relief.slope * (x + z + (relief.reach ?? 0)) + 1;
      const e = (r: ClipRow) => CLIP_ROUNDING * (Math.abs(r[0]) * x + Math.abs(r[1]) * y + Math.abs(r[2]) * z + Math.abs(r[3]));
      return [e(rx), e(ry), e(rw)];
    },
  };
}

/** The quadratic Bézier value with control values a, b, c at t. */
const bezAt = (a: number, b: number, c: number, t: number): number => a * (1 - t) * (1 - t) + 2 * b * t * (1 - t) + c * t * t;

/** The least quadratic Bézier value with control values a, b, c for 0 <= t <= 1. */
function quadLeast(a: number, b: number, c: number): number {
  let low = Math.min(a, c);
  const k = a - 2 * b + c;
  if (k > 0) {
    const t = (a - b) / k;
    if (t > 0 && t < 1) low = Math.min(low, bezAt(a, b, c, t));
  }
  return low;
}

/** The roots of a t^2 + b t + c strictly between 0 and 1, in order. */
function rootsIn(a: number, b: number, c: number): number[] {
  let r: number[] = [];
  if (a === 0) r = b === 0 ? [] : [-c / b];
  else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const q = -0.5 * (b + (b < 0 ? -1 : 1) * Math.sqrt(disc));
      r = q === 0 ? [0] : [q / a, c / q];
    }
  }
  return r.filter((t) => t > 0 && t < 1).sort((p, q) => p - q);
}

/** The next double above v, a positive finite number. */
function nextUp(v: number): number {
  const d = new DataView(new ArrayBuffer(8));
  d.setFloat64(0, v);
  const lo = d.getUint32(4) + 1;
  d.setUint32(4, lo >>> 0);
  if (lo > 0xffffffff) d.setUint32(0, d.getUint32(0) + 1);
  return d.getFloat64(0);
}

/** A ground LINE's visible dots. Its larger end dot is absent at or behind the 3D camera. */
type GroundLine = { dots: [number, number][]; end: [number, number] | null };

/**
 * The dotted line from a LINE mark's marker at screen (x, y) to its far end: points sampled in tile space between the
 * two tile centres and projected one by one through toScreen, so on the 3D board they follow the ground's relief, about
 * LINE_DOTS.step px apart on screen. Dots under the marker's ring or the end dot are left out; non-finite points too.
 * Only the dots that reach screen (padded by a dot and its outline) are drawn, each at least LINE_DOT_MIN_GAP from the
 * dot drawn before it. Past 2^53 samples, where a double no longer holds each whole number, the samples are every
 * double below n.
 *
 * The sampling and work bound below count dots before filtering by depth. On the 3D board only dots with positive
 * clip w are painted, but the others still count for spacing and the projected end still reserves its layout space.
 * This keeps every dot and label in front of the camera where it was, even between the eye and the near plane.
 *
 * With a span (the 3D board's groundSpan) the samples are still taken in order, but a run of them is passed over whole
 * where its ground is proven past a bound: one side of the screen (on either side of the camera's depth-0 plane), the
 * marker's ring, the end dot, or the LINE_DOT_MIN_GAP circle around the last dot drawn. The proof is in homogeneous
 * coordinates, before any division by w, so w = 0 is an ordinary point. Each test is a function of the point that is
 * |w| times how far past its bound the point lies, CSS px: for an edge the least of two linear functions, one for each
 * sign of w; for a circle of radius d about (px, py), d s w less the distance of (X, Y) from (px w, py w), with s = 1 or
 * -1, which is concave. Over a Bézier piece an edge test's two functions are quadratics, taken at their least; a circle
 * test holds where all control points pass it, or else where d s w plus the slack stays above 0 and its square stays
 * above that distance's square, a quartic taken at its ends and least turning points. Over a hull, every corner must
 * pass. A test may pass a little short of its bound: by T for a sample alone and 4 T for a run of several, where T is
 * the rounding bound error() gives, weighted by the test's coefficients: eX + (|cx| + hx) ew for the right or left edge
 * of a screen centred at cx with half width hx, likewise for the top and bottom, and eX + eY + (|px| + |py| + d) ew for
 * a circle. The gap circle proves only what lies inside it, by 5 T alone and 2 T in a run, until a sample on screen is
 * met under LINE_DOT_MIN_GAP from the dot drawn before it, when the line's dots are no longer all that far apart; after
 * that it is like the others.
 *
 * So a sample may be left out where its point lies within 6 T / |w| px of the screen's padded edge, the marker's ring
 * or the end dot on the side where it is drawn: T for its own rounding, 4 T for a run's slack and T for the curve's. At
 * the board's usual depths that is about 1e-9 px; near the camera's depth-0 plane it widens as 1 / |w|, as the
 * projection's own error does. Every dot drawn is one of the line's samples drawn by the rule above; every sample left
 * out is one the rule leaves out, or one within that tolerance (and the gap after it is measured from the dots drawn).
 *
 * The work is bounded. Each turn of the loop below either takes one sample alone, or passes over a run: tried at the
 * length of the run before and the sample beside it, then doubling while it holds, then cut back, where the proving
 * test's value, taken as linear, runs out and at the sample beside it, or halfway: at most 4L + 7 spans in all, L =
 * ceil(log2(n)) + 1, and at most one toScreen call. A sample that fails every test alone lies past rounding on the
 * screen and clear of the marker's ring and the end dot, and, but for the one sample that ends the gap circle's
 * inside-only proof, clear of the gap circle too, so it is drawn: at most D + 1 such turns and toScreen calls (and one
 * for the end) for D dots drawn. Samples at the same tile point give the same screen point, so after one is taken the
 * rest are passed over by comparing tile points alone. A run ends where the run one sample longer fails every test.
 * Where the next sample passes a test alone and the span held at most SPAN_PIECES relief pieces, so was tested exactly
 * but for rounding, that test's function rises through a band of width T between the run's start and that sample.
 * Over one relief piece an edge test's two quadratics each do that at most once, and a circle test's function, whose
 * crossings of a level are roots of a quartic, at most three times; the gap circle changes only when a dot is drawn or
 * its proof turns two-sided. So for a line across P relief pieces drawing D dots, the turns are at most
 * 10 + 8D + 27P: D + 1 taking a sample, D + 1 runs before those, 1 at the end, P / 14 + 1 runs over more than
 * SPAN_PIECES pieces, and 8P + 12P + 6(P + D + 1) rises through the edge, ring and end dot, and gap tests.
 */
export function lineDots(m: Pick<StreamMark, "tileX" | "tileY">, end: { tileX: number; tileY: number }, x: number, y: number, toScreen: (tx: number, ty: number) => [number, number], screen: ScreenRect = EVERYWHERE, span?: GroundSpan): (GroundLine & { layoutEnd: [number, number] }) | null {
  const bx = end.tileX + 0.5, by = end.tileY + 0.5;
  const layoutEnd = toScreen(bx, by), [ex, ey] = layoutEnd;
  if (!Number.isFinite(ex) || !Number.isFinite(ey)) return null;
  const n = Math.max(1, Math.ceil(Math.hypot(ex - x, ey - y) / LINE_DOTS.step));
  const dots: [number, number][] = [];
  // A span over a single tile point gives the very w that toScreen divided by, on a curve or in a hull.
  const showEnd = !span || span.span(bx, by, bx, by).points[0]![2] > 0;
  const line = { dots, end: showEnd ? layoutEnd : null, layoutEnd };
  if (!Number.isFinite(n)) return line;
  const pad = LINE_DOTS.r + 2;
  const r = { x0: screen.x0 - pad, y0: screen.y0 - pad, x1: screen.x1 + pad, y1: screen.y1 + pad };
  const ring = MARK_DOT.ring + LINE_DOTS.r + 1, endRing = LINE_DOTS.endR + LINE_DOTS.r + 1;
  const tx = (i: number) => m.tileX + 0.5 + (end.tileX - m.tileX) * (i / n);
  const ty = (i: number) => m.tileY + 0.5 + (end.tileY - m.tileY) * (i / n);
  let last: [number, number] | null = null;
  // Whether a screen point is drawn as a line's dot was: on screen and clear of the marker's ring and the end dot.
  const shown = ([dx, dy]: [number, number]): boolean => Number.isFinite(dx) && Number.isFinite(dy) && dx >= r.x0 && dx <= r.x1 && dy >= r.y0 && dy <= r.y1 && Math.hypot(dx - x, dy - y) >= ring && Math.hypot(dx - ex, dy - ey) >= endRing;
  // Whether a screen point is at least LINE_DOT_MIN_GAP from the last dot drawn.
  const clear = ([dx, dy]: [number, number]): boolean => last === null || Math.hypot(dx - last[0], dy - last[1]) >= LINE_DOT_MIN_GAP;
  const draw = (p: [number, number], inFront = true) => {
    if (inFront) dots.push(p);
    last = p;
  };
  // The sample after s: s + 1, or the next double where s is past the whole numbers a double holds.
  const after = (s: number) => (s + 1 > s ? s + 1 : nextUp(s));
  if (span === undefined) {
    for (let i = 1; i < n; i = after(i)) {
      const p = toScreen(tx(i), ty(i));
      if (shown(p) && clear(p)) draw(p);
    }
    return line;
  }

  // The last sample, the largest below n.
  let lastSample = n - 1;
  for (let d = 2; !(lastSample < n); d *= 2) lastSample = n - d;
  const [eX, eY, eW] = span.error(m.tileX + 0.5, m.tileY + 0.5, end.tileX + 0.5, end.tileY + 0.5);
  type Lin = readonly [number, number, number];
  // A test: an edge's two linear functions of a point (a X + b Y + c w), or a circle; with its rounding bound T, and
  // what it takes for a sample alone and a run of several to pass, in T below 0.
  type Test = ({ readonly lin: readonly [Lin, Lin] } | { readonly circle: readonly [number, number, number, number] }) & { readonly slack: number; readonly alone: number; readonly run: number };
  const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2, hx = (r.x1 - r.x0) / 2, hy = (r.y1 - r.y0) / 2;
  const sx = eX + (Math.abs(cx) + hx) * eW, sy = eY + (Math.abs(cy) + hy) * eW;
  const edges: Test[] = [
    { lin: [[1, 0, -cx - hx], [1, 0, -cx + hx]], slack: sx, alone: 1, run: 4 },
    { lin: [[-1, 0, cx - hx], [-1, 0, cx + hx]], slack: sx, alone: 1, run: 4 },
    { lin: [[0, 1, -cy - hy], [0, 1, -cy + hy]], slack: sy, alone: 1, run: 4 },
    { lin: [[0, -1, cy - hy], [0, -1, cy + hy]], slack: sy, alone: 1, run: 4 },
  ];
  const circle = (px: number, py: number, d: number, alone = 1, run = 4): Test[] => [1, -1].map((s) => ({ circle: [px, py, d, s] as const, slack: eX + eY + (Math.abs(px) + Math.abs(py) + d) * eW, alone, run }));
  // Until a sample on screen is found under LINE_DOT_MIN_GAP from the dot drawn before it, the gap circle proves only
  // what lies inside it by 2 T past rounding (5 T for a sample alone); after that, like the others.
  let dense = false;
  const fixed = [...edges, ...circle(x, y, ring), ...circle(ex, ey, endRing)];
  let tests = fixed;
  const lin = ([a, b, c]: Lin, [X, Y, w]: ClipPoint) => a * X + b * Y + c * w;
  // Whether test t holds, with slack -s, all along the ground a span gives.
  const holds = (t: Test, S: ReturnType<GroundSpan["span"]>, s: number): boolean => {
    const P = S.points;
    if ("lin" in t) {
      for (const f of t.lin) {
        if (!S.curve) {
          if (!P.every((p) => lin(f, p) > -s)) return false;
          continue;
        }
        for (let q = 0; q + 2 < P.length; q += 2) if (!(quadLeast(lin(f, P[q]!), lin(f, P[q + 1]!), lin(f, P[q + 2]!)) > -s)) return false;
      }
      return true;
    }
    const [px, py, d, sign] = t.circle;
    if (P.every(([X, Y, w]) => d * sign * w - Math.hypot(X - px * w, Y - py * w) > -s)) return true;
    if (!S.curve) return false;
    for (let q = 0; q + 2 < P.length; q += 2) {
      const [a, b, c] = [P[q]!, P[q + 1]!, P[q + 2]!];
      // Where q(t) = d sign w + s stays above 0, the test holds where q^2 - u^2 - v^2 does, u = X - px w and v = Y - py w.
      const Q = [a, b, c].map(([, , w]) => d * sign * w + s) as unknown as Lin;
      if (!(quadLeast(Q[0], Q[1], Q[2]) > 0)) return false;
      const U = [a, b, c].map(([X, , w]) => X - px * w) as unknown as Lin, V = [a, b, c].map(([, Y, w]) => Y - py * w) as unknown as Lin;
      const val = (k: Lin, t: number) => bezAt(k[0], k[1], k[2], t);
      const slope = (k: Lin, t: number) => 2 * ((k[1] - k[0]) * (1 - t) + (k[2] - k[1]) * t);
      const bend = (k: Lin) => 2 * (k[0] - 2 * k[1] + k[2]);
      const F = (t: number) => val(Q, t) ** 2 - val(U, t) ** 2 - val(V, t) ** 2;
      const dF = (t: number) => val(Q, t) * slope(Q, t) - val(U, t) * slope(U, t) - val(V, t) * slope(V, t);
      const ddF = (t: number) => slope(Q, t) ** 2 + val(Q, t) * bend(Q) - slope(U, t) ** 2 - val(U, t) * bend(U) - slope(V, t) ** 2 - val(V, t) * bend(V);
      // dF is cubic, monotone between the roots of ddF, a quadratic; F's least values are at the ends, those roots, and
      // where dF rises through 0 between them, found by halving.
      const g0 = ddF(0), gh = ddF(0.5), g1 = ddF(1), ga = 2 * (g1 - 2 * gh + g0);
      const ts = [0, ...rootsIn(ga, g1 - g0 - ga, g0), 1];
      for (let k = 0; k < ts.length; k++) {
        if (!(F(ts[k]!) > 0)) return false;
        if (k + 1 === ts.length) break;
        let lo = ts[k]!, hi = ts[k + 1]!;
        if (!(dF(lo) < 0 && dF(hi) > 0)) continue;
        for (;;) {
          const mid = (lo + hi) / 2;
          if (!(mid > lo && mid < hi)) break;
          if (dF(mid) < 0) lo = mid;
          else hi = mid;
        }
        if (!(F(lo) > 0) || !(F(hi) > 0)) return false;
      }
    }
    return true;
  };
  // A test's value at a point: |w| times how far past its bound the point lies, CSS px.
  const value = (t: Test, p: ClipPoint): number => {
    if ("lin" in t) return Math.min(lin(t.lin[0], p), lin(t.lin[1], p));
    const [px, py, d, sign] = t.circle;
    return d * sign * p[2] - Math.hypot(p[0] - px * p[2], p[1] - py * p[2]);
  };
  // Which test proves samples i to j, both included, not drawn, -1 for none: a sample alone with slack T, several with
  // 4 T. over is set to the point over sample j.
  let over: ClipPoint = [NaN, NaN, NaN];
  const passed = (i: number, j: number): number => {
    const S = span.span(tx(i), ty(i), tx(j), ty(j));
    over = S.points[S.points.length - 1]!;
    return tests.findIndex((t) => holds(t, S, (i === j ? t.alone : t.run) * t.slack));
  };
  // The last sample from `from` on (where ok holds) up to the line's last for which ok holds, the next one failing:
  // tried at from + hint and the sample beside it, then doubling while it holds, then cut back between the last that
  // holds and the first that fails. With guess, a cut is first tried where guess puts it and at the sample beside that,
  // unless that left over half the gap, when the next try is halfway: at most three tries for each halving.
  const reach = (from: number, hint: number, ok: (j: number) => boolean, guess?: (good: number, bad: number) => number): number => {
    let good = from, bad = Infinity;
    const at = (j: number): boolean => {
      if (ok(j)) good = j;
      else bad = j;
      return good === j;
    };
    const h = Math.min(from + hint, lastSample);
    if (h > good) {
      const k = at(h) ? after(h) : h - 1;
      if (k > good && k < bad && k <= lastSample) at(k);
    }
    for (let d = Math.max(1, good - from); bad === Infinity && good < lastSample; d *= 2) {
      let j = Math.min(from + 2 * d, lastSample);
      if (!(j > good)) j = after(good);
      at(j);
    }
    for (let halve = guess === undefined; bad < Infinity;) {
      const width = bad - good;
      let mid = good + Math.floor(width / 2);
      const g = halve ? NaN : guess!(good, bad);
      if (g > good && g < bad) mid = g;
      if (!(mid > good && mid < bad)) mid = after(good);
      if (!(mid < bad)) break;
      if (!halve) {
        const k = at(mid) ? after(mid) : mid - 1;
        if (k > good && k < bad) at(k);
        halve = bad - good > width / 2;
      } else {
        at(mid);
        halve = guess === undefined;
      }
    }
    return good;
  };
  let stride = 1;
  for (let i = 1; i < n;) {
    tests = last === null ? fixed : [...fixed, ...(dense ? circle(last[0], last[1], LINE_DOT_MIN_GAP) : circle(last[0], last[1], LINE_DOT_MIN_GAP, -5, -2))];
    if (passed(i, i) < 0) {
      const p = toScreen(tx(i), ty(i));
      if (shown(p)) {
        // passed(i, i) left this sample's homogeneous point in over.
        if (clear(p)) draw(p, over[2] > 0);
        else dense = true;
      }
      // The samples after i at the same tile point give the same screen point, so none of them is drawn.
      const [ix, iy] = [tx(i), ty(i)];
      const same = (j: number) => tx(j) === ix && ty(j) === iy;
      const next = after(i);
      i = next <= lastSample && same(next) ? after(reach(next, 1, same)) : next;
      continue;
    }
    // The test that proved the run so far, and its value over the last sample that held and the first that failed: the
    // cut is guessed where that value, taken as linear between them, runs out.
    let why = -1, pGood: ClipPoint = over, pBad: ClipPoint = over;
    const runs = (j: number): boolean => {
      const k = passed(i, j);
      if (k < 0) pBad = over;
      else { why = k; pGood = over; }
      return k >= 0;
    };
    const ok = reach(i, stride, runs, (good, bad) => {
      if (why < 0) return NaN;
      const t = tests[why]!, a = value(t, pGood) + t.run * t.slack, b = value(t, pBad) + t.run * t.slack;
      return Number.isFinite(a) && Number.isFinite(b) && a > 0 && b < 0 ? good + Math.floor((bad - good) * (a / (a - b))) : NaN;
    });
    stride = Math.max(1, ok - i);
    i = after(ok);
  }
  return line;
}

/**
 * A flyer patrol's air route, CSS px: each dash's length and the gap after it along a leg, the dash's width in the
 * owner's shade, and the light halo under it (ground marks are outlined dark); and the light ring each of its markers
 * wears just outside its dark outline (ringR, ringW), so a route reads as one even where its markers touch.
 */
export const AIR_ROUTE = { dash: 10, gap: 6, width: 2.5, halo: 5.5, ringR: MARK_DOT.ring + 4.5, ringW: 2.5 } as const;

/** How far a marker's ring and its dark outline reach from its centre, CSS px. */
const MARKER_EDGE = MARK_DOT.ring + (MARK_DOT.ringW + 2.5) / 2;

/**
 * The patrol link range of the board's rules, in the match's own tiles: the rules' patrolLinkTiles at the setup's grid
 * scale (12 for redesign at grid scale 2). The public stream withholds the rules' name, so a redesign board is known by
 * its streamed queen HP, as for its other rules (variant.ts). Null for rules without patrol marks, an unnamed board
 * without HP, or no setup or grid scale.
 */
export function patrolRangeTiles(board: { readonly setup?: StreamSetup; readonly queens?: Board["queens"] } | undefined): number | null {
  const setup = board?.setup;
  if (setup?.gridScale === undefined) return null;
  const tiles = boardPatrolLinkTiles({ setup, queens: board?.queens });
  return tiles === undefined ? null : tiles * setup.gridScale;
}

/**
 * Each air route: a chain of two or more flyer PATROL marks, in chain (laid) order, as the simulation links them
 * (linkPatrolMarks) at rangeTiles; none without a range. Ground patrol chains are not air routes.
 */
export function airRoutes(marks: readonly StreamMark[], rangeTiles: number | null): (readonly StreamMark[])[] {
  if (rangeTiles === null) return [];
  const routes = new Set<readonly StreamMark[]>();
  for (const { chain } of linkPatrolMarks(marks, rangeTiles).values()) if (chain.length > 1 && chain[0]!.caste === "flyer") routes.add(chain);
  return [...routes];
}

/**
 * An air route's dashes, [x0, y0, x1, y1] each, through its markers' screen points in chain order: a leg from each
 * to the next, and back from the last to the first for three or more (two marks are one leg, flown back and forth).
 * A waypoint not drawn (null, hidden by a colony's view) has no point, so the legs to and from it have none.
 * Each leg is straight on screen, never laid along the ground's relief as a LINE mark's dots are, and starts and ends
 * clear of the markers' rings. A leg too short for a whole dash clear of the rings is one dash across whatever gap is
 * left between the markers' outlines; a leg with a non-finite end, or between markers that touch, has none.
 * Only the dashes that reach screen (padded by the halo) are cut, so a leg that projects millions of px long costs no
 * more than one across the screen. With front, the markers' tile centres and the board's projection that gives no
 * screen point for ground at or behind the 3D camera's near plane (screen-path.ts), a leg with one marker at or behind
 * that plane runs from the other marker to where the leg crosses it (projectedPath), with no ring to keep clear of
 * there, and a leg with neither marker in front has none.
 */
export function airRouteDashes(points: readonly (readonly [number, number] | null)[], screen: ScreenRect = EVERYWHERE, front?: { tiles: readonly (readonly [number, number])[]; inFront: Project }): [number, number, number, number][] {
  const legs = points.length < 2 ? 0 : points.length === 2 ? 1 : points.length;
  const pad = AIR_ROUTE.halo / 2 + 1;
  const r = { x0: screen.x0 - pad, y0: screen.y0 - pad, x1: screen.x1 + pad, y1: screen.y1 + pad };
  const dashes: [number, number, number, number][] = [];
  for (let i = 0; i < legs; i++) {
    const j = (i + 1) % points.length;
    const from = points[i] ?? null, to = points[j] ?? null;
    if (from === null || to === null) continue;
    let a = from, b = to, open = false;
    if (front !== undefined) {
      // Only the leg's ends: where one is not in front, the point where the leg crosses the near plane.
      const path = projectedPath(front.tiles[i]!, front.tiles[j]!, front.inFront, 1, 1);
      if (path === null) continue;
      if (path.start === null) [a, b, open] = [b, path.points[0]!, true];
      else if (path.end === null) [b, open] = [path.points[1]!, true];
    }
    legDashes(a, b, open, r, dashes);
  }
  return dashes;
}

/** One leg's dashes from marker point a to b, a marker's point or, open, the near plane's crossing; those reaching r. */
function legDashes([ax, ay]: readonly [number, number], [bx, by]: readonly [number, number], open: boolean, r: ScreenRect, out: [number, number, number, number][]): void {
  const length = Math.hypot(bx - ax, by - ay);
  if (!(Number.isFinite(length) && length > 0)) return;
  const cut = clipToRect([ax, ay], [bx, by], r);
  if (cut === null) return;
  const ux = (bx - ax) / length, uy = (by - ay) / length;
  const dash = (s: number, e: number): [number, number, number, number] => [ax + ux * s, ay + uy * s, ax + ux * e, ay + uy * e];
  const clear = MARK_DOT.ring + 3, end = length - (open ? 0 : clear);
  if (end - clear >= AIR_ROUTE.dash) {
    // Dash k starts at clear + k * period, from its own index; from the first that ends past the leg's part on screen
    // to the last that starts before its end there.
    const period = AIR_ROUTE.dash + AIR_ROUTE.gap;
    const lo = cut[0] * length, hi = Math.min(end, cut[1] * length);
    for (let k = Math.max(0, Math.floor((lo - clear - AIR_ROUTE.dash) / period) + 1); clear + k * period < hi; k++) {
      const s = clear + k * period;
      out.push(dash(s, Math.min(s + AIR_ROUTE.dash, end)));
    }
  } else if (length - MARKER_EDGE - (open ? 0 : MARKER_EDGE) >= 1) {
    out.push(dash(MARKER_EDGE, length - (open ? 0 : MARKER_EDGE)));
  }
}

/**
 * A flyer LINE mark's air segment, CSS px: how far up the screen the bar is lifted above the ground, the bar's width,
 * the spacing of the points sampled along it and the most pieces it is sampled in (4096 px at that spacing, wider than
 * a 4K screen), and the widths of the ground shadow and of the end posts.
 */
export const AIR_SEGMENT = { lift: 16, w: 3, step: 8, maxSteps: 512, shadowW: 2, postW: 1.5 } as const;

/**
 * A flyer LINE mark's air segment on screen: the parts of its ground path on screen, each an open polyline (the
 * shadow), the same parts AIR_SEGMENT.lift px up the screen (the bar), and the ground point of each end whose post
 * shows, from there up to the bar; null for an end that does not project or is off screen.
 */
export interface AirSegment {
  ground: [number, number][][];
  air: [number, number][][];
  start: [number, number] | null;
  end: [number, number] | null;
}

/** A flyer LINE mark's second endpoint: a LINE mark of the flyer caste with both ends; null for every other mark. */
export function airLineEnd(m: Pick<StreamMark, "verb" | "caste" | "toTileX" | "toTileY">): { tileX: number; tileY: number } | null {
  return m.caste === "flyer" ? lineEnd(m) : null;
}

/**
 * A flyer LINE mark's air segment from its marker at screen (x, y) to its far end, on screen: its ground path between
 * the two tile centres, sampled in tile space (screen-path.ts projectedPath, about AIR_SEGMENT.step px
 * apart and in at most AIR_SEGMENT.maxSteps pieces) through toScreen, which gives no screen point for ground at or
 * behind the 3D camera's near plane (on the 3D board the path follows the ground's relief), from the marker's point
 * to the far end's; then kept only where it is on screen, with room for the bar lifted above it. So a camera close to
 * the ground costs no more than one that shows the whole segment. Null when nothing of it shows.
 */
export function airSegment(m: Pick<StreamMark, "tileX" | "tileY">, end: { tileX: number; tileY: number }, x: number, y: number, toScreen: Project, screen: ScreenRect): AirSegment | null {
  const path = projectedPath([m.tileX + 0.5, m.tileY + 0.5], [end.tileX + 0.5, end.tileY + 0.5], toScreen, AIR_SEGMENT.step, AIR_SEGMENT.maxSteps);
  if (path === null) return null;
  // The bar leaves the marker's centre, where the marker is drawn.
  const points = path.points;
  if (path.start !== null) points[0] = [x, y];
  const pad = (AIR_SEGMENT.w + 2.5) / 2 + 1;
  const r = { x0: screen.x0 - pad, y0: screen.y0 - pad, x1: screen.x1 + pad, y1: screen.y1 + AIR_SEGMENT.lift + pad };
  const inside = (p: [number, number] | null) => p !== null && p[0] >= r.x0 && p[0] <= r.x1 && p[1] >= r.y0 && p[1] <= r.y1 ? p : null;
  // Each piece's part on screen; a point that does not project, or a piece that leaves the screen, ends a part.
  const ground: [number, number][][] = [];
  let part: [number, number][] | null = null;
  for (let k = 1; k < points.length; k++) {
    const a = points[k - 1], b = points[k];
    const cut = a && b ? clipToRect(a, b, r) : null;
    if (!a || !b || cut === null) { part = null; continue; }
    const at = (t: number): [number, number] => (t === 0 ? a : t === 1 ? b : [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    if (part === null || cut[0] > 0) ground.push(part = [at(cut[0])]);
    part.push(at(cut[1]));
    if (cut[1] < 1) part = null;
  }
  const start = path.start === null ? null : inside(points[0]!), far = inside(path.end);
  if (ground.length === 0 && start === null && far === null) return null;
  return { ground, air: ground.map((g) => g.map(([gx, gy]) => [gx, gy - AIR_SEGMENT.lift])), start, end: far };
}

/** Where a label's count starts after its padding: past the caste icon (px square) and a gap, or at once with no icon. */
function figureOffset(px: number, icon: boolean): number {
  return icon ? px + 4 : 1;
}

/**
 * Plex Mono's advance is 0.6 em, so a label's box, icon, count and backing, is known without measuring the text
 * (which needs a DOM): the count's advance, after the caste icon when there is one.
 */
export function labelSize(figure: string, px: number, icon: boolean): { w: number; h: number } {
  return { w: figureOffset(px, icon) + Math.ceil(figure.length * px * 0.6) + 2 + 2 * LABEL_PAD.x, h: Math.ceil(px * 1.25) + 2 * LABEL_PAD.y };
}

export class Words {
  /** The markers: one Graphics, redrawn every frame on the layout's points, so the layer draws in one batch; then the labels beside them. */
  readonly layer = new Container();
  private readonly dotG = new Graphics();
  private readonly icons = new IconSprites();
  /** The labels' backings, caste icons and leaders, one Graphics under the label texts. */
  private readonly plateG = new Graphics();
  private readonly labelLayer = new Container();
  /** Each live mark's label, by mark id, kept while the mark is live. */
  private labels = new Map<number, Label>();
  private labelPx = 0;
  private screen: { w: number; h: number };
  private key: unknown[] = [];
  private projectionKey: unknown[] = [];
  private cueRects: readonly Rect[] = [];
  private showLabels = true;

  get labelsVisible(): boolean {
    return this.showLabels;
  }

  /** Invalidate placement and drop label hit targets immediately, even while playback is paused. */
  setLabelsVisible(on: boolean): void {
    if (on === this.showLabels) return;
    this.showLabels = on;
    this.key = [];
    if (!on) {
      this.plateG.clear();
      for (const label of this.labels.values()) {
        label.text.visible = false;
        label.rect = null;
      }
      this.stats.labels = 0;
    }
  }
  /** Each live mark and its marker's screen point, at the last layout; and by mark id, for the paint. */
  private points: { mark: StreamMark; x: number; y: number }[] = [];
  private pointById = new Map<number, { mark: StreamMark; x: number; y: number }>();
  /** Each live LINE mark's dotted line at the last layout, by mark id (lineDots). */
  private lines = new Map<number, GroundLine>();
  /** Each air route at the last layout: its oldest mark, whose owner shades it; its drawn marks in chain order; its dashes (airRouteDashes). */
  private routes: { owner: StreamMark; marks: StreamMark[]; dashes: [number, number, number, number][] }[] = [];
  /** Marker footprints for damage chips, including the outer stroke on linked flyer patrol marks. */
  chipObstacles: readonly Rect[] = [];
  /** The patrol link range of the last layout's board (patrolRangeTiles), kept while its setup and queens are the same. */
  private range: { setup: unknown; queens: unknown; tiles: number | null } = { setup: null, queens: null, tiles: null };
  /** Each live flyer LINE mark's air segment at the last layout, by mark id (airSegment). */
  private airLines = new Map<number, AirSegment>();
  /**
   * Each squad's badge offset from its anchor ant at the last layout, by agent: the placement choice, which the
   * badge keeps as it follows its ant every frame; and the badge radius.
   */
  private badgeOffsets = new Map<number, readonly [number, number]>();
  private badgeR = 0;
  /** The markers' and LINE ends' rects, and the HTML overlays, at the last layout: what a badge or label moved off another keeps clear of. */
  private dots: Rect[] = [];
  private blocked: readonly Rect[] = [];
  /** The mark whose tooltip shows because the pointer is on its marker, it was tapped, or its log line was chosen; or null. */
  focus: number | null = null;
  /**
   * The mark whose log line was chosen, or null. It stays focused while the
   * pointer moves over the board: hovering another marker shows that one instead, and
   * moving off it returns to this one, until a click or tap on the board, Escape or a
   * press on another control clears it.
   */
  chosen: number | null = null;
  /** The playback tick and ticks per second of the last update, for the tooltip's ages. */
  private now = 0;
  private tps = 10;
  /** The board's agents at the last update, for each mark's agent hue (agentShade). */
  private agents: readonly Pick<StreamAgent, "colony">[] = [];
  /** The placer of the last layout. */
  placer: Placer;
  stats: MarkStats = { marks: 0, markers: 0, labels: 0, topMark: null, topAnswered: 0, badgesOnDots: 0 };
  /** Each squad's badge spot at the last layout, by agent: placed after the markers, clear of them. */
  badges = new Map<number, Rect>();

  constructor(screen: { w: number; h: number }) {
    this.screen = screen;
    this.setSizes(screen.w);
    this.placer = new Placer(screen.w, screen.h);
    this.layer.addChild(this.dotG, this.plateG, this.labelLayer, this.icons.layer);
  }

  private setSizes(screenW: number): void {
    this.labelPx = markLabelPx(screenW);
  }

  /** The screen changed size (resize or rotation): the labels are rebuilt at sizes for the new screen. */
  resize(screen: { w: number; h: number }): void {
    this.projectionKey = [];
    this.screen = { w: screen.w, h: screen.h };
    this.setSizes(screen.w);
    for (const l of this.labels.values()) l.text.destroy();
    this.labels.clear();
    this.placer = new Placer(screen.w, screen.h);
    this.key = [];
  }

  /** Each label drawn now: its mark, the count it draws and its box, for checks of what is on screen. */
  drawnLabels(): { id: number; text: string; rect: Rect }[] {
    return [...this.labels].flatMap(([id, l]) => (l.text.visible && l.rect !== null ? [{ id, text: l.text.text, rect: l.rect }] : []));
  }

  /** The label for mark `id`, drawing `figure` after `caste`'s icon: made once per live mark, re-texted as its claims change. */
  private label(id: number, figure: string, caste: LabelCaste | null): Label {
    let l = this.labels.get(id);
    if (!l) {
      const text = new BitmapText({ text: figure, style: { fontFamily: GLOSS_FONT, fontSize: this.labelPx } });
      this.labelLayer.addChild(text);
      l = { text, caste, w: 0, h: 0, rect: null };
      this.labels.set(id, l);
    } else if (l.text.text !== figure) l.text.text = figure;
    l.caste = caste;
    const size = labelSize(figure, this.labelPx, caste !== null);
    l.w = size.w;
    l.h = size.h;
    return l;
  }

  /** The live mark whose marker lies within FOCUS_PX of a screen point (the nearest), or null. */
  markAt(x: number, y: number): number | null {
    let best: number | null = null;
    let bestD = FOCUS_PX;
    for (const p of this.points) {
      const d = Math.hypot(p.x - x, p.y - y);
      if (d <= bestD) {
        bestD = d;
        best = p.mark.id;
      }
    }
    return best;
  }

  /**
   * The mark whose label's plate lies under a screen point (the label is its own
   * target), or null. On touch a plate's box is widened to at least TOUCH_TARGET_PX each way;
   * where widened boxes overlap, the plate whose centre is nearest wins.
   */
  labelAt(x: number, y: number, touch = false): number | null {
    let best: number | null = null;
    let bestD = Infinity;
    for (const [id, l] of this.labels) {
      const r = l.rect;
      if (!l.text.visible || r === null) continue;
      const px = touch ? Math.max(0, (TOUCH_TARGET_PX - (r.x1 - r.x0)) / 2) : 0;
      const py = touch ? Math.max(0, (TOUCH_TARGET_PX - (r.y1 - r.y0)) / 2) : 0;
      if (x < r.x0 - px || x > r.x1 + px || y < r.y0 - py || y > r.y1 + py) continue;
      const d = Math.hypot((r.x0 + r.x1) / 2 - x, (r.y0 + r.y1) / 2 - y);
      if (d < bestD) {
        bestD = d;
        best = id;
      }
    }
    return best;
  }

  /** A mark's log line was chosen: focus it and keep it focused through pointer moves. */
  choose(id: number): void {
    this.chosen = this.focus = id;
  }

  /** The pointer moved over the board (or left it, with no point): the marker or label under it, else the chosen mark. */
  hoverAt(x?: number, y?: number): void {
    this.focus = (x === undefined || y === undefined ? null : (this.markAt(x, y) ?? this.labelAt(x, y))) ?? this.chosen;
  }

  /** No mark focused or chosen. */
  clearFocus(): void {
    this.chosen = this.focus = null;
  }

  /**
   * A click or tap on the board, with whether an ant lies under it: a mark's label under it always opens that mark
   * (the label is its own reliable target, never shadowed by
   * ants) and the tap is the label's, which is returned; else the marker under it shows its tooltip, except on
   * touch with an ant under the same tap, where the ant wins and no mark tooltip shows;
   * a mouse click keeps the mark. A chosen log line is let go either way.
   */
  tapAt(x: number, y: number, onAnt: boolean, touch: boolean): boolean {
    this.chosen = null;
    const label = this.labelAt(x, y, touch);
    this.focus = label ?? (touch && onAnt ? null : this.markAt(x, y));
    return label !== null;
  }

  /**
   * The stills' squad tap: of an agent's ants
, the screen
   * points of those standing on the tile of a live mark of its own or a tile adjacent to it, the nearest to its
   * marker first, so the stills can take the first of them on the uncovered board; empty when none stands on its
   * own mark now.
   */
  antsOnOwnMark(frame: Frame, agent: number, toScreen: (tx: number, ty: number) => [number, number]): [number, number][] {
    const found: { s: [number, number]; d: number }[] = [];
    for (let i = 0; i < frame.count; i++) {
      if (frame.agent[i] !== agent) continue;
      const tx = Math.floor(frame.x[i]!);
      const ty = Math.floor(frame.y[i]!);
      const s = toScreen(frame.x[i]!, frame.y[i]!);
      let d = Infinity;
      for (const p of this.points) {
        if (p.mark.agent === agent && Math.abs(p.mark.tileX - tx) <= 1 && Math.abs(p.mark.tileY - ty) <= 1) d = Math.min(d, Math.hypot(s[0] - p.x, s[1] - p.y));
      }
      if (d < Infinity) found.push({ s, d });
    }
    return found.sort((a, b) => a.d - b.d).map((f) => f.s);
  }

  /** Each marker drawn now: its mark, screen point and steering count, for the stills driver. */
  markers(): { id: number; x: number; y: number; answered: number }[] {
    return this.points.map((p) => ({ id: p.mark.id, x: p.x, y: p.y, answered: p.mark.answered }));
  }

  /** Each LINE mark's dotted line drawn now: its mark, dots and far end on screen, for checks of what is on screen. */
  drawnLines(): (GroundLine & { id: number })[] {
    return [...this.lines].map(([id, l]) => ({ id, dots: l.dots, end: l.end }));
  }

  /** Each air route drawn now: its marks' ids in chain order and its dashes on screen, for checks of what is on screen. */
  drawnRoutes(): { ids: number[]; dashes: [number, number, number, number][] }[] {
    return this.routes.map((r) => ({ ids: r.marks.map((m) => m.id), dashes: r.dashes }));
  }

  /** Each flyer LINE mark's air segment drawn now: its mark, and its ground and lifted parts and posts on screen. */
  drawnAirSegments(): ({ id: number } & AirSegment)[] {
    return [...this.airLines].map(([id, s]) => ({ id, ...s }));
  }

  /**
   * Lay out and fade this frame's markers. blocked: screen areas covered by the
   * HTML overlays. viewKey changes whenever the camera moves. badgeAnchors: each
   * squad's badge anchor ant on screen [agent, x, y], in rank order, and badgeR
   * the badge radius: the badges are placed after the markers. inFront: the board's ground projection with no screen
   * point (NaN) for ground at or behind the 3D camera's near plane, through which the flyer LINE marks' air segments
   * are sampled and the air routes' legs end at that plane; the 2D board's toScreen already is one. span: the 3D board's
   * bound on its ground's screen points (groundSpan), which keeps a LINE mark's dots to the screen (lineDots).
   */
  update(frame: Frame, toScreen: (tx: number, ty: number) => [number, number], blocked: readonly Rect[], viewKey: unknown, badgeAnchors: readonly (readonly [number, number, number])[] = [], badgeR = 0, inFront: Project = toScreen, cues: readonly Rect[] = [], span?: GroundSpan): Placer {
    const visible = frame.marks;
    this.now = frame.tick;
    this.agents = frame.board?.agents ?? [];
    this.tps = frame.board?.setup?.ticksPerSecond || 10;
    // Placement is chosen again when the marks, the view or the squads change, and otherwise at most once a
    // playback second; the alphas and the badges' positions are painted every frame (only
    // placement choices are cached; transforms and opacity are computed every frame).
    const dots = this.projectMarkers(frame, toScreen, viewKey, inFront, span);
    const key = [dots, blocked.length, badgeAnchors.length, cues.map(r => `${r.x0},${r.y0},${r.x1},${r.y1}`).join(";")];
    if (key.some((v, i) => v !== this.key[i])) {
      this.key = key;
      this.cueRects = cues;
      this.layout(frame, cues.length ? [...blocked, ...cues] : blocked, badgeAnchors, badgeR, inFront);
    }
    this.paint(frame, badgeAnchors);
    const top = visible.reduce<StreamMark | null>((best, v) => (best === null || v.mark.answered > best.answered || (v.mark.answered === best.answered && v.mark.id > best.id) ? v.mark : best), null);
    this.stats = { marks: visible.length, markers: this.points.length, labels: this.stats.labels, topMark: top?.id ?? null, topAnswered: top?.answered ?? 0, badgesOnDots: this.stats.badgesOnDots };
    return this.placer;
  }

  /** Project the fixed markers once, before cues or movable labels choose their spots. The paint uses these same points. */
  projectMarkers(frame: Frame, toScreen: (tx: number, ty: number) => [number, number], viewKey: unknown, inFront: Project = toScreen, span?: GroundSpan): readonly Rect[] {
    const key = [frame.board?.marks, viewKey, frame.marks.length, Math.floor(frame.tick / 10)];
    if (key.every((v, i) => v === this.projectionKey[i])) return this.dots;
    this.projectionKey = key;
    const dots: Rect[] = [];
    this.points = [];
    this.pointById = new Map();
    for (const { mark: m } of frame.marks) {
      const [sx, sy] = toScreen(m.tileX + 0.5, m.tileY + 0.5);
      const x = Math.round(sx);
      const y = Math.round(sy);
      const r = markerRect(x, y);
      dots.push(r);
      const p = { mark: m, x, y };
      this.points.push(p);
      this.pointById.set(m.id, p);
    }
    // A LINE mark's far end is kept clear like a marker, so labels and badges do not sit on it; its dots are not reserved.
    // A flyer LINE mark's far end keeps its post clear, from the ground up to the lifted bar, where the post shows; the
    // bar is not reserved.
    this.lines = new Map();
    this.airLines = new Map();
    const screen = { x0: 0, y0: 0, x1: this.screen.w, y1: this.screen.h };
    for (const { mark: m } of frame.marks) {
      const p = this.pointById.get(m.id)!;
      const airEnd = airLineEnd(m);
      if (airEnd !== null) {
        const segment = airSegment(m, airEnd, p.x, p.y, inFront, screen);
        if (segment === null) continue;
        this.airLines.set(m.id, segment);
        if (segment.end === null) continue;
        const [gx, gy] = segment.end;
        const h = AIR_SEGMENT.w + 3;
        const r = { x0: gx - h, y0: gy - AIR_SEGMENT.lift - h, x1: gx + h, y1: gy + h };
        dots.push(r);
        continue;
      }
      const end = lineEnd(m);
      const line = end === null ? null : lineDots(m, end, p.x, p.y, toScreen, screen, span);
      if (line === null) continue;
      this.lines.set(m.id, line);
      const [ex, ey] = line.layoutEnd, h = LINE_DOTS.endR + 3;
      const r = { x0: ex - h, y0: ey - h, x1: ex + h, y1: ey + h };
      dots.push(r);
    }
    this.dots = dots;
    return dots;
  }

  /** With fixed markers and bite cues reserved, place each mark label and badge. */
  private layout(frame: Frame, blocked: readonly Rect[], badgeAnchors: readonly (readonly [number, number, number])[], badgeR: number, inFront: Project): void {
    const dots = this.dots;
    const placer = new Placer(this.screen.w, this.screen.h, blocked);
    for (const r of dots) placer.occupy(r);
    const labelled = new Set<number>();
    const screen = { x0: 0, y0: 0, x1: this.screen.w, y1: this.screen.h };
    // Each air route, linked from the sampled message's whole board as the simulation links them (in a colony's view
    // too, chainMarks), through its drawn markers, its legs only between waypoints drawn; cut only on screen and in front
    // of the 3D camera's near plane (inFront); like a LINE mark's dots, its dashes are not reserved.
    const board = frame.board ?? undefined;
    if (this.range.setup !== board?.setup || this.range.queens !== board?.queens) {
      this.range = { setup: board?.setup, queens: board?.queens, tiles: patrolRangeTiles(board) };
    }
    this.routes = [];
    for (const chain of airRoutes(frame.chainMarks ?? frame.board?.marks ?? frame.marks.map((v) => v.mark), this.range.tiles)) {
      const drawn = chain.map((m) => this.pointById.get(m.id) ?? null);
      const marks = drawn.flatMap((p) => (p === null ? [] : [p.mark]));
      if (marks.length === 0) continue;
      const tiles = chain.map((m) => [m.tileX + 0.5, m.tileY + 0.5] as const);
      const dashes = airRouteDashes(drawn.map((p) => (p === null ? null : [p.x, p.y] as const)), screen, { tiles, inFront });
      this.routes.push({ owner: chain[0]!, marks, dashes });
    }
    this.chipObstacles = this.routes.length === 0 ? dots : dots.concat(this.routes.flatMap(route => route.marks.map(m => {
      const p = this.pointById.get(m.id)!;
      return markerRect(p.x, p.y, AIR_ROUTE.ringR + AIR_ROUTE.ringW / 2);
    })));
    // Then each count mark's label beside its marker, in the owner's shade, where the layout has room (every
    // marker, panel and nest is already reserved); a crowded mark keeps its reading for the tooltip.
    for (const { mark: m } of frame.marks) {
      const p = this.pointById.get(m.id)!;
      const board = this.showLabels ? boardLabel(m) : null;
      if (board === null) continue;
      const label = this.label(m.id, board.figure, board.caste);
      const spot = labelSpots(p.x, p.y, label.w, label.h).find((s) => placer.free(s));
      if (spot === undefined) continue;
      placer.occupy(spot);
      this.placeLabel(label, spot);
      label.text.tint = agentShade(m.colony, m.agent, this.agents);
      label.text.visible = true;
      labelled.add(m.id);
    }
    const live = new Set(frame.marks.map((v) => v.mark.id));
    for (const [id, l] of this.labels) {
      if (labelled.has(id)) continue;
      if (live.has(id)) {
        l.text.visible = false;
        l.rect = null;
      } else {
        l.text.destroy();
        this.labels.delete(id);
      }
    }
    this.stats.labels = labelled.size;
    this.badges = placeBadges(placer, badgeAnchors, badgeR, dots, [...this.labels.values()].flatMap((l) => (l.rect === null ? [] : [l.rect])), this.cueRects);
    this.badgeR = badgeR;
    this.blocked = blocked;
    this.badgeOffsets = new Map();
    for (const [agent, sx, sy] of badgeAnchors) {
      const b = this.badges.get(agent);
      if (b) this.badgeOffsets.set(agent, [(b.x0 + b.x1) / 2 - sx, (b.y0 + b.y1) / 2 - sy]);
    }
    this.stats.badgesOnDots = [...this.badges.values()].filter((b) => dots.some((d) => overlaps(b, d))).length;
    this.placer = placer;
  }

  /**
   * Every frame, on the layout's choices: each marker's ring and glyph at its age's alpha, each placed label's
   * backing, caste icon and leader, and each badge's spot at its offset from its anchor ant now, so badges move with their
   * ants and fades run smoothly. In a mark's last MARK_EXIT_MS its ring, backing, icon, leader and count fade out
   * together, in place, instead of vanishing.
   */
  private paint(frame: Frame, badgeAnchors: readonly (readonly [number, number, number])[]): void {
    this.dotG.clear();
    this.plateG.clear();
    this.icons.reset();
    // The badges, at their layout offsets from their anchor ants now: a fresh map, so the squads redraw them. The
    // badges draw above the markers and labels and take taps first, so neither is left under one: a
    // badge that lands on a marker or a label (its ant moving since the layout) moves to its first spot beside the ant
    // clear of the markers, and of the labels where it can, and keeps that spot; a label a badge still covers moves to
    // its first spot beside its marker clear of the badges, the markers and the other labels. Labels stay shown.
    const badges = this.paintBadges(badgeAnchors);
    this.badges = badges;
    this.moveLabelsOffBadges([...badges.values()]);
    // Each air route under the markers, in its oldest mark's owner's shade on a light halo, at its faintest mark's alpha,
    // and a light ring round each of its markers.
    if (this.routes.length > 0) {
      const alpha = new Map(frame.marks.map((v) => [v.mark.id, fadeAlpha(v.ageMs) * exitAlpha(v.ageMs)]));
      for (const { owner, marks, dashes } of this.routes) {
        const a = Math.min(...marks.map((m) => alpha.get(m.id) ?? 0));
        if (!(a > 0)) continue;
        for (const m of marks) {
          const p = this.pointById.get(m.id)!;
          this.dotG.circle(p.x, p.y, AIR_ROUTE.ringR);
        }
        this.dotG.stroke({ width: AIR_ROUTE.ringW, color: 0xffffff, alpha: 0.55 * a });
        if (dashes.length === 0) continue;
        const trace = () => {
          for (const [x0, y0, x1, y1] of dashes) this.dotG.moveTo(x0, y0).lineTo(x1, y1);
        };
        trace();
        this.dotG.stroke({ width: AIR_ROUTE.halo, color: 0xffffff, alpha: 0.55 * a, cap: "round" });
        trace();
        this.dotG.stroke({ width: AIR_ROUTE.width, color: agentShade(owner.colony, owner.agent, this.agents), alpha: a, cap: "round" });
      }
    }
    const dot = MARK_DOT;
    for (const { mark: m, ageMs } of frame.marks) {
      const p = this.pointById.get(m.id);
      if (!p) continue;
      const exit = exitAlpha(ageMs);
      const a = fadeAlpha(ageMs) * exit;
      const shade = agentShade(m.colony, m.agent, this.agents);
      // A LINE mark's dotted line runs under its marker to the larger far-end dot, in the owner's shade at the marker's alpha.
      const line = this.lines.get(m.id);
      if (line) {
        for (const [x, y] of line.dots) this.dotG.circle(x, y, LINE_DOTS.r).fill({ color: shade, alpha: a }).stroke({ width: 1.5, color: 0x000000, alpha: 0.7 * a });
        if (line.end) this.dotG.circle(line.end[0], line.end[1], LINE_DOTS.endR).fill({ color: shade, alpha: a }).stroke({ width: 1.5, color: 0x000000, alpha: 0.8 * a });
      }
      // A flyer LINE mark's air segment, under its marker: the faint shadow on the ground, a post at each end up to the
      // bar, and the solid bar lifted above the ground, in the owner's shade on a dark casing at the marker's alpha.
      const air = this.airLines.get(m.id);
      if (air) {
        const round = { cap: "round", join: "round" } as const;
        if (air.ground.length > 0) this.polylines(air.ground).stroke({ ...round, width: AIR_SEGMENT.shadowW, color: 0x000000, alpha: 0.35 * a });
        for (const g of [air.start, air.end]) {
          if (g === null) continue;
          const post = [[g, [g[0], g[1] - AIR_SEGMENT.lift] as const]];
          this.polylines(post).stroke({ ...round, width: AIR_SEGMENT.postW + 2, color: 0x000000, alpha: 0.6 * a });
          this.polylines(post).stroke({ ...round, width: AIR_SEGMENT.postW, color: shade, alpha: a });
        }
        if (air.air.length > 0) {
          this.polylines(air.air).stroke({ ...round, width: AIR_SEGMENT.w + 2.5, color: 0x000000, alpha: 0.6 * a });
          this.polylines(air.air).stroke({ ...round, width: AIR_SEGMENT.w, color: shade, alpha: a });
        }
      }
      // The owner's hue remains on the ring; a known command replaces the owner glyph inside it.
      this.dotG.circle(p.x, p.y, dot.ring).stroke({ width: dot.ringW + 2.5, color: 0x000000, alpha: 0.6 * a });
      this.dotG.circle(p.x, p.y, dot.ring).stroke({ width: dot.ringW, color: shade, alpha: a });
      const symbol = markSymbol(m.verb);
      const pts = symbol === null ? glyphPolygon(m.agent, dot.glyph) : markSymbolPolygon(symbol, dot.glyph);
      if (!this.icons.draw(symbol === null ? glyphIconKey(m.agent) : `mark-${symbol}`, p.x - dot.glyph, p.y - dot.glyph, 2 * dot.glyph, 2 * dot.glyph, shade, a, 1.5)) this.dotG.poly(pts.map((v, i) => v + (i % 2 === 0 ? p.x : p.y))).fill({ color: shade, alpha: a }).stroke({ width: 1.5, color: 0x000000, alpha: 0.8 * a });
      const l = this.labels.get(m.id);
      if (!l || l.rect === null || !l.text.visible) continue;
      const spot = l.rect;
      // On a translucent dark backing, constant as the mark fades (the ring carries the age), with a short
      // leader from the ring to the backing.
      this.plateG.roundRect(spot.x0, spot.y0, spot.x1 - spot.x0, spot.y1 - spot.y0, 3).fill({ color: 0x0b0907, alpha: LABEL_PLATE_ALPHA * exit });
      // The caste's own line icon (CASTE_ICON_PATH, as the HUD draws it) in a px square before the count: a dark
      // outline under the owner's shade, so it reads on light and dark ground. No kind symbol: the marker shows it.
      if (l.caste !== null) this.casteIcon(l.caste, spot.x0 + LABEL_PAD.x, (spot.y0 + spot.y1) / 2 - this.labelPx / 2, shade, exit);
      const [lx0, ly0, lx1, ly1] = leaderLine(p.x, p.y, spot);
      this.plateG.moveTo(lx0, ly0).lineTo(lx1, ly1).stroke({ width: 1.5, color: shade, alpha: 0.9 * exit });
      l.text.alpha = exit;
    }
  }

  /** Open paths, each through its points, on the markers' Graphics, ready for one stroke (a stroke consumes them). */
  private polylines(paths: readonly (readonly (readonly [number, number])[])[]): Graphics {
    for (const points of paths) {
      this.dotG.moveTo(points[0]![0], points[0]![1]);
      for (let i = 1; i < points.length; i++) this.dotG.lineTo(points[i]![0], points[i]![1]);
    }
    return this.dotG;
  }

  /** A label's box at spot, its count after the caste icon's room. */
  private placeLabel(l: Label, spot: Rect): void {
    l.text.position.set(spot.x0 + LABEL_PAD.x + figureOffset(this.labelPx, l.caste !== null), spot.y0 + LABEL_PAD.y);
    l.rect = spot;
  }

  /** Each badge at its offset from its anchor ant now; one on a marker or a label moves to a spot beside the ant clear of the markers (and of the labels where it can), and keeps it. */
  private paintBadges(badgeAnchors: readonly (readonly [number, number, number])[]): Map<number, Rect> {
    const labels = [...this.labels.values()].flatMap((l) => (l.rect === null || !l.text.visible ? [] : [l.rect]));
    const badges = new Map<number, Rect>();
    const r = this.badgeR;
    for (const [agent, sx, sy] of badgeAnchors) {
      const off = this.badgeOffsets.get(agent);
      if (!off) continue;
      const cx = sx + off[0];
      const cy = sy + off[1];
      let b: Rect = { x0: cx - r, y0: cy - r, x1: cx + r, y1: cy + r };
      if (!clearOf(b, labels) || !clearOf(b, this.dots) || !clearOfCues(b, this.cueRects)) {
        // Never over a marker while a spot clear of the markers exists, so a tap on a marker reaches its mark (taps go
        // to badges first); among those (its BADGE_SPOTS, then its further spots, nearest first, on screen and off the
        // overlays), one clear of the labels too, else the badge stays (or takes the first) and the label it covers
        // moves (moveLabelsOffBadges).
        const others = [...badges.values()];
        const screen = [this.screen.w, this.screen.h] as const;
        const spots = [...badgeSpots(sx, sy, r), ...nearSpots(sx, sy, r)].filter((s) => onScreen(s, screen) && clearOf(s, this.dots) && clearOf(s, this.blocked) && clearOfCues(s, this.cueRects));
        const spot = spots.find((s) => clearOf(s, labels) && clearOf(s, others)) ?? spots.find((s) => clearOf(s, labels)) ?? (clearOf(b, this.dots) && clearOfCues(b, this.cueRects) ? undefined : spots[0]);
        if (spot !== undefined) {
          b = spot;
          this.badgeOffsets.set(agent, [(spot.x0 + spot.x1) / 2 - sx, (spot.y0 + spot.y1) / 2 - sy]);
        }
      }
      badges.set(agent, b);
    }
    return badges;
  }

  /** Each shown label a badge still covers, moved to its first spot beside its marker clear of the badges, the markers and the other labels. */
  private moveLabelsOffBadges(badges: readonly Rect[]): void {
    for (const [id, l] of this.labels) {
      const rect = l.rect;
      if (rect === null || !l.text.visible || clearOf(rect, badges)) continue;
      const p = this.pointById.get(id);
      if (!p) continue;
      const others = [...this.labels].flatMap(([o, ol]) => (o === id || ol.rect === null || !ol.text.visible ? [] : [ol.rect]));
      const onScreen = (s: Rect) => s.x0 >= 0 && s.y0 >= 0 && s.x1 <= this.screen.w && s.y1 <= this.screen.h;
      const spot = labelSpots(p.x, p.y, l.w, l.h).find((s) => onScreen(s) && clearOf(s, badges) && clearOf(s, this.dots) && clearOf(s, this.blocked) && clearOf(s, others));
      if (spot !== undefined) this.placeLabel(l, spot);
    }
  }

  /** A caste's icon in a labelPx square at (x, y): its 24-unit path scaled, stroked dark then in the shade. */
  private casteIcon(caste: LabelCaste, x: number, y: number, shade: number, alpha: number): void {
    if (this.icons.draw(caste, x, y, this.labelPx, this.labelPx, shade, alpha, ICON_OUTLINE_PX)) return;
    const k = this.labelPx / 24;
    const style = { cap: "round", join: "round" } as const;
    this.plateG.save().setTransform(k, 0, 0, k, x, y);
    this.plateG.path(CASTE_PATHS[caste]).stroke({ ...style, width: ICON_STROKE + (2 * ICON_OUTLINE_PX) / k, color: 0x000000, alpha: 0.8 * alpha });
    this.plateG.path(CASTE_PATHS[caste]).stroke({ ...style, width: ICON_STROKE, color: shade, alpha });
    this.plateG.restore();
  }

  /**
   * The marks the tooltip shows: every live mark on the focused marker's tile, the newest first.
   * Marks may share a tile (src/sim/agents.ts layMark), and each one's words and gloss must be
   * readable, so the tooltip lists them all, one block per mark.
   */
  tipMarks(): StreamMark[] {
    const p = this.focus === null ? undefined : this.points.find((q) => q.mark.id === this.focus);
    if (!p) return [];
    return this.points
      .filter((q) => q.mark.tileX === p.mark.tileX && q.mark.tileY === p.mark.tileY)
      .map((q) => q.mark)
      .sort((a, b) => b.id - a.id);
  }

  /**
   * The focused marker's tooltip (drawn by web/src/tip.ts in the page's own type above
   * every panel): beside the marker, in the newest mark's owner's shade, one block per
   * mark on its tile (tipMarks): the reading (markReading), then who laid it and how long ago, current to the
   * playback second (markByline); a wordless mark whose details the recording lacks reads wordlessMarkTip's
   * line with "Command details unavailable in this recording" under it (only then, never
   * for a mark with its details). Null while no mark is focused.
   */
  tipContent(): TipContent | null {
    const marks = this.tipMarks();
    const p = this.points.find((q) => q.mark.id === this.focus);
    if (!p || marks.length === 0) return null;
    const first = marks[0]!;
    return {
      target: markerRect(p.x, p.y),
      colour: agentShade(first.colony, first.agent, this.agents),
      rows: marks.map((m) => {
        const reading = markReading(m);
        if (reading === "") return { head: wordlessMarkTip(m), body: OPEN_COPY.noDetails, meta: "" };
        return { head: reading, body: "", meta: markByline(m, this.now, this.tps) };
      }),
    };
  }
}

function fadeAlpha(ageMs: number): number {
  return Math.min(1, ageMs / FADE_IN_MS) * (0.45 + 0.55 * (1 - ageMs / MARK_LIFE_MS));
}

/** A mark's last moments: its marker and label fade out together over this long before playback drops it. */
export const MARK_EXIT_MS = 800;

/** 1 through a mark's life, falling to 0 over its last MARK_EXIT_MS. */
export function exitAlpha(ageMs: number): number {
  return Math.min(1, Math.max(0, (MARK_LIFE_MS - ageMs) / MARK_EXIT_MS));
}
