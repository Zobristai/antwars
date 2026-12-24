/** Event-confirmed combat with a readable visual chomp, independent of hit rate.
 * Drawing offsets never change stream/simulation coordinates. Missing hit attribution stays missing. */
import type { Corpse, Frame } from "./buffer.ts";
import { SUB_TILE, type StreamMessage } from "../../src/live/format.ts";
import { adjacentWithSlack, TICK_MS } from "../../src/live/snapshot.ts";
import { gridScale } from "./grid-scale.ts";
import { flyerOf, isAirborne } from "./flyer-state.ts";

/** The viewer prefers reduced motion (camera.ts reducedMotion, which the playback worker cannot import). */
const reducedMotion = (): boolean => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

export interface Engagement {
  readonly a: number;
  readonly b: number;
  /** Latest target-change tick, not the hit timer. */
  readonly tick: number;
  /** Only this tick may show the identifiable final hit. */
  readonly terminalTick?: number;
  readonly caste?: number;
}

export { adjacentWithSlack };

export class EngagementTracker {
  private pairs = new Map<number, Engagement>();
  private lastTick: number | null = null;
  private castes = new Map<number, number>();
  /** The ants airborne (flying or hovering) in the previous message. */
  private aloft = new Set<number>();

  observe(m: StreamMessage, reach = 1): readonly Engagement[] {
    if (m.full || this.lastTick === null || m.tick !== this.lastTick + 1) {
      this.pairs.clear(); this.castes.clear(); this.aloft.clear();
    }
    this.lastTick = m.tick;
    const index = new Map<number, number>();
    for (let i = 0; i < m.ants.count; i++) index.set(m.ants.id[i]!, i);
    const dead = new Set(m.events.filter((e) => e.kind === "death").map((e) => e.antId));
    // The air is a separate fight: an airborne flyer bites only an airborne enemy, a ground ant only a ground one, so a
    // pair of which only one fighter has taken off or landed has stopped biting. Flights change before the tick's bites,
    // so each ant fought where the message leaves it; one that died this tick is gone from it, and fought where it last
    // was unless this tick took it off or landed it.
    const flyers = m.ants.flyers;
    const flown = new Map<number, boolean>();
    for (const e of m.events) if (e.kind === "takeoff" || e.kind === "landing") flown.set(e.antId, e.kind === "takeoff");
    const airborne = (id: number, i: number | undefined) =>
      i !== undefined ? isAirborne(flyers?.[i] ?? null) : flown.get(id) ?? this.aloft.has(id);
    const fresh = new Set<number>();
    for (const e of m.events) if (e.kind === "fight") {
      fresh.add(e.antId);
      this.pairs.set(e.antId, { a: e.antId, b: e.targetId, tick: m.tick });
    }
    const shown: Engagement[] = [];
    for (const [id, pair] of this.pairs) {
      const a = index.get(pair.a), b = index.get(pair.b);
      if (pair.a === pair.b) { this.pairs.delete(id); continue; }
      const terminal = dead.has(pair.a) || dead.has(pair.b);
      const apart = airborne(pair.a, a) !== airborne(pair.b, b);
      if (terminal) {
        // Live attackers retain the authorized fixed-interval killing hit.
        // Dead attackers require this tick's explicit fight; previous corpse
        // coordinates do NOT prove a dying ant's final movement or attack.
        if (!apart && ((a !== undefined && dead.has(pair.b)) || (dead.has(pair.a) && fresh.has(pair.a) && (b !== undefined || dead.has(pair.b))))) {
          shown.push({ ...pair, terminalTick: m.tick, caste: a === undefined ? this.castes.get(id) ?? 0 : m.ants.caste?.[a] ?? 0 });
        }
        this.pairs.delete(id);
      } else if (a === undefined || b === undefined || m.ants.colony[a] === m.ants.colony[b] || apart ||
        !adjacentWithSlack(m.ants.x[a]!, m.ants.y[a]!, m.ants.x[b]!, m.ants.y[b]!, reach)) {
        this.pairs.delete(id);
      } else shown.push(pair);
    }
    this.castes = new Map(Array.from(index, ([id, i]) => [id, m.ants.caste?.[i] ?? 0]));
    this.aloft.clear();
    if (flyers) for (let i = 0; i < m.ants.count; i++) if (isAirborne(flyers[i] ?? null)) this.aloft.add(m.ants.id[i]!);
    return shown;
  }
}

/** Drawing only: four chomps/second, not the simulation's ten hits/second. */
export const BITE_MS = 250;
/** Representative still times within one visual cycle. */
export const BITE_OPEN_MS = 50;
export const BITE_CONTACT_MS = 150;
export const BITE_CONTACT_END_MS = 175;
export const BITE_RECOVERED_MS = 249;
export const BITE_BODY_REACH = 0.3;
export const BITE_HEAD_REACH = 0.15;
/** A bounded continuous offset, not a teleport when an engagement changes. */
export const BITE_BODY_SPEED = 0.0036; // tiles per playback millisecond
export type BiteModel = "2d" | "3d";
export interface BitePose {
  x: number; y: number; rotation: number; jawOpen: number;
  /** Head displacement from the leaned body, in local forward/left tiles. */
  headOffset: number;
  headSideOffset: number;
  /** Resting drawn head to solved target boundary, including model size. */
  gap: number;
  contact: { x: number; y: number };
  contacting: boolean;
}
interface Actor { x: number; y: number; rotation: number; drawRotation?: number; caste: number; alpha: number; corpse?: Corpse }
interface Lean {
  x: number; y: number; at: number; since: number;
  fromX: number; fromY: number; event: string | null;
}
const drawnContacts = new WeakMap<Frame, {
  renderMs: number; points: readonly { x: number; y: number }[]; pairs: readonly (readonly [number, number])[]; workerLength: number;
  lifts?: ReadonlyMap<number, number>;
  queenPoints: readonly { x: number; y: number }[];
}>();
/** The ant renderer's contacts of ants biting a queen, on her ring (tiles), which the queen cues draw above her emblem. */
export function renderedQueenBiteContacts(frame: Frame): readonly { x: number; y: number }[] {
  const drawn = drawnContacts.get(frame);
  return drawn?.renderMs === frame.renderMs ? drawn.queenPoints : [];
}
/** The ant renderer publishes its exact head contacts before the battle layer draws. */
export function renderedBiteContacts(frame: Frame): readonly { x: number; y: number }[] {
  const drawn = drawnContacts.get(frame);
  return drawn?.renderMs === frame.renderMs ? drawn.points : [];
}
/** The biting pair (attacker, target) of each of renderedBiteContacts' contacts, index-aligned with them. */
export function renderedBiteContactPairs(frame: Frame): readonly (readonly [number, number])[] {
  const drawn = drawnContacts.get(frame);
  return drawn?.renderMs === frame.renderMs ? drawn.pairs : [];
}
/** The worker body length, in tiles, the ant renderer drew this frame at; null when it has not drawn it. */
export function renderedWorkerLength(frame: Frame): number | null {
  const drawn = drawnContacts.get(frame);
  return drawn?.renderMs === frame.renderMs ? drawn.workerLength : null;
}

/** Height of the contact between the two drawn bodies, relative to the ground (tiles); on the 3D board this includes a nest mound's rise. */
export function renderedFightLift(frame: Frame, a: number, b: number): number {
  const drawn = drawnContacts.get(frame);
  if (drawn?.renderMs !== frame.renderMs || !drawn.lifts) return 0;
  return ((drawn.lifts.get(a) ?? 0) + (drawn.lifts.get(b) ?? 0)) / 2;
}

/** One key for a biting pair, whichever of the two bit. */
export const fightPairKey = (a: number, b: number): string => a < b ? `${a}:${b}` : `${b}:${a}`;
/** A fight between two airborne flyers, one per pair, at the ground point midway between the two at their positions this frame. */
export interface AirFight { a: number; b: number; x: number; y: number }
/**
 * This frame's air fights, by fightPairKey: its event-confirmed pairs (Frame.engagements) whose two fighters are on the
 * frame and airborne. An airborne flyer bites only an airborne enemy, so an engaged pair that is airborne is biting in the
 * air, whether its bite began there or on the ground before both took off. The stream names a bite only when it begins
 * (on a new target), and a pair goes on biting for as long as it stays engaged, so an air fight lasts as long as that.
 */
export function airFights(frame: Frame): Map<string, AirFight> {
  const out = new Map<string, AirFight>();
  let index: Map<number, number> | null = null;
  for (const p of frame.engagements) {
    const key = fightPairKey(p.a, p.b);
    if (out.has(key)) continue;
    if (!index) {
      index = new Map();
      for (let i = 0; i < frame.count; i++) index.set(frame.id[i]!, i);
    }
    const i = index.get(p.a), j = index.get(p.b);
    if (i === undefined || j === undefined || !isAirborne(flyerOf(frame, i)) || !isAirborne(flyerOf(frame, j))) continue;
    out.set(key, { a: p.a, b: p.b, x: (frame.x[i]! + frame.x[j]!) / 2, y: (frame.y[i]! + frame.y[j]!) / 2 });
  }
  return out;
}

const smooth = (t: number) => t * t * (3 - 2 * t);
/** Soldier body length relative to a worker on both boards. */
export const SOLDIER_SCALE = 2;
/** How far a drawn head reaches ahead of its body's centre, as a share of the body's length. Naming a model is only for the 2D drawing. */
export function headFront(caste: number): number;
export function headFront(model: BiteModel, caste: number): number;
export function headFront(...args: [caste: number] | [model: BiteModel, caste: number]): number {
  const [model, caste] = args.length === 1 ? ["3d", args[0]] as const : args;
  return model === "2d" ? (caste ? 20.3 : 22.8) / 64 : caste ? 0.41 : 0.37;
}

/** Stateless in playback time: a shared 250 ms visual clock keeps reciprocal
 * heads in phase. Confirmed pairs alone gate biting, without resetting the
 * chomp on target changes. Underrun holds the clock; seeks stay deterministic. */
export class Bites {
  private frame: Frame | null = null;
  private actors = new Map<number, Actor>();
  private pairs = new Map<number, Engagement>();
  /** Each ant biting a queen this frame and her point, in tiles (Frame.queenPulse). */
  private queenPairs = new Map<number, { x: number; y: number }>();
  private poses = new Map<number, BitePose>();
  /**
   * The radius of a queen's emblem ring at her point (tiles), toward the unit direction (ux, uy), which the board sets: the
   * emblem keeps its CSS px size, so an ant biting her aims at her ring as drawn at this zoom and its contact lands there.
   */
  queenRing: (x: number, y: number, ux: number, uy: number) => number = () => 0.5;
  private reduced = false;
  private key = "";
  private leans = new Map<string, Map<number, Lean>>();
  private positions = new Map<number, { x: number; y: number }>();
  private builtAt = new Map<string, number>();
  private previousBuildMs: number | undefined;
  private lastRenderMs = -Infinity;
  private setup: object | undefined;

  update(frame: Frame, reduced = reducedMotion()): void {
    this.reduced = reduced;
    const setup = frame.board?.setup;
    if (frame.renderMs < this.lastRenderMs || setup !== this.setup) { this.leans.clear(); this.builtAt.clear(); }
    this.lastRenderMs = frame.renderMs; this.setup = setup;
    this.frame = frame; this.actors.clear(); this.pairs.clear(); this.poses.clear(); this.positions.clear(); this.key = "";
    const period = 1000 / (frame.board?.setup.ticksPerSecond ?? 10);
    const reach = gridScale(frame.board?.setup ?? {});
    for (const c of frame.corpses) if (c.ageMs >= 0) {
      this.actors.set(c.antId, { x: c.x, y: c.y, rotation: c.heading, caste: c.caste ?? 0, alpha: 1, corpse: c });
    }
    for (let i = 0; i < frame.count; i++) this.actors.set(frame.id[i]!, {
      x: frame.x[i]!, y: frame.y[i]!, rotation: frame.rotation[i]!, drawRotation: frame.drawRotation?.[i], caste: frame.caste[i]!, alpha: frame.alpha[i]!,
    });
    for (const p of frame.engagements) {
      const a = this.actors.get(p.a), b = this.actors.get(p.b);
      if (!a || !b || p.a === p.b || (p.terminalTick !== undefined && p.terminalTick !== frame.tick)) continue;
      if (a.corpse && (p.terminalTick === undefined || a.corpse.ageMs >= period)) continue;
      if (p.terminalTick === undefined && !adjacentWithSlack(a.x * SUB_TILE, a.y * SUB_TILE, b.x * SUB_TILE, b.y * SUB_TILE, reach)) continue;
      this.pairs.set(p.a, p);
    }
    // An ant biting a queen bites no ant this tick: the simulation lets it bite her only with no enemy ant in reach.
    this.queenPairs.clear();
    for (const q of frame.queenPulse) for (const id of q.biters) {
      const a = this.actors.get(id);
      if (!a || a.corpse) continue;
      this.pairs.delete(id);
      this.queenPairs.set(id, { x: q.x, y: q.y });
    }
    if (this.actors.size === 0) { this.leans.clear(); this.builtAt.clear(); }
  }

  private lean(states: Map<number, Lean>, id: number, goalX: number, goalY: number, pair?: { readonly tick: number; readonly event: string }): { x: number; y: number } {
    const f = this.frame!, event = pair ? pair.event : null;
    let state = states.get(id);
    if (!state) {
      if (!pair) return { x: 0, y: 0 };
      state = { x: 0, y: 0, at: f.renderMs, since: this.previousBuildMs === undefined ? pair.tick * TICK_MS : f.renderMs, fromX: 0, fromY: 0, event };
      const u = smooth(Math.min(1, Math.max(0, (f.renderMs - state.since) / 100)));
      state.x = goalX * u; state.y = goalY * u;
      states.set(id, state);
    } else if (f.renderMs > state.at) {
      if (event !== state.event) {
        state.fromX = state.x; state.fromY = state.y;
        state.since = f.renderMs; state.event = event;
      }
      const u = smooth(Math.min(1, (f.renderMs - state.since) / 100));
      const x = state.fromX + (goalX - state.fromX) * u, y = state.fromY + (goalY - state.fromY) * u;
      const dx = x - state.x, dy = y - state.y, d = Math.hypot(dx, dy);
      const step = BITE_BODY_SPEED * (f.renderMs - state.at), scale = d > step ? step / d : 1;
      state.x += dx * scale; state.y += dy * scale; state.at = f.renderMs;
    }
    if (!pair && Math.hypot(state.x, state.y) < 1e-9) states.delete(id);
    return { x: state.x, y: state.y };
  }

  private build(workerLength: number, model: BiteModel): void {
    const key = `${workerLength}:${model}`;
    if (this.key === key) return;
    this.key = key; this.poses.clear(); this.positions.clear();
    const f = this.frame;
    if (!f) return;
    this.previousBuildMs = this.builtAt.get(key); this.builtAt.set(key, f.renderMs);
    let states = this.leans.get(key);
    if (!states) { states = new Map(); this.leans.set(key, states); }
    for (const id of states.keys()) if (!this.actors.has(id)) states.delete(id);
    const age = ((f.renderMs % BITE_MS) + BITE_MS) % BITE_MS;
    const reach = age < 125 ? smooth(age / 125) : age < BITE_CONTACT_END_MS ? 1 : 1 - smooth((age - BITE_CONTACT_END_MS) / (BITE_MS - BITE_CONTACT_END_MS));
    // A 75 ms plateau guarantees at least two fully-open frames at 30 fps,
    // regardless of frame alignment. Neither hits nor retargets reset it.
    const jawOpen = age < 25 ? smooth(age / 25) : age < 100 ? 1 : age < 125 ? 1 - smooth((age - 100) / 25) : 0;
    const visiting = new Set<number>();
    for (const id of states.keys()) if (!this.pairs.has(id) && !this.queenPairs.has(id)) {
      const a = this.actors.get(id)!;
      const lean = this.lean(states, id, 0, 0);
      this.positions.set(id, { x: a.x + lean.x, y: a.y + lean.y });
    }
    const tip = (a: Actor) => {
      // Corpses keep their size, but use the worker mesh or curled cell.
      // Only a final bite in 2D uses the soldier's own head shape.
      const workerShape = a.corpse && (model === "3d" || !this.pairs.has(a.corpse.antId));
      const size = workerLength * (a.caste ? SOLDIER_SCALE : 1);
      const grow = model === "3d" && !a.corpse ? 0.35 + 0.65 * a.alpha : 1;
      return headFront(model, workerShape ? 0 : a.caste) * size * grow;
    };
    const resolve = (id: number): BitePose | null => {
      const cached = this.poses.get(id); if (cached) return cached;
      const p = this.pairs.get(id), a = this.actors.get(id);
      if (!p || !a || visiting.has(id)) return null;
      const b = this.actors.get(p.b)!;
      visiting.add(id);
      let cx: number, cy: number;
      if (this.pairs.get(p.b)?.b === id) {
        // Reciprocal heads meet at one exact shared boundary, independently
        // of different worker/soldier sizes and travel headings.
        cx = (a.x + b.x) / 2; cy = (a.y + b.y) / 2;
      } else {
        const targetPose = resolve(p.b);
        const angle = targetPose?.rotation ?? b.drawRotation ?? b.rotation;
        const targetPosition = targetPose ?? this.positions.get(p.b);
        cx = (targetPosition?.x ?? b.x) + Math.cos(angle) * (tip(b) + (targetPose?.headOffset ?? 0)) - Math.sin(angle) * (targetPose?.headSideOffset ?? 0);
        cy = (targetPosition?.y ?? b.y) + Math.sin(angle) * (tip(b) + (targetPose?.headOffset ?? 0)) + Math.cos(angle) * (targetPose?.headSideOffset ?? 0);
      }
      visiting.delete(id);
      const dx = cx - a.x, dy = cy - a.y, d = Math.hypot(dx, dy);
      if (!Number.isFinite(d)) return null;
      const rotation = a.drawRotation ?? (d < 1e-6 ? (id < p.b ? 0 : Math.PI) : Math.atan2(dy, dx));
      const cos = Math.cos(rotation), sin = Math.sin(rotation);
      // The gap is measured from the RESTING drawn head to this boundary,
      // not between body centres. The head's cap is relative to the leaned body.
      const gx = cx - a.x - cos * tip(a), gy = cy - a.y - sin * tip(a), gap = Math.hypot(gx, gy);
      const bodyReach = Math.min(BITE_BODY_REACH, Math.max(0, gap - BITE_HEAD_REACH)) * reach;
      const lean = this.lean(states!, id, gap ? gx / gap * bodyReach : 0, gap ? gy / gap * bodyReach : 0, { tick: p.tick, event: `${p.tick}:${p.b}` });
      const x = a.x + lean.x, y = a.y + lean.y;
      const hx = cx - x - cos * tip(a), hy = cy - y - sin * tip(a), remaining = Math.hypot(hx, hy);
      const headScale = remaining ? Math.min(1, BITE_HEAD_REACH / remaining) * reach : 0;
      const wx = hx * headScale, wy = hy * headScale;
      const pose: BitePose = { x, y, rotation, headOffset: wx * cos + wy * sin, headSideOffset: -wx * sin + wy * cos,
        gap, jawOpen, contact: { x: cx, y: cy }, contacting: age >= 125 && age < BITE_CONTACT_END_MS && remaining <= BITE_HEAD_REACH + 1e-6 };
      this.positions.set(id, { x, y });
      this.poses.set(id, pose); return pose;
    };
    // An ant biting a queen: the bite pose aimed at her ring as drawn (queenRing), turned to face her, its contact on
    // her ring. Under reduced motion it is held at contact with its jaws closed, no chomp. One standing inside her
    // ring at this zoom is already at it: it chomps where it stands and its contact stays on her ring.
    for (const [id, q] of this.queenPairs) {
      const a = this.actors.get(id)!;
      const dx = a.x - q.x, dy = a.y - q.y, d = Math.hypot(dx, dy);
      const ux = d > 1e-6 ? dx / d : 1, uy = d > 1e-6 ? dy / d : 0, ring = Math.max(0, this.queenRing(q.x, q.y, ux, uy));
      const cx = q.x + ux * ring, cy = q.y + uy * ring;
      const rotation = a.drawRotation ?? Math.atan2(-uy, -ux);
      const cos = Math.cos(rotation), sin = Math.sin(rotation);
      const phase = this.reduced ? 1 : reach, open = this.reduced ? 0 : jawOpen;
      const gx = cx - a.x - cos * tip(a), gy = cy - a.y - sin * tip(a), gap = Math.hypot(gx, gy);
      const toward = d > ring && gx * cos + gy * sin > 0;
      const bodyReach = toward ? Math.min(BITE_BODY_REACH, Math.max(0, gap - BITE_HEAD_REACH)) * phase : 0;
      const goalX = gap ? gx / gap * bodyReach : 0, goalY = gap ? gy / gap * bodyReach : 0, event = `queen:${q.x}:${q.y}`;
      // Under reduced motion the lean is a cut to contact, not a 100 ms ease.
      if (this.reduced) states.set(id, { x: goalX, y: goalY, at: f.renderMs, since: f.renderMs, fromX: goalX, fromY: goalY, event });
      const lean = this.lean(states, id, goalX, goalY, { tick: f.tick, event });
      const x = a.x + lean.x, y = a.y + lean.y;
      const hx = cx - x - cos * tip(a), hy = cy - y - sin * tip(a), remaining = Math.hypot(hx, hy);
      const headScale = toward && remaining ? Math.min(1, BITE_HEAD_REACH / remaining) * phase : 0;
      const wx = hx * headScale, wy = hy * headScale;
      const touching = !toward || remaining <= BITE_HEAD_REACH + 1e-6;
      const pose: BitePose = { x, y, rotation, headOffset: wx * cos + wy * sin, headSideOffset: -wx * sin + wy * cos, gap: toward ? gap : 0,
        jawOpen: open, contact: { x: cx, y: cy }, contacting: touching && (this.reduced || (age >= 125 && age < BITE_CONTACT_END_MS)) };
      this.positions.set(id, { x, y });
      this.poses.set(id, pose);
    }
    for (const id of this.pairs.keys()) resolve(id);
    // A shared boundary is a real contact only when both reciprocal heads reach it.
    for (const [id, pose] of this.poses) {
      const target = this.pairs.get(id)?.b;
      if (target === undefined) continue;
      if (this.pairs.get(target)?.b === id && !this.poses.get(target)?.contacting) pose.contacting = false;
    }
    // A walking ant can finish a short body recovery without inventing a bite.
    for (const id of states.keys()) if (!this.poses.has(id)) {
      const a = this.actors.get(id)!;
      const lean = this.lean(states, id, 0, 0);
      this.positions.set(id, { x: a.x + lean.x, y: a.y + lean.y });
    }
  }

  bodyPosition(index: number, bodyLength: number, model: BiteModel = "3d"): { x: number; y: number } | null {
    const f = this.frame;
    if (!f || index < 0 || index >= f.count) return null;
    this.build(bodyLength / (f.caste[index] === 1 ? SOLDIER_SCALE : 1), model);
    return this.positions.get(f.id[index]!) ?? null;
  }

  corpsePosition(id: number, workerLength: number, model: BiteModel = "3d"): { x: number; y: number } | null {
    this.build(workerLength, model); return this.positions.get(id) ?? null;
  }

  pose(index: number, bodyLength: number, model: BiteModel = "3d"): BitePose | null {
    const f = this.frame;
    if (!f || index < 0 || index >= f.count) return null;
    this.build(bodyLength / (f.caste[index] === 1 ? SOLDIER_SCALE : 1), model);
    return this.poses.get(f.id[index]!) ?? null;
  }

  corpsePose(id: number, workerLength: number, model: BiteModel = "3d"): BitePose | null {
    this.build(workerLength, model);
    return this.poses.get(id) ?? null;
  }

  publishContacts(workerLength: number, lifts?: ReadonlyMap<number, number>): void;
  publishContacts(workerLength: number, model: BiteModel, lifts?: ReadonlyMap<number, number>): void;
  publishContacts(workerLength: number, modelOrLifts?: BiteModel | ReadonlyMap<number, number>, modelLifts?: ReadonlyMap<number, number>): void {
    const [model, lifts] = typeof modelOrLifts === "string" ? [modelOrLifts, modelLifts] as const : ["3d", modelOrLifts] as const;
    if (!this.frame) return;
    const pairs: [number, number][] = [];
    drawnContacts.set(this.frame, { renderMs: this.frame.renderMs, points: this.contacts(workerLength, model, pairs), pairs, workerLength, lifts,
      queenPoints: this.queenContacts(workerLength, model) });
  }

  /** The contacts of ants biting a queen, on her ring, this frame. */
  queenContacts(workerLength: number, model: BiteModel = "3d"): readonly { x: number; y: number }[] {
    this.build(workerLength, model);
    const out: { x: number; y: number }[] = [];
    for (const id of this.queenPairs.keys()) {
      const p = this.poses.get(id);
      if (p?.contacting) out.push(p.contact);
    }
    return out;
  }

  /** pairs, when given, receives each contact's biting pair (attacker, target), index-aligned with the contacts. */
  contacts(workerLength: number, pairs?: [number, number][]): readonly { x: number; y: number }[];
  contacts(workerLength: number, model: BiteModel, pairs?: [number, number][]): readonly { x: number; y: number }[];
  contacts(workerLength: number, modelOrPairs?: BiteModel | [number, number][], modelPairs?: [number, number][]): readonly { x: number; y: number }[] {
    const [model, pairs] = typeof modelOrPairs === "string" ? [modelOrPairs, modelPairs] as const : ["3d", modelOrPairs] as const;
    this.build(workerLength, model);
    const out: { x: number; y: number }[] = [];
    for (const [id, p] of this.poses) if (p.contacting && !this.queenPairs.has(id)) {
      const target = this.pairs.get(id)!.b;
      if (this.pairs.get(target)?.b === id && id > target) continue;
      out.push(p.contact);
      pairs?.push([id, target]);
    }
    return out;
  }
}
