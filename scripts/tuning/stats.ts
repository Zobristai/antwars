// Statistics shared by the tuning harness commands. Pure functions, unit-tested in test/tuning/harness.test.ts.

/** The median of a non-empty list (mean of the middle two for an even count). */
export function median(xs: readonly number[]): number {
  if (xs.length === 0) throw new RangeError("median of an empty list");
  const s = [...xs].sort((a, b) => a - b), mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** The value at quantile p (0..1) by the nearest-rank method. */
export function quantile(xs: readonly number[], p: number): number {
  if (xs.length === 0) throw new RangeError("quantile of an empty list");
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))]!;
}

/** Median, p99 and max of per-tick times, rounded to 0.1 µs. */
export function tickSummary(ms: readonly number[]): { readonly n: number; readonly median: number; readonly p99: number; readonly max: number; readonly mean: number } {
  const r = (x: number) => Math.round(x * 1e4) / 1e4;
  return { n: ms.length, median: r(median(ms)), p99: r(quantile(ms, 0.99)), max: r(Math.max(...ms)), mean: r(ms.reduce((a, b) => a + b, 0) / ms.length) };
}

/** One window of a paired round: how long each side took over the same ticks. */
export interface SegmentTimes { readonly referenceMs: number; readonly candidateMs: number }

/**
 * A round's paired gain: 1 − the weighted geometric mean of candidate time / reference time over the round's windows.
 * Positive means the candidate is faster. Each window counts by its weight, not by how slow its ticks are, so a few
 * very slow windows cannot decide the score.
 */
export function roundGain(times: readonly SegmentTimes[], weights: readonly number[]): number {
  if (times.length === 0 || times.length !== weights.length) throw new RangeError("a round needs one time per weighted window");
  const total = weights.reduce((a, b) => a + b, 0);
  return 1 - Math.exp(times.reduce((sum, t, i) => sum + weights[i]! * Math.log(t.candidateMs / t.referenceMs), 0) / total);
}

/** The evaluator's own bounds on a believable timing; nothing here can be set by a candidate. */
export const TIMING_LIMITS = { mostFaster: 10, mostSlower: 10, unsteadyBase: 3 } as const;

/** Why these rounds cannot be scored, or null: an unusable time, a window's median ratio beyond belief, or an unsteady base. */
export function timingProblem(rounds: readonly (readonly SegmentTimes[])[]): string | null {
  if (rounds.length === 0 || rounds[0]!.length === 0 || rounds.some(r => r.length !== rounds[0]!.length)) return "a round is missing windows";
  if (rounds.some(r => r.some(t => !(Number.isFinite(t.referenceMs) && Number.isFinite(t.candidateMs) && t.referenceMs > 0 && t.candidateMs > 0)))) return "a time is not a positive finite number";
  for (let i = 0; i < rounds[0]!.length; i++) {
    const ratio = median(rounds.map(r => r[i]!.referenceMs / r[i]!.candidateMs));
    if (ratio > TIMING_LIMITS.mostFaster) return `window ${i + 1} ran over ${TIMING_LIMITS.mostFaster} times faster than the base: a person must look at it`;
    if (ratio < 1 / TIMING_LIMITS.mostSlower) return `window ${i + 1} ran over ${TIMING_LIMITS.mostSlower} times slower than the base`;
  }
  const base = rounds.map(r => r.reduce((sum, t) => sum + t.referenceMs, 0));
  return Math.max(...base) > TIMING_LIMITS.unsteadyBase * median(base) ? "the base's own rounds are too uneven: the machine was too busy" : null;
}

/** The score: the median paired gain in percent, cut towards zero to whole steps of the noise bar. Higher is better. */
export function scoreOf(gain: number, bar: number): number {
  if (!(Number.isFinite(gain) && gain < 1)) throw new RangeError("the gain is not usable");
  if (!(bar > 0 && bar < 0.5)) throw new RangeError("the noise bar must be a fraction above 0 and below 0.5, as noise reports it");
  return Number((Math.trunc(gain / bar) * bar * 100).toFixed(4)) + 0;
}

/**
 * The noise check's verdict over every base-against-itself median paired gain: their range and the noise bar,
 * the largest absolute median. A few medians can all land near zero by luck, so falseGains says how safe that bar is.
 */
export function noiseBar(medians: readonly number[]): { readonly medians: readonly number[]; readonly min: number; readonly max: number; readonly range: number; readonly bar: number } {
  if (medians.length === 0) throw new RangeError("no noise medians");
  const min = Math.min(...medians), max = Math.max(...medians);
  return { medians, min, max, range: max - min, bar: Math.max(Math.abs(min), Math.abs(max)) };
}

/** The most often an unchanged candidate may reach a suggested bar. */
export const FALSE_GAIN_LIMIT = 0.005;
const RESAMPLES = 20_000, BAR_STEP = 0.005;
/**
 * How often an unchanged candidate would be scored a gain at this bar, and a bar at which that is rare: the smallest
 * half per cent that no more than FALSE_GAIN_LIMIT of them reach, never below the given bar. Estimated by drawing the
 * rounds of one timing, with replacement, from base-against-itself rounds. Both sides ran the same code, so a gain of x
 * was as likely as one of −x, and each draw takes either sign. The draws are seeded: the same rounds give the same answer.
 */
export function falseGains(gains: readonly number[], rounds: number, bar: number): { readonly rate: number; readonly suggestedBar: number; readonly suggestedRate: number } {
  if (gains.length === 0 || rounds < 1) throw new RangeError("no noise rounds");
  let seed = 1;
  const random = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
  const medians = Array.from({ length: RESAMPLES }, () => median(Array.from({ length: rounds }, () => gains[Math.floor(random() * gains.length)]! * (random() < 0.5 ? -1 : 1))));
  const rateAt = (at: number) => medians.filter(m => m >= at).length / RESAMPLES;
  let steps = Math.max(1, Math.ceil(bar / BAR_STEP - 1e-9));
  const stepBar = () => Number((steps * BAR_STEP).toFixed(3));
  while (rateAt(stepBar()) > FALSE_GAIN_LIMIT) steps++;
  return { rate: rateAt(bar), suggestedBar: stepBar(), suggestedRate: rateAt(stepBar()) };
}

/** Repetitions each admitted participant runs so that at least `minimum` medians exist. */
export function repetitionsFor(admitted: number, minimum = 3): number {
  if (admitted < 1) throw new RangeError("no participants admitted");
  return Math.ceil(minimum / admitted);
}

/** Order of the two sides in round r: alternating, so neither side always runs first. */
export function sideOrder(round: number): readonly ["reference", "candidate"] | readonly ["candidate", "reference"] {
  return round % 2 === 0 ? ["reference", "candidate"] : ["candidate", "reference"];
}
