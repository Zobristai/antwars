/** The replay scrubber's marks: the moments a watcher looks for, derived from a recording's own messages.
 * Everything here is read from the recording the viewer can already play, so a mark tells nothing playback would not. */
import { COLONY_NAMES } from "../../src/sim/config.ts";
import type { StreamMessage } from "../../src/live/format.ts";
import { TICK_HZ, TICK_MS, type Colony } from "../../src/live/snapshot.ts";

export type ReplayEventKind = "fight" | "nest" | "food";

export interface ReplayEvent {
  readonly kind: ReplayEventKind;
  /** The recorded tick the mark stands at. */
  readonly tick: number;
  /** Playback time of that tick, from the recording's first tick (the scrubber's scale). */
  readonly ms: number;
  /** Nest lost: the colony that lost it. Food lead: the colony that took it. A fight belongs to neither. */
  readonly colony: Colony | null;
}

/** A fight ends once this long passes with no bite. */
export const FIGHT_QUIET_TICKS = 5 * TICK_HZ;
/** A fight is marked only when at least this many ants died in it (both colonies). */
export const FIGHT_MIN_DEATHS = 20;
/** The food lead changes sides only by more than the larger of this share of all food gathered... */
export const FOOD_LEAD_MARGIN = 0.02;
/** ...and this much food, so the first trickle of deliveries does not flip it back and forth. */
export const FOOD_LEAD_FLOOR = 50;

/** Fed every message of one recording in order; `events()` returns its marks, in tick order.
 * - Fight: a run of ticks with bites, ending after FIGHT_QUIET_TICKS with none, marked at its first bite when
 *   at least FIGHT_MIN_DEATHS ants died from that bite until the run ended.
 * - Nest lost: each queen lost, in every colony, the result's winner included, at the message that reports it.
 *   An elimination's retired queens each come with their own queen loss, so every elimination is marked at its tick,
 *   the winner's too (in a same-tick all-idle end its queens are lost with the colonies it outlasted).
 *   Recordings without a queen list: the overrun end.
 * - Food lead: the colony that has gathered the most food so far changes, by more than the margin over the runner-up
 *   (of every colony in the match; with two, simply the other). Food gathered is
 *   food delivered home: an ant whose carrying flag clears while it lives (the only way a carrier puts food down).
 *   Read from the ants, not the store, so a hatch spending food in the same tick hides no delivery and ground
 *   income is not counted. The match's first lead is not a change. Recordings without carrying flags have none. */
export class ReplayEventScan {
  private first: number | null = null;
  private readonly out: ReplayEvent[] = [];
  private run: { start: number; last: number; deaths: number } | null = null;
  private carried: { id: Uint32Array; carrying: Uint8Array; count: number } | null = null;
  /** Food gathered so far, index = colony id; a colony with none delivered yet may have no entry. */
  private readonly gathered: number[] = [0, 0];
  private leader: Colony | null = null;
  private queenList = false;
  private readonly lost = new Set<string>();

  push(m: StreamMessage): void {
    if (this.first === null) {
      this.first = m.tick;
      this.queenList = m.full?.queens !== undefined;
    }
    this.deliveries(m);
    for (const q of m.full?.queens ?? []) if (q.lostTick !== null) this.nest(q.colony, q.id, m.tick);
    if (this.run && m.tick - this.run.last > FIGHT_QUIET_TICKS) this.closeRun();
    let bites = 0;
    let deaths = 0;
    for (const e of m.events) {
      if (e.kind === "fight") bites++;
      else if (e.kind === "death") deaths++;
      else if (e.kind === "queenLost") this.nest(e.queen.colony, e.queen.id, m.tick);
      else if (e.kind === "end" && !this.queenList) {
        // Recordings without a queen list predate four-colony matches: their end names colonies 0 and 1.
        const { reason, winner } = e.result;
        if (reason === "double_overrun") for (const c of [0, 1] as const) this.nest(c, 0, m.tick);
        else if (reason === "overrun" && winner !== null) this.nest(winner === 0 ? 1 : 0, 0, m.tick);
      }
    }
    if (bites > 0) {
      if (this.run) this.run.last = m.tick;
      else this.run = { start: m.tick, last: m.tick, deaths: 0 };
    }
    if (this.run) this.run.deaths += deaths;
    const lead = this.foodLead();
    if (lead !== null && lead !== this.leader) {
      if (this.leader !== null) this.add("food", m.tick, lead);
      this.leader = lead;
    }
  }

  /** Counts, by colony, the ants carrying food last tick that are alive and not carrying now (ids ascend in both). */
  private deliveries(m: StreamMessage): void {
    const { id, colony, carrying, count } = m.ants;
    if (!carrying) { this.carried = null; return; }
    const prev = this.carried;
    if (prev) {
      let j = 0;
      for (let i = 0; i < count; i++) {
        if (carrying[i]) continue;
        const ant = id[i]!;
        while (j < prev.count && prev.id[j]! < ant) j++;
        if (j < prev.count && prev.id[j] === ant && prev.carrying[j]) {
          const c = colony[i]!;
          this.gathered[c] = (this.gathered[c] ?? 0) + 1;
        }
      }
    }
    this.carried = { id, carrying, count };
  }

  /** The colony that has gathered the most, when it is ahead of every other by more than the margin; else none. */
  private foodLead(): Colony | null {
    let top: Colony | null = null, most = 0, next = 0, total = 0;
    for (let colony = 0; colony < this.gathered.length; colony++) {
      const food = this.gathered[colony] ?? 0;
      total += food;
      if (food > most) { next = most; most = food; top = colony; }
      else if (food > next) next = food;
    }
    return most - next > Math.max(FOOD_LEAD_MARGIN * total, FOOD_LEAD_FLOOR) ? top : null;
  }

  /** The marks so far, closing a fight still running at the recording's end. */
  events(): ReplayEvent[] {
    this.closeRun();
    return [...this.out].sort((x, y) => x.tick - y.tick);
  }

  private closeRun(): void {
    if (this.run && this.run.deaths >= FIGHT_MIN_DEATHS) this.add("fight", this.run.start, null);
    this.run = null;
  }

  private nest(colony: Colony, id: number, tick: number): void {
    const key = `${colony}:${id}`;
    if (this.lost.has(key)) return;
    this.lost.add(key);
    this.add("nest", tick, colony);
  }

  private add(kind: ReplayEventKind, tick: number, colony: Colony | null): void {
    this.out.push({ kind, tick, ms: (tick - this.first!) * TICK_MS, colony });
  }
}

export function replayTime(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const KIND_NAMES = { fight: "Fight", nest: "Nest lost", food: "Food lead" } as const;

// Static markup (no recording data): a diamond, a downward triangle and a dot, outlined dark so each reads on the
// track's filled and empty parts alike (replay-marks.css colours them).
const GLYPHS = {
  fight: '<path d="M0 -6L6 0L0 6L-6 0Z"/>',
  nest: '<path d="M-6.5 -5.5L6.5 -5.5L0 6.5Z"/>',
  food: '<circle r="5.5"/>',
} as const;
export const glyphMarkup = (kind: ReplayEvent["kind"]) =>
  `<svg class="aw-mark-glyph" viewBox="-8 -8 16 16" aria-hidden="true" focusable="false">${GLYPHS[kind]}</svg>`;

/** The words a mark is read by: its kind, its colony by the match's own name where it has one, and its match time. */
export function markWords(e: ReplayEvent, names: readonly string[] = COLONY_NAMES): string[] {
  return [KIND_NAMES[e.kind], ...(e.colony === null ? [] : [names[e.colony]]), replayTime(e.ms)];
}
