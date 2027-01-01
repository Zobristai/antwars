/**
 * The 3D board's quality step-down.
 *
 * Frame time is measured as the median of a full window of WINDOW intervals between drawn
 * frames, read from the client's one clock (web/src/clock.ts: performance.now, which
 * Playwright steps during capture). Windows do not overlap, and the window is emptied on every
 * tier change, so each decision rests on a full window drawn at the current tier.
 *
 * - The line is 33.3 ms (30 fps); a median of PASS_MS (34.3 ms) or less passes, which absorbs
 *   the jitter of a phone capped at 30 fps.
 * - Hysteresis: a tier steps down only after STEP_WINDOWS consecutive full windows above
 *   PASS_MS, and never steps back up during the page view, so a board sitting at the line does
 *   not keep stepping.
 * - One full window above FAR_TOO_SLOW_MS (100 ms, 10 fps), or three consecutive intervals of at
 *   least two seconds before the window fills, goes straight to the last tier: with windows counted
 *   in frames, stepping there would leave a slideshow up for minutes (about 160 s at 385 ms a frame
 *   from tier 0). Isolated pauses keep the rules above.
 * - The last tier stays, however slow: it is the only board there is.
 * - On a screen with more than one device pixel per CSS pixel the board starts sharp, at up to SHARP_PIXELS device pixels
 *   per CSS pixel. Sharpness is held to a stricter line, SHARP_PASS_MS, and is the first thing given up, for the page
 *   view, before any tier: after STEP_WINDOWS windows above that line, or SHARP_STALLS intervals in a row above
 *   FAR_TOO_SLOW_MS, which a slow renderer would otherwise crawl through for a whole window.
 */

/** Three consecutive multi-second intervals: a single pause must not lower the quality. */
export const CATASTROPHIC_MS = 2000;
export const CATASTROPHIC_INTERVALS = 3;
export const WINDOW = 60;
export const PASS_MS = 34.3;
export const STEP_WINDOWS = 2;
export const FAR_TOO_SLOW_MS = 100;
/** The most device pixels drawn per CSS pixel: past two, the eye gains little and the cost keeps growing. */
export const SHARP_PIXELS = 2;
/** 50 fps, with the jitter of a 50 Hz screen. */
export const SHARP_PASS_MS = 21;
export const SHARP_STALLS = 10;

export interface Tier {
  /** MSAA samples (1 = off). */
  msaa: number;
  /** Shadow map size, and whether shadows are drawn at all. */
  shadowMap: number;
  shadows: boolean;
  bloom: boolean;
  /** Render resolution as a fraction of the page's internal resolution. */
  scale: number;
}

export const TIERS: readonly Tier[] = [
  { msaa: 4, shadowMap: 2048, shadows: true, bloom: true, scale: 1 },
  { msaa: 1, shadowMap: 1024, shadows: true, bloom: true, scale: 1 },
  { msaa: 1, shadowMap: 1024, shadows: false, bloom: false, scale: 0.75 },
  { msaa: 1, shadowMap: 1024, shadows: false, bloom: false, scale: 0.5 },
];

/** Phones (a coarse pointer, or a short side of 500 px or less) start one tier down. */
export function startTier(o: { coarsePointer: boolean; shortSide: number }): number {
  return o.coarsePointer || o.shortSide <= 500 ? 1 : 0;
}

export function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export type Decision = "hold" | "step";

export class QualityController {
  tier: number;
  /** Whether the board draws at the screen's own density, until that is given up. */
  sharp: boolean;
  /** The last decision median (full window or catastrophic streak), or null. */
  lastMedian: number | null = null;
  lastSampleCount = 0;
  private window: number[] = [];
  private slow = 0;
  private catastrophic = 0;
  private stalled = 0;
  private last: number | null = null;

  constructor(tier: number, sharp = false) {
    this.tier = Math.max(0, Math.min(TIERS.length - 1, tier));
    this.sharp = sharp;
  }

  /** Intervals collected toward the current window. */
  get filling(): number {
    return this.window.length;
  }

  /** A frame was drawn at clock time t (ms): whether the sharpness or the tier just stepped down. */
  frame(t: number): Decision {
    const lowest = TIERS.length - 1;
    if (this.last !== null) {
      const interval = t - this.last;
      this.window.push(interval);
      this.catastrophic = interval >= CATASTROPHIC_MS ? this.catastrophic + 1 : 0;
      if (this.catastrophic >= CATASTROPHIC_INTERVALS && this.tier < lowest) {
        this.lastMedian = median(this.window.slice(-CATASTROPHIC_INTERVALS));
        this.lastSampleCount = CATASTROPHIC_INTERVALS;
        return this.stepTo(lowest);
      }
      this.stalled = interval > FAR_TOO_SLOW_MS ? this.stalled + 1 : 0;
      if (this.sharp && this.stalled >= SHARP_STALLS) return this.stepTo(this.tier);
    }
    this.last = t;
    if (this.window.length < WINDOW) return "hold";
    const m = median(this.window);
    this.lastMedian = m;
    this.lastSampleCount = this.window.length;
    this.window = [];
    this.slow = m > (this.sharp ? SHARP_PASS_MS : PASS_MS) ? this.slow + 1 : 0;
    if (this.sharp) return this.slow < STEP_WINDOWS ? "hold" : this.stepTo(this.tier);
    if (this.tier === lowest) return "hold";
    if (m > FAR_TOO_SLOW_MS) return this.stepTo(lowest);
    return this.slow < STEP_WINDOWS ? "hold" : this.stepTo(this.tier + 1);
  }

  private stepTo(tier: number): Decision {
    this.tier = tier;
    this.sharp = false;
    this.window = [];
    this.slow = this.catastrophic = this.stalled = 0;
    // The first interval at the new tier starts at its first frame, not across the change.
    this.last = null;
    return "step";
  }
}
