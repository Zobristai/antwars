/** Whole-match counts for the result, collected alongside the scrubber's marks. No frames are retained. */
import type { StreamMessage, StreamResult } from "../../src/live/format.ts";
import { TICK_HZ } from "../../src/live/snapshot.ts";
import type { ReplayEvent } from "./replay-events.ts";

export interface ColonySeries {
  /** One value per consecutive message, starting with the opening snapshot. */
  readonly ants: number[];
  readonly food: number[];
}

export interface ColonyStory {
  readonly series: readonly ColonySeries[];
  readonly end: Pick<StreamResult, "tick" | "winner" | "reason">;
  readonly mark: {
    readonly index: number;
    /** No mark on the scrubber: show the finish. */
    readonly event: ReplayEvent | null;
    /** Only a positive change in the winner's margin is a turning point. */
    readonly swing: { before: number; after: number } | null;
  };
}

/** The strongest opponent can change between the two ends of the window. */
function margin(series: readonly ColonySeries[], winner: number, index: number): number {
  let rival = 0;
  for (const [c, counts] of series.entries()) if (c !== winner) rival = Math.max(rival, counts.ants[index]);
  return series[winner].ants[index] - rival;
}

export function storyMark(series: readonly ColonySeries[], winner: number | null, events: readonly ReplayEvent[], first: number): ColonyStory["mark"] {
  const last = series[0].ants.length - 1;
  if (winner !== null) {
    let best: ColonyStory["mark"] | null = null, gain = 0;
    for (const event of events) {
      const index = event.tick - first;
      const before = margin(series, winner, Math.max(0, index - 15 * TICK_HZ));
      const after = margin(series, winner, Math.min(last, index + 15 * TICK_HZ));
      // The scrubber supplies tick order. Strict improvement keeps the earliest tie.
      if (after - before > gain) {
        gain = after - before;
        best = { index, event, swing: { before, after } };
      }
    }
    if (best) return best;
  }
  const event = events.find(e => e.kind === "nest") ?? events.find(e => e.kind === "fight") ?? events.findLast(e => e.kind === "food") ?? null;
  return { index: event ? event.tick - first : last, event, swing: null };
}

export class ColonyStoryScan {
  private first = 0;
  private series: ColonySeries[] = [];
  private end: StreamResult | null = null;

  push(m: StreamMessage): void {
    if (m.full) {
      this.first = m.tick;
      // Older recordings without stock figures cannot supply both plots.
      if (m.full.stores?.length !== m.full.setup.queens.length) return;
      this.series = m.full.stores.map(store => ({ ants: [], food: [store.food] }));
      this.end = m.full.result;
    } else {
      for (const { food } of this.series) food.push(food[food.length - 1]);
    }
    if (!this.series.length) return;
    const index = m.tick - this.first;
    // StreamAnts is the living population, including flyers, not hatch or death totals.
    for (const { ants } of this.series) ants.push(0);
    for (let i = 0; i < m.ants.count; i++) this.series[m.ants.colony[i]].ants[index]++;
    for (const e of m.events) {
      if (e.kind === "store") this.series[e.colony].food[index] = e.food;
      if (e.kind === "end") this.end = e.result;
    }
  }

  finish(events: readonly ReplayEvent[]): ColonyStory | null {
    if (!this.end || !this.series.length) return null;
    const { tick, winner, reason } = this.end;
    return { series: this.series, end: { tick, winner, reason }, mark: storyMark(this.series, winner, events, this.first) };
  }
}
