/**
 * What a queen's landmark and a bite look like, whoever draws them: a ground bite's spark, her emblem at each frame
 * (its collapse, bar, flash and damage chip), how long a new timeline entry's place stays marked, and the
 * colour-blindness matrices the capture tools check the colony colours with.
 */
import type { StreamQueen } from "../../src/live/format.ts";
import { HIT_FLASH_MS, QUEEN_COLLAPSE_MS, queenLossAge, type Frame } from "./buffer.ts";
import { reducedMotion } from "./camera.ts";
import type { Rect } from "./words.ts";
import { boardQueenHp } from "./variant.ts";

/** A ground fight's contact spark: radius in CSS px, tint and alpha. */
export const GROUND_SPARK = { r: 1.5, tint: 0xc3ad78, alpha: 0.6 } as const;
export type Deficiency = "protanopia" | "deuteranopia" | "tritanopia";

/** Machado, Oliveira and Fernandes (2009) simulation matrices at severity 1.0. */
export const CVD_MATRICES: Record<Deficiency, readonly number[]> = {
  protanopia: [0.152286, 1.052583, -0.204868, 0.114503, 0.786281, 0.099216, -0.003882, -0.048116, 1.051998],
  deuteranopia: [0.367322, 0.860646, -0.227968, 0.280085, 0.672501, 0.047413, -0.01182, 0.04294, 0.968881],
  tritanopia: [1.255528, -0.076749, -0.178779, -0.078411, 0.930809, 0.147602, 0.004733, 0.691367, 0.3039],
};

/** A queen's emblem: a dark disc of radius r with a colony-colour ring, holding a crown; CSS px. */
export const QUEEN_EMBLEM = { r: 11, ringW: 2.5, crown: 7 } as const;
/** A crown centred on (0, 0) within radius r: a band with three points, as a flat polygon. */
export function crownPolygon(r: number): number[] {
  const w = r;
  const top = -r * 0.75;
  const dip = -r * 0.05;
  const base = r * 0.6;
  return [-w, base, -w, top, -w * 0.5, dip, 0, top - r * 0.15, w * 0.5, dip, w, top, w, base];
}

/** The bar under a queen's emblem: width and height in CSS px, and its gap below the disc. */
export const EMBLEM_BAR = { w: 28, h: 3, gap: 4 } as const;
/**
 * A queen's emblem at one frame: its scale and alpha through a
 * lost queen's collapse (QUEEN_COLLAPSE_MS, eased in) down to the landmark that stays of her (LOST_EMBLEM;
 * the fallen queen or nest stays visible instead of vanishing),
 * her zone's brackets and the bar under the emblem fading out through the collapse (zone, 1 to 0), the bar's
 * fill (her HP over the configured maximum, in her own colour; null, and no bar, on a recording without queen
 * HP: one design only, never the old overrun bar under the queens) and the hit flash (1 as
 * a bite lands, 0 after HIT_FLASH_MS). Under reduced motion
 * the collapse is a cut to the landmark; the board also leaves out the
 * flash's spreading ring, keeping the lit disc.
 */
export interface EmblemState {
  scale: number;
  alpha: number;
  /** The zone's brackets and the bar: 1 while she stands, fading to 0 through the collapse. */
  zone: number;
  /** The bar's fill, 0..1 (0 through her collapse); null on a recording without queen HP, which draws no bar. */
  bar: number | null;
  flash: number;
  /**
   * A bite whose message named its biters landed in the last HIT_FLASH_MS (QueenHit.pulse): her disc is held lit at
   * QUEEN_LIT, with no spreading ring and no white flash on her bar. False on recordings made before that record.
   */
  lit: boolean;
  /** The bar's chip: the share of her full HP she has lost since the last whole match second (QueenPulse.chip), 0..bar's room. */
  chip: number;
}

/** A queen's disc while bites on her land: mixed this far from the board's dark toward her colour, the level the old flash never fell below. */
export const QUEEN_LIT = 0.42;
/** Her bar's chip: her colour mixed this far toward white, the bar's own flash colour. */
export const QUEEN_CHIP = 0.6;

/** Visible face of a damage chip in screen CSS pixels, not the whole HP bar. */
export interface DamageChip extends Rect { colour: number }

export function damageChip(x: number, top: number, bar: number, lost: number, colour: number): DamageChip {
  const x0 = x + EMBLEM_BAR.w * (bar - 0.5);
  return { x0, x1: x0 + EMBLEM_BAR.w * lost, y0: top, y1: top + EMBLEM_BAR.h, colour: mixColour(colour, 0xffffff, QUEEN_CHIP) };
}

/** What stays of a lost queen's emblem once her collapse is over: dimmed and a little smaller, a landmark of where she was. */
export const LOST_EMBLEM = { alpha: 0.35, scale: 0.78 } as const;

export function emblemState(q: StreamQueen, frame: Pick<Frame, "board" | "targetMs" | "hits" | "lossShown"> & Partial<Pick<Frame, "queenPulse">>, reduced = reducedMotion()): EmblemState | null {
  const board = frame.board;
  if (!board) return null;
  const lossAge = queenLossAge(q, frame.targetMs, frame.lossShown.get(`${q.colony}:${q.id}`));
  const k = lossAge === null ? 0 : reduced ? 1 : Math.min(1, Math.max(0, lossAge) / QUEEN_COLLAPSE_MS);
  const hp = boardQueenHp(board);
  const bar = hp === undefined ? null : lossAge === null ? Math.min(1, (q.hp ?? 0) / hp.hp) : 0;
  let flash = 0, lit = false;
  for (const h of frame.hits) if (h.colony === q.colony && h.queenId === q.id) {
    if (h.pulse) lit = true;
    else flash = Math.max(flash, 1 - h.ageMs / HIT_FLASH_MS);
  }
  const lost = frame.queenPulse?.find((p) => p.colony === q.colony && p.queenId === q.id)?.chip ?? 0;
  const chip = hp === undefined || bar === null || lossAge !== null ? 0 : Math.max(0, Math.min(1 - bar, lost / hp.hp));
  return { scale: 1 - k * k * (1 - LOST_EMBLEM.scale), alpha: 1 - k * (1 - LOST_EMBLEM.alpha), zone: 1 - k, bar, flash, lit, chip };
}

/** A colour part way (t, 0..1) from a to b, by channel. */
export function mixColour(a: number, b: number, t: number): number {
  let out = 0;
  for (const shift of [16, 8, 0]) out |= Math.round(((a >> shift) & 255) * (1 - t) + ((b >> shift) & 255) * t) << shift;
  return out >>> 0;
}

/** How long a new timeline entry's place stays marked on the board. */
export const STORY_MARK_MS = 4000;
