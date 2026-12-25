// What the harness plays: real public matches replayed from their records, and matches grown from their start on live
// maps. Each scenario is played once at the base commit by regen, which saves states inside it; exact, time, noise and
// score then play short windows from those states.
import { randomInt } from "node:crypto";

/** Where a window starts: a fixed tick, the first saved tick with this share of the ant cap, or the busiest saved tick. */
export type At = { readonly tick: number } | { readonly capPermille: number } | { readonly most: "ants" | "airborne" };
export interface WindowSpec {
  readonly at: At;
  /** Ticks compared for exactness, and how many of them are timed. A multiple of the scenario's saving step. */
  readonly ticks: number; readonly timed: number;
  /** Share of the score; 0 is checked for exactness only. */
  readonly weight: number;
  /** Played untimed in every fresh process before the scored windows. */
  readonly warmup?: true;
}
export type Source =
  | { readonly kind: "match"; readonly match: string }
  /** No commands at all, or seats that raise flyers and keep them flying. */
  | { readonly kind: "grown"; readonly map: string; readonly seed: number | "random"; readonly orders: "none" | "flyers"; readonly limit: number };
export interface ScenarioSpec { readonly id: string; readonly source: Source; readonly windows: readonly WindowSpec[] }
export interface WorkloadSpec {
  /** Growth keeps a state every this many ticks; windows start and end on one. */
  readonly step: number;
  readonly scored: readonly ScenarioSpec[];
  /** Only exact --held-out and time --held-out play these. regen draws their seeds and adds the held-out matches it is given. */
  readonly heldOut: readonly ScenarioSpec[];
}

const start: WindowSpec = { at: { tick: 0 }, ticks: 100, timed: 0, weight: 0 };
const busiest = (weight: number): WindowSpec => ({ at: { most: "ants" }, ticks: 300, timed: 100, weight });
/** A public match's windows: its opening ticks, and the stretch around its highest ant count. */
export const matchScenario = (match: string, weight: number, extra: readonly WindowSpec[] = []): ScenarioSpec =>
  ({ id: `match-${match.slice(0, 19)}`, source: { kind: "match", match }, windows: [start, busiest(weight), ...extra] });
const grown = (map: string, seed: number | "random", window: Omit<WindowSpec, "at">, limit = 32_000): ScenarioSpec =>
  ({ id: `no-orders-${map}`, source: { kind: "grown", map, seed, orders: "none", limit }, windows: [start, { at: { capPermille: 900 }, ...window }] });
const airborne = (map: string, seed: number | "random", weight: number): ScenarioSpec =>
  ({ id: `flyers-${map}`, source: { kind: "grown", map, seed, orders: "flyers", limit: 12_000 }, windows: [{ at: { most: "airborne" }, ticks: 100, timed: 100, weight }] });

/**
 * Real matches at about 1,100 to 1,400 ants carry 70% of the score; the runs without commands near the ant cap, and the
 * one with many flyers in the air, share the rest.
 */
export const WORKLOAD: WorkloadSpec = {
  step: 100,
  scored: [
    matchScenario("2026-12-21T01-49-19-550Z-278458542521802", 0.14, [{ at: { tick: 6000 }, ticks: 100, timed: 100, weight: 0, warmup: true }]),
    matchScenario("2026-12-20T00-15-59-145Z-138927151637155", 0.14),
    matchScenario("2026-12-22T03-56-01-219Z-11944487131271", 0.14),
    matchScenario("2026-12-25T00-45-22-585Z-227164405128183", 0.14),
    matchScenario("2026-12-23T03-15-42-752Z-131848736426227", 0.14),
    grown("wide-plain", 4, { ticks: 100, timed: 50, weight: 0.06 }),
    grown("strait", 12345, { ticks: 100, timed: 50, weight: 0.06 }),
    grown("four-coves", 7, { ticks: 100, timed: 50, weight: 0.06 }),
    grown("four-lanes", 7, { ticks: 100, timed: 100, weight: 0.06 }),
    airborne("crossroads", 101, 0.06),
  ],
  heldOut: [
    grown("wide-plain", "random", { ticks: 100, timed: 100, weight: 0.1 }),
    grown("strait", "random", { ticks: 100, timed: 100, weight: 0.1 }),
    airborne("crossroads", "random", 0.1),
  ],
};

/** The public matches among some scenarios. */
export const matchesOf = (scenarios: readonly ScenarioSpec[]): string[] => scenarios.flatMap(s => s.source.kind === "match" ? [s.source.match] : []);
export type SetName = "scored" | "held-out";
/**
 * A spec with every seed fixed. Held-out seeds are drawn at random. No held-out scenario may share a seed with a scored
 * one or with another held-out one, matches included: matchSeeds gives the seed in each match's record.
 */
export function resolveSet(spec: WorkloadSpec, set: SetName, heldOutMatches: readonly string[] = [], matchSeeds: ReadonlyMap<string, number> = new Map(), draw = () => randomInt(1, 2 ** 31)): ScenarioSpec[] {
  if (set === "scored") {
    if (spec.scored.some(s => s.source.kind === "grown" && s.source.seed === "random")) throw new Error("a scored seed must be fixed in the workload");
    return [...spec.scored];
  }
  const seedOf = (match: string): number => {
    const seed = matchSeeds.get(match);
    if (seed === undefined) throw new Error("a match's seed is needed to keep the held-out seeds apart from the scored ones");
    return seed;
  };
  const scoredMatches = new Set(matchesOf(spec.scored));
  const used = new Set(spec.scored.map(s => s.source.kind === "match" ? seedOf(s.source.match) : s.source.seed as number));
  for (const match of heldOutMatches) {
    if (scoredMatches.has(match)) throw new Error("a held-out match is already in the scored workload");
    if (used.has(seedOf(match))) throw new Error("a held-out match has the seed of another match or run in the workload: choose another match");
    used.add(seedOf(match));
  }
  const fresh = (): number => { for (;;) { const seed = draw(); if (!used.has(seed)) { used.add(seed); return seed; } } };
  return [...spec.heldOut, ...heldOutMatches.map(match => matchScenario(match, 0.7 / heldOutMatches.length))].map(s => {
    if (s.source.kind !== "grown") return s;
    if (s.source.seed !== "random") throw new Error("held-out seeds are drawn by regen, never written in the workload");
    return { ...s, source: { ...s.source, seed: fresh() } };
  });
}

/** Ticks between the flyer seats' orders. */
const ORDER_EVERY = 600;
/**
 * The orders that keep flyers in the air: every colony is joined and breeds flyers, then keeps half of them sweeping
 * between two linked PATROL marks and half following a GATHER mark that moves between two sides of its nest.
 * Marks are laid where an own ant stands, so they are always in sight and on land.
 */
export function flyerOrders(state: any, unit: number): any[] {
  const tick = state.tick as number, out: any[] = [];
  for (const { id: colony, queenX, queenY, eliminated } of state.colonies) {
    if (eliminated !== undefined) continue;
    const agentId = `s${colony}`;
    if (tick === 0) out.push({ type: "join", agentId, placement: colony });
    if (tick === 1) out.push({ type: "set_brood", agentId, brood: "flyers" });
    if (tick < 3000 || tick % ORDER_EVERY !== 0) continue;
    const own = state.ants.filter((a: any) => a.colony === colony), grounded = own.filter((a: any) => a.air === undefined);
    const flyers = own.filter((a: any) => a.flyer === true).length;
    if (grounded.length === 0 || flyers < 2) continue;
    const inward = queenX > (state.config.mapWidth * unit) / 2 ? -1 : 1, side = (tick / ORDER_EVERY) % 2 === 0 ? 1 : -1;
    const near = (dx: number, dy: number) => {
      const x = queenX + inward * dx * unit, y = queenY + dy * unit, d = (a: any) => (a.x - x) ** 2 + (a.y - y) ** 2;
      const ant = grounded.reduce((best: any, a: any) => d(a) < d(best) ? a : best);
      return { tileX: Math.floor(ant.x / unit), tileY: Math.floor(ant.y / unit) };
    };
    const mark = (verb: string, at: { tileX: number; tileY: number }) => out.push({ type: "count_mark", agentId, verb, count: Math.max(1, flyers >> 1), caste: "flyer", ...at });
    mark("PATROL", near(5, -3));
    mark("PATROL", near(11, 3));
    mark("GATHER", near(12, side * 12));
  }
  return out;
}
