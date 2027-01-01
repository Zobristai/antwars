import { SUB, speedPerTick } from './config.js';
import { direction, velocity, withinTiles, type Vec } from './geometry.js';
import { segmentOnLand } from './terrain.js';
import type { PatrolChains } from './patrol.js';
import type { Ant, Mark, SimState } from './types.js';

interface Area { readonly x: number; readonly y: number; readonly radius: number }
interface Point extends Vec {
  readonly id: number; readonly soldier: boolean; readonly colony: number;
  /** Whether settledLocal and pointRests hold this ant, read once instead of per neighbour pair. */
  readonly local: boolean; readonly rest: boolean;
  readonly cx: number; readonly cy: number;
  // Built once, then read-only. Each point is in the full list and at most one caste list.
  nextFull: Point | undefined; fullCount: number;
  nextKind: Point | undefined; fineBase: number;
}
export interface SoftMetrics {
  antTicks: number; pushedAntTicks: number; increasedNativeDisplacement: number;
  exceededNativeSpeed: number; maxAddedDisplacement: number; maxTotalDisplacement: number;
  maxCorrection: number; neighbourChecks: number;
}
export interface SoftObservation { readonly colonies: readonly SoftMetrics[] }
function area(state: SimState, ant: Ant, mark: Mark | undefined, chains?: PatrolChains): Area | undefined {
  if (state.config.softSeparation === undefined || ant.caste !== 'soldier' || mark === undefined) return undefined;
  const lonePatrol = state.config.patrolLinkTiles !== undefined && mark.verb === 'PATROL'
    && chains?.get(mark.id)?.chain.length === 1;
  if (mark.verb !== 'DEFEND' && mark.verb !== 'ATTACK' && !lonePatrol) return undefined;
  return { x: mark.tileX * SUB + SUB / 2, y: mark.tileY * SUB + SUB / 2,
    radius: mark.verb === 'DEFEND' || lonePatrol ? state.config.countMarks!.defendTiles : state.config.attackRadiusTiles };
}
function contains(p: Vec, target: Area): boolean {
  return withinTiles(Math.floor(p.x / SUB), Math.floor(p.y / SUB), Math.floor(target.x / SUB), Math.floor(target.y / SUB), target.radius);
}
function cappedStep(delta: Vec, maximum: number): Vec {
  const x = delta.x, y = delta.y;
  // The half-cap square sits strictly inside the cap. Keep the original
  // hypot and rounding at the boundary, including every diagonal close to it.
  const half = maximum / 2;
  if (Math.abs(x) < half && Math.abs(y) < half) return { x: Math.trunc(x), y: Math.trunc(y) };
  const length = x === 0 ? Math.abs(y) : y === 0 ? Math.abs(x) : Math.hypot(x, y);
  const scale = length > maximum ? maximum / length : 1;
  return { x: Math.trunc(x * scale), y: Math.trunc(y * scale) };
}
function endpoint(state: SimState, p: Vec, delta: Vec): Vec {
  return { x: Math.max(0, Math.min(state.config.mapWidth * SUB - 1, p.x + delta.x)),
    y: Math.max(0, Math.min(state.config.mapHeight * SUB - 1, p.y + delta.y)) };
}
/** A local order boundary, never a reserved destination or an ant-body veto. */
export function softMarkHeading(state: SimState, ant: Ant, mark: Mark, heading: Vec, chains?: PatrolChains): Vec {
  const target = area(state, ant, mark, chains); if (target === undefined) return heading;
  const inward = direction(target.x - ant.x, target.y - ant.y);
  if (!contains(ant, target)) return inward;
  const next = endpoint(state, ant, velocity(heading, speedPerTick(state.config)));
  return contains(next, target) ? heading : inward;
}
interface CellTables {
  full: (Point | undefined)[]; soldier: (Point | undefined)[]; worker: (Point | undefined)[];
  readonly touched: number[]; readonly fineTouched: number[];
}
const tables: CellTables = { full: [], soldier: [], worker: [], touched: [], fineTouched: [] };
/** The shared cell tables, sized for these cell counts and holding no bucket. */
function cellTables(cells: number, fineCells: number): CellTables {
  if (tables.full.length !== cells) { tables.full = new Array(cells); tables.soldier = new Array(cells); tables.touched.length = 0; }
  if (tables.worker.length !== fineCells) { tables.worker = new Array(fineCells); tables.fineTouched.length = 0; }
  for (const key of tables.touched) { tables.full[key] = undefined; tables.soldier[key] = undefined; }
  for (const key of tables.fineTouched) tables.worker[key] = undefined;
  tables.touched.length = 0; tables.fineTouched.length = 0;
  return tables;
}
/** Jacobi update: all ants read one immutable local snapshot, then move together.
 * No ant is a solid obstacle. Current settled guards hold their posts; other
 * pushes are constrained only by static terrain and the ant's own mark area.
 */
/** origins: each ant's origin by id, or by its place in state.ants. */
export function applySoftSeparation(state: SimState, origins: ReadonlyMap<number, Vec> | readonly Vec[], settledGuards: ReadonlySet<number> = new Set(), chains?: PatrolChains, pointRests: ReadonlyMap<number, Vec> = new Map(), settledLocal: ReadonlySet<number> = new Set(), observe = true,
  /** Every ant reached its current position from its origin by a step that passed the land test this tick. */
  nativeChecked = false): SoftObservation {
  const rules = state.config.softSeparation!;
  // Each ant's own point, origin and result are held by its place in state.ants (ids are unique), not looked up by id.
  const ants = state.ants;
  const originOf: readonly Vec[] = origins instanceof Map ? ants.map(a => origins.get(a.id)!) : origins as readonly Vec[];
  const cell = Math.max(rules.radius, rules.soldierRadius ?? rules.radius);
  // Cache the full-cell coordinates on the snapshot for bucketing, queries and neighbour ordering.
  // Check id order as we take the snapshot, avoiding another pass over the points.
  const own: Point[] = [];
  const hasLocal = settledLocal.size > 0, hasRests = pointRests.size > 0;
  let ordered = true, previousId = -Infinity;
  for (let i = 0; i < ants.length; i++) {
    const a = ants[i]!, id = a.id, x = a.x, y = a.y;
    if (id < previousId) ordered = false;
    previousId = id;
    own.push({ id, x, y, soldier: a.caste === "soldier", colony: a.colony,
      cx: Math.floor(x / cell), cy: Math.floor(y / cell),
      nextFull: undefined, fullCount: 1, nextKind: undefined, fineBase: 0,
      local: hasLocal && settledLocal.has(id), rest: hasRests && pointRests.has(id) });
  }
  const points = ordered ? own : own.slice().sort((a, b) => a.id - b.id);
  // One number per cell: on-map cells and their neighbours, -1 up to one past the last row or column, are distinct.
  const stride = Math.floor((state.config.mapHeight * SUB - 1) / cell) + 3;
  // A worker's neighbours inside rules.radius are found from cells that wide; soldiers, whose reach can be
  // the larger radius, from the full cells. Both keep every bucket in id order, as buckets does.
  const fineCell = rules.radius, fineStride = Math.floor((state.config.mapHeight * SUB - 1) / fineCell) + 3;
  // Both cell kinds are arrays indexed by that number.
  const cells = (Math.floor((state.config.mapWidth * SUB - 1) / cell) + 3) * stride;
  // The cell tables are kept between calls and emptied of the last call's cells first, so they hold exactly this call's buckets.
  const fineCells = fineCell > 0 ? (Math.floor((state.config.mapWidth * SUB - 1) / fineCell) + 3) * fineStride : 0;
  const scratch = cellTables(cells, fineCells);
  // One bit per full-cell column, wrapping every 32 columns. Collisions only cause extra scans.
  const soldierRows: number[] = [];
  const buckets = scratch.full, soldierBuckets = scratch.soldier, workerBuckets = scratch.worker, touched = scratch.touched, fineTouched = scratch.fineTouched;
  // Prepend in reverse id order: identical scan order, without allocating arrays per occupied cell.
  // The full list's head carries its length for neighbour metrics.
  for (let j = points.length - 1; j >= 0; j--) {
    const p = points[j]!;
    const key = (p.cx + 1) * stride + p.cy + 1;
    p.nextFull = buckets[key];
    if (p.nextFull === undefined) touched.push(key);
    else p.fullCount = p.nextFull.fullCount + 1;
    buckets[key] = p;
    if (!(fineCell > 0)) continue;
    if (p.soldier) {
      p.nextKind = soldierBuckets[key];
      soldierBuckets[key] = p;
      if (p.nextKind === undefined) {
        const x = p.cx, y = p.cy + 1;
        const mask = (1 << (x - 1)) | (1 << x) | (1 << (x + 1));
        for (let r = y - 1; r <= y + 1; r++) soldierRows[r] = (soldierRows[r] ?? 0) | mask;
      }
      continue;
    }
    // Cache the upper-left key of the worker's 3x3 scan while bucketing.
    p.fineBase = Math.floor(p.x / fineCell) * fineStride + Math.floor(p.y / fineCell);
    const at = p.fineBase + fineStride + 1;
    p.nextKind = workerBuckets[at];
    if (p.nextKind === undefined) fineTouched.push(at);
    workerBuckets[at] = p;
  }
  // Keys are x-major; retain the original y-then-x visit order.
  const fineOffsets = [0, fineStride, 2 * fineStride, 1, fineStride + 1, 2 * fineStride + 1, 2, fineStride + 2, 2 * fineStride + 2];
  // Keep the worker's neighbours in parallel columns, in full-cell and then id order.
  const nearOrder: number[] = [], nearOther: Point[] = [], nearR: number[] = [];
  let nearCount = 0;
  const nearRadius = rules.radius, wideRadius = rules.soldierRadius ?? rules.radius, restPass = rules.restPass === true;
  const nearReach = (nearRadius + 1) * (nearRadius + 1), wideReach = (wideRadius + 1) * (wideRadius + 1);
  const maxReach = Math.max(nearReach, wideReach);
  const marks = new Map(state.marks.map(m => [m.id, m]));
  const next: Vec[] = new Array(ants.length);
  const colonies = state.colonies.map((): SoftMetrics => ({ antTicks: 0, pushedAntTicks: 0,
    increasedNativeDisplacement: 0, exceededNativeSpeed: 0, maxAddedDisplacement: 0,
    maxTotalDisplacement: 0, maxCorrection: 0, neighbourChecks: 0 }));
  for (let i = 0; i < ants.length; i++) {
    const ant = ants[i]!, p = own[i]!, metrics = colonies[ant.colony]!;
    const cx = p.cx, cy = p.cy;
    const fixedPost = !p.rest && settledGuards.size > 0 && settledGuards.has(ant.id);
    // A fixed post contributes normally to every other ant's snapshot, but
    // its own force is discarded. Retain the full-grid check count below.
    const skipForce = fixedPost && !observe;
    let fx = 0, fy = 0, count = 0;
    if (!p.rest && fineCell > 0 && !p.soldier) {
      // The same neighbours in the same order as the full scan below: each one in reach is ordered by
      // its full cell's place in that scan, then by id, before its push is added.
      if (observe) {
        let checks = -1;
        for (let y = cy - 1; y <= cy + 1; y++) for (let x = cx - 1; x <= cx + 1; x++) checks += buckets[(x + 1) * stride + y + 1]?.fullCount ?? 0;
        metrics.neighbourChecks += checks;
      }
      nearCount = 0;
      const soldierReach = p.local ? nearReach : maxReach;
      if (((soldierRows[cy + 1] ?? 0) & (1 << cx)) !== 0)
      for (let y = cy - 1; y <= cy + 1; y++) for (let x = cx - 1; x <= cx + 1; x++) {
        for (let other = soldierBuckets[(x + 1) * stride + y + 1]; other !== undefined; other = other.nextKind) {
          const dx = p.x - other.x, dy = p.y - other.y;
          // Reject pairs outside both radii before checking the soldier's status.
          const squared = dx * dx + dy * dy;
          if (squared > soldierReach) continue;
          const small = p.local || (p.colony === other.colony && (other.local || (restPass && other.rest)));
          if (squared > (small ? nearReach : wideReach)) continue;
          const radius = small ? nearRadius : wideRadius;
          nearOrder[nearCount] = ((y - cy + 1) * 3 + x - cx + 1) * 2 ** 32 + other.id; nearOther[nearCount] = other;
          nearR[nearCount++] = radius;
        }
      }
      const base = p.fineBase;
      for (let c = 0; c < fineOffsets.length; c++) {
        for (let other = workerBuckets[base + fineOffsets[c]!]; other !== undefined; other = other.nextKind) {
          // own and the buckets hold the same point objects, one per ant.
          if (other === p) continue;
          const dx = p.x - other.x, dy = p.y - other.y;
          if (dx * dx + dy * dy > nearReach) continue;
          const at = (other.cy - cy + 1) * 3 + other.cx - cx + 1;
          nearOrder[nearCount] = at * 2 ** 32 + other.id; nearOther[nearCount] = other;
          nearR[nearCount++] = nearRadius;
        }
      }
      // Most runs are already ordered within a bucket. Move only inverted entries,
      // so the force loop can read consecutive pairs without a permutation table.
      for (let k = 1; k < nearCount; k++) {
        const key = nearOrder[k]!;
        if (nearOrder[k - 1]! <= key) continue;
        const other = nearOther[k]!, radius = nearR[k]!;
        let j = k;
        do {
          nearOrder[j] = nearOrder[j - 1]!;
          nearOther[j] = nearOther[j - 1]!;
          nearR[j] = nearR[j - 1]!;
          j--;
        } while (j > 0 && nearOrder[j - 1]! > key);
        nearOrder[j] = key; nearOther[j] = other; nearR[j] = radius;
      }
      for (let k = 0; k < nearCount; k++) {
        const other = nearOther[k]!, radius = nearR[k]!;
        // Points are snapshots: recompute the differences rather than storing three more columns.
        const dx = p.x - other.x, dy = p.y - other.y;
        const d = dx === 0 ? Math.abs(dy) : dy === 0 ? Math.abs(dx) : Math.hypot(dx, dy);
        if (d > radius) continue;
        count++;
        if (d === 0) {
          const sign = p.id < other.id ? -1 : 1;
          const lo = Math.min(p.id, other.id), hi = Math.max(p.id, other.id);
          const parity = (Math.imul(lo ^ 0x9e3779b9, hi | 1) >>> 0) & 1 ? 1 : -1;
          fx += sign * Math.SQRT1_2; fy += sign * parity * Math.SQRT1_2;
        } else {
          const weight = Math.max(rules.epsilon, radius - d) / radius;
          fx += weight * dx / d; fy += weight * dy / d;
        }
      }
    } else if (!p.rest) {
      // A soldier's radius is independent of its neighbour. Even for workers
      // the primary distance bound can be applied before testing the pair.
      const fixedWide = p.soldier && !p.local;
      const variable = !p.soldier && !p.local;
      const reach = variable ? maxReach : fixedWide ? wideReach : nearReach;
      for (let y = cy - 1; y <= cy + 1; y++) for (let x = cx - 1; x <= cx + 1; x++) {
      const bucket = buckets[(x + 1) * stride + y + 1]; if (bucket === undefined) continue;
      // Only the centre bucket contains self.
      metrics.neighbourChecks += bucket.fullCount - (x === cx && y === cy ? 1 : 0);
      if (skipForce) continue;
      for (let other: Point | undefined = bucket; other !== undefined; other = other.nextFull) {
        if (other === p) continue;
        const dx = p.x - other.x, dy = p.y - other.y;
        const squared = dx * dx + dy * dy;
        if (squared > reach) continue;
        // A settled local guard, and a same-colony worker meeting one, use the small radius:
        // guards stop shoving each other and carriers can still reach the nest.
        // So does a worker meeting its own colony's point-resting soldier, so the fixed rest
        // does not hold a passing forager at the soldier-radius edge.
        let radius = fixedWide ? wideRadius : nearRadius;
        if (variable) {
          const wide = other.soldier && !(p.colony === other.colony && (other.local || (restPass && other.rest)));
          if (squared > (wide ? wideReach : nearReach)) continue;
          radius = wide ? wideRadius : nearRadius;
        }
        const d = dx === 0 ? Math.abs(dy) : dy === 0 ? Math.abs(dx) : Math.hypot(dx, dy);
        if (d > radius) continue;
        count++;
        if (d === 0) {
          const sign = p.id < other.id ? -1 : 1;
          const lo = Math.min(p.id, other.id), hi = Math.max(p.id, other.id);
          const parity = (Math.imul(lo ^ 0x9e3779b9, hi | 1) >>> 0) & 1 ? 1 : -1;
          fx += sign * Math.SQRT1_2; fy += sign * parity * Math.SQRT1_2;
        } else {
          const weight = Math.max(rules.epsilon, radius - d) / radius;
          fx += weight * dx / d; fy += weight * dy / d;
        }
      }
    }
    }
    const origin = originOf[i]!;
    if (skipForce) { next[i] = origin; continue; }
    const scale = count === 0 ? 0 : rules.strength / count;
    // A guard still contributes to the snapshot and check counts, but its step
    // is discarded and its origin cannot cross a target boundary.
    let candidate = origin;
    if (!fixedPost) {
      const combined = cappedStep({ x: p.x - origin.x + fx * scale, y: p.y - origin.y + fy * scale }, p.rest ? Math.min(rules.maxStep, speedPerTick(state.config)) : rules.maxStep);
      candidate = endpoint(state, origin, combined);
    }
    const target = p.rest || fixedPost || !p.soldier ? undefined : area(state, ant, ant.claim === undefined ? undefined : marks.get(ant.claim), chains);
    if (target !== undefined && contains(origin, target) && !contains(candidate, target)) {
      const inward = cappedStep(velocity(direction(target.x - origin.x, target.y - origin.y), rules.maxStep), rules.maxStep);
      candidate = endpoint(state, origin, inward);
      if (!contains(candidate, target)) candidate = origin;
    }
    // An unpushed ant keeps its own step, which already passed this test (or stayed at its origin, the fallback).
    if (!(nativeChecked && candidate.x === p.x && candidate.y === p.y) &&
        !segmentOnLand(state.config, state.terrain, origin.x, origin.y, candidate.x, candidate.y)) candidate = origin;
    if ((candidate.x - origin.x) ** 2 + (candidate.y - origin.y) ** 2 > rules.maxStep ** 2) throw new Error('Combined soft step exceeded cap');
    next[i] = candidate;
    // Metrics only: the tick's own call does not read them.
    if (!observe) continue;
    const native = Math.hypot(p.x - origin.x, p.y - origin.y);
    const total = Math.hypot(candidate.x - origin.x, candidate.y - origin.y);
    const correction = Math.hypot(candidate.x - p.x, candidate.y - p.y);
    metrics.antTicks++;
    if (correction > 0) metrics.pushedAntTicks++;
    if (total > native + 1e-9) metrics.increasedNativeDisplacement++;
    if (total > speedPerTick(state.config) + 1) metrics.exceededNativeSpeed++;
    metrics.maxAddedDisplacement = Math.max(metrics.maxAddedDisplacement, total - native);
    metrics.maxTotalDisplacement = Math.max(metrics.maxTotalDisplacement, total);
    metrics.maxCorrection = Math.max(metrics.maxCorrection, correction);
  }
  for (let i = 0; i < ants.length; i++) {
    const ant = ants[i]!, p = next[i]!, origin = originOf[i]!;
    ant.x = p.x; ant.y = p.y; ant.vx = p.x - origin.x; ant.vy = p.y - origin.y;
  }
  return { colonies };
}
