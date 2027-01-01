import { markTicksLeft } from "./marks.js";
import { damagePerTick, SUB } from "./config.js";
import { withinTiles } from "./geometry.js";
import { gridScaleOf } from "./gridScale.js";
import { activeQueens, clearLostQueenSpawn, forEachNear, gridBuckets, noEnemyNear, tileIndex, type Grid } from "./map.js";
import type { Ant, ColonyId, Mark, QueenState, SimEvent, SimState } from "./types.js";

/** Last-hit credit: each dying ant (by id) or queen, and the colony credited with it. */
type KillCredit = Map<number | QueenState, ColonyId>;

/**
 * The one kill-credit rule: the hit that takes the target's HP to zero or below,
 * in the order damage is resolved (ant hits by ant, then queen bites or strikes by colony and queen), credits the
 * hitter's colony. Later hits that tick credit nothing, and a kill is never split.
 */
function creditLastHit(credit: KillCredit, target: number | QueenState, hp: number, dealtBefore: number, hit: number, colony: ColonyId): void {
  if (dealtBefore < hp && dealtBefore + hit >= hp) credit.set(target, colony);
}

function creditKill(state: SimState, credit: KillCredit, target: number | QueenState): void {
  const killer = credit.get(target);
  if (killer === undefined) return;
  const colony = state.colonies[killer]!;
  // Keep the existing total-kills step: four-colony credit, two-colony opposing ant deaths.
  if (state.colonies.length > 2) colony.kills = (colony.kills ?? 0) + 1;
  if (state.config.queenKillsFirst === true && typeof target !== "number") colony.queenKills = (colony.queenKills ?? 0) + 1;
}

/** Telemetry only: null is a queen, which wins equal-damage ties against ants. */
interface DamageSource {
  readonly damage: number;
  readonly ant: Ant | null;
}

function recordSource(sources: Map<number, DamageSource>, targetId: number, damage: number, ant: Ant | null): void {
  const previous = sources.get(targetId);
  if (previous === undefined || damage > previous.damage || (damage === previous.damage &&
    (ant === null || (previous.ant !== null && ant.id < previous.ant.id)))) {
    sources.set(targetId, { damage, ant });
  }
}

function claimedMark(marks: ReadonlyMap<number, Mark>, ant: Ant): Mark | undefined {
  const mark = ant.squad === null && ant.claim !== undefined ? marks.get(ant.claim) : undefined;
  return mark?.colony === ant.colony ? mark : undefined;
}

/**
 * The enemy in reach this ant hits: lowest HP, then lowest id. The air is a separate fight: an airborne
 * flyer picks only airborne enemies, and a ground ant only ground ones.
 */
function pickTarget(state: SimState, grid: Grid, ant: Ant, airborne: boolean, tx: number, ty: number, r: number, groundPicks?: Map<number, Ant | null>): Ant | null {
  const dense = gridBuckets(grid);
  if (dense !== undefined) {
    // The same tiles as forEachNear; the lowest (HP, id) does not depend on the order they are read in.
    const { mapWidth, mapHeight } = state.config;
    const x0 = Math.max(0, tx - r), x1 = Math.min(mapWidth - 1, tx + r), y1 = Math.min(mapHeight - 1, ty + r);
    let best: Ant | null = null;
    for (let y = Math.max(0, ty - r); y <= y1; y += 1) {
      const row = y * mapWidth;
      for (let x = x0; x <= x1; x += 1) {
        const bucket = dense[row + x];
        if (bucket === undefined) continue;
        // Overlapping neighborhoods often scan the same stack. Cache only
        // crowded ground queries where avoiding a rescan pays for the lookup.
        if (bucket.length >= 8 && !airborne && groundPicks !== undefined) {
          const key = (row + x) * 4 + ant.colony;
          let pick = groundPicks.get(key);
          if (pick === undefined) {
            pick = null;
            for (let i = 0; i < bucket.length; i += 1) {
              const other = bucket[i]!;
              if (other.colony === ant.colony || other.air !== undefined) continue;
              if (pick === null || other.hp < pick.hp || (other.hp === pick.hp && other.id < pick.id)) pick = other;
            }
            groundPicks.set(key, pick);
          }
          if (pick !== null && (best === null || pick.hp < best.hp || (pick.hp === best.hp && pick.id < best.id))) best = pick;
          continue;
        }
        for (let i = 0; i < bucket.length; i += 1) {
          const other = bucket[i]!;
          if (other.colony === ant.colony || (other.air !== undefined) !== airborne) continue;
          if (best === null || other.hp < best.hp || (other.hp === best.hp && other.id < best.id)) best = other;
        }
      }
    }
    return best;
  }
  let target: Ant | null = null;
  forEachNear(state, grid, tx, ty, r, (other) => {
    if (other.colony === ant.colony || (other.air !== undefined) !== airborne) return;
    if (target === null || other.hp < target.hp || (other.hp === target.hp && other.id < target.id)) {
      target = other;
    }
  });
  return target;
}

/**
 * Attrition combat. After the grace period every ant deals one tick of
 * damage to one adjacent enemy, x bonus on its own colony's territory. All damage
 * lands together, then the dead are removed and each leaves corpse food.
 * The air is a separate fight: an airborne flyer bites only an airborne enemy
 * flyer in the same reach, and no ground ant or queen reaches it. A landed flyer
 * fights as a ground ant.
 */
export function resolveCombat(state: SimState, grid: Grid, tick: number, events: SimEvent[]): void {
  const { config } = state;
  if (tick < config.combatGraceTicks) {
    for (const ant of state.ants) ant.lastTargetId = -1;
    return;
  }
  const worker = damagePerTick(config);
  // A soldier hits harder; the defender bonus applies on top.
  const soldier = config.castes === undefined ? worker : Math.trunc((worker * config.castes.soldierDamagePermille) / 1000);
  // A flyer deals its own damage, on the ground and in the air.
  const flyer = config.flyers === undefined ? worker : Math.trunc(config.flyers.damagePerSecond / config.ticksPerSecond);
  const bonusOf = (hit: number): number => Math.trunc((hit * config.defenderBonusPermille) / 1000);
  const workerBonus = bonusOf(worker);
  const soldierBonus = bonusOf(soldier);
  const flyerBonus = bonusOf(flyer);
  const baseHit = (ant: Ant): number => ant.flyer === true ? flyer : ant.caste === "soldier" ? soldier : worker;
  const ownGroundHit = (ant: Ant): number => ant.flyer === true ? flyerBonus : ant.caste === "soldier" ? soldierBonus : workerBonus;
  const damage = new Map<number, number>();
  const queenDamage = new Map<QueenState, number>();
  // Spectators only: the ants biting each queen this tick, by queen, reported with her own bite.
  const queenBiters = new Map<QueenState, number[]>();
  // Do not track damage sources in historical rules or when there is no live count mark.
  const marks = config.countMarks?.combatTotals ? new Map(state.marks
    .filter(mark => mark.verb !== undefined && mark.count !== undefined && mark.laidTick <= tick && markTicksLeft(config, mark, tick) > 0)
    .map(mark => [mark.id, mark])) : undefined;
  const sources = marks !== undefined && marks.size > 0 ? new Map<number, DamageSource>() : undefined;
  // Two-colony queen-first matches need last-hit credit too, but keep their total kills as opposing ant deaths.
  const credit: KillCredit | undefined = state.colonies.length > 2 || config.queenKillsFirst === true ? new Map() : undefined;
  // Ants of one colony on one tile have the same adjacent enemies, and no HP changes until all have chosen;
  // likewise its airborne flyers, which pick from the air alone. The key leaves room for four colonies per tile.
  const targets = new Map<number, Ant | null>(), airTargets = new Map<number, Ant | null>(), width = config.mapWidth, reach = gridScaleOf(config);
  const groundPicks = new Map<number, Ant | null>();
  const queenColumns = config.queenHp !== undefined && tick >= config.queenHp.shieldTicks
    ? queenReachColumns(state, reach) : undefined;
  for (const ant of state.ants) {
    // Rules 25 carriers deliver instead of biting, even under a squad or mark.
    if (ant.carrying) {
      ant.lastTargetId = -1;
      continue;
    }
    const tx = Math.floor(ant.x / SUB);
    const ty = Math.floor(ant.y / SUB);
    const flying = ant.air !== undefined;
    let target: Ant | null = null;
    // The grid can rule out empty fights without adding every peaceful tile to the cache.
    if (!noEnemyNear(state, grid, ant.colony, tx, ty, reach)) {
      const key = (ty * width + tx) * 4 + ant.colony;
      const picks = flying ? airTargets : targets;
      const cached = picks.get(key);
      if (cached === undefined) { target = pickTarget(state, grid, ant, flying, tx, ty, reach, groundPicks); picks.set(key, target); }
      else target = cached;
    }
    if (target === null) {
      ant.lastTargetId = -1;
      // With no enemy ant in reach, a ground ant bites an adjacent enemy queen,
      // at its per-tick damage with no territory bonus, and never before the shield ends.
      if (!flying && config.queenHp !== undefined && tick >= config.queenHp.shieldTicks && queenColumns?.[tx] !== 0) {
        const queen = adjacentEnemyQueen(state, ant);
        if (queen !== null) {
          const bite = baseHit(ant), dealt = queenDamage.get(queen) ?? 0;
          if (credit !== undefined) creditLastHit(credit, queen, queen.hp ?? config.queenHp.hp, dealt, bite, ant.colony);
          queenDamage.set(queen, dealt + bite);
          const biters = queenBiters.get(queen);
          if (biters === undefined) queenBiters.set(queen, [ant.id]); else biters.push(ant.id);
        }
      }
      continue;
    }
    // The own-ground bonus goes by the tile beneath, in the air as on the ground.
    const onOwn = state.owner[tileIndex(config, tx, ty)] === ant.colony;
    if (onOwn) state.stats.bonusHits[ant.colony] += 1;
    const hit = onOwn ? ownGroundHit(ant) : baseHit(ant);
    const dealt = damage.get(target.id) ?? 0;
    if (credit !== undefined) creditLastHit(credit, target.id, target.hp, dealt, hit, ant.colony);
    damage.set(target.id, dealt + hit);
    if (sources !== undefined) recordSource(sources, target.id, hit, ant);
    if (ant.lastTargetId !== target.id) {
      state.stats.fights += 1;
      events.push({ type: "fight", tick, antId: ant.id, targetId: target.id, colony: ant.colony, tileX: tx, tileY: ty, ...(flying ? { air: true as const } : {}) });
    }
    ant.lastTargetId = target.id;
  }
  if (config.queenHp !== undefined) resolveQueens(state, grid, tick, events, damage, queenDamage, queenBiters, sources, credit);
  if (damage.size === 0) return;
  const survivors: Ant[] = [];
  for (const ant of state.ants) {
    ant.hp -= damage.get(ant.id) ?? 0;
    if (ant.hp > 0) {
      survivors.push(ant);
      continue;
    }
    const tx = Math.floor(ant.x / SUB);
    const ty = Math.floor(ant.y / SUB);
    const i = tileIndex(config, tx, ty);
    state.food[i] += config.corpseFood;
    state.stats.deaths[ant.colony] += 1;
    if (credit !== undefined) creditKill(state, credit, ant.id);
    if (sources !== undefined && marks !== undefined) {
      const lost = claimedMark(marks, ant);
      if (lost !== undefined) lost.antsLost = (lost.antsLost ?? 0) + 1;
      const killer = sources.get(ant.id)?.ant;
      const credited = killer == null ? undefined : claimedMark(marks, killer);
      if (credited !== undefined) credited.enemiesKilled = (credited.enemiesKilled ?? 0) + 1;
    }
    events.push({ type: "death", tick, antId: ant.id, colony: ant.colony, tileX: tx, tileY: ty });
  }
  state.ants = survivors;
}

/** A queen cannot be in reach outside these columns. Leave legacy queen lookup untouched. */
function queenReachColumns(state: SimState, reach: number): Uint8Array | undefined {
  const columns = new Uint8Array(state.config.mapWidth);
  for (const colony of state.colonies) {
    if (colony.queens == null) return undefined;
    for (const queen of colony.queens) {
      if (queen.lostTick !== null) continue;
      const x = Math.floor(queen.queenX / SUB);
      if (!Number.isFinite(x)) return undefined;
      columns.fill(1, Math.max(0, x - reach), Math.max(0, x + reach + 1));
    }
  }
  return columns;
}

/** The live enemy queen whose tile is within one tile of this ant's (lowest HP, then colony, then id), or null. */
export function adjacentEnemyQueen(state: SimState, ant: Ant): QueenState | null {
  const tx = Math.floor(ant.x / SUB);
  const ty = Math.floor(ant.y / SUB);
  let best: QueenState | null = null;
  const reach = gridScaleOf(state.config);
  // Every other colony, in colony order, so an equal-HP queen of a lower colony stays ahead.
  for (const enemy of state.colonies) {
    if (enemy.id === ant.colony) continue;
    let colonyBest: QueenState | null = null;
    // The live queens in activeQueens order, read in place rather than through a filtered copy.
    for (const q of enemy.queens ?? activeQueens(enemy)) {
      if (q.lostTick !== null) continue;
      if (Math.abs(Math.floor(q.queenX / SUB) - tx) > reach || Math.abs(Math.floor(q.queenY / SUB) - ty) > reach) continue;
      if (colonyBest === null || (q.hp ?? 0) < (colonyBest.hp ?? 0) || ((q.hp ?? 0) === (colonyBest.hp ?? 0) && q.id < colonyBest.id)) colonyBest = q;
    }
    if (colonyBest !== null && (best === null || (colonyBest.hp ?? 0) < (best.hp ?? 0))) best = colonyBest;
  }
  return best;
}

/**
 * Queens with HP, after the combat grace. Each live queen bites the adjacent enemy ant
 * with the lowest HP (lowest id on ties) for biteDamage once every
 * biteIntervalTicks; her bite lands with the ants' damage. Bites on her land,
 * and at zero HP she is lost. While no enemy is within regenClearTiles she
 * regains regenHp each regenIntervalTicks, up to her full HP. Airborne flyers
 * are neither bitten nor counted as near.
 */
function resolveQueens(state: SimState, grid: Grid, tick: number, events: SimEvent[], damage: Map<number, number>, queenDamage: ReadonlyMap<QueenState, number>, queenBiters: ReadonlyMap<QueenState, number[]>, sources?: Map<number, DamageSource>, credit?: KillCredit): void {
  const rules = state.config.queenHp!;
  for (const colony of state.colonies) {
    for (const q of activeQueens(colony)) {
      const qx = Math.floor(q.queenX / SUB);
      const qy = Math.floor(q.queenY / SUB);
      const before = q.hp ?? rules.hp;
      let bitten: number | null = null;
      const perTick = "damagePerSecond" in rules ? Math.trunc(rules.damagePerSecond / state.config.ticksPerSecond) : undefined;
      if (!("biteDamage" in rules) || tick - (q.lastBiteTick ?? -rules.biteIntervalTicks) >= rules.biteIntervalTicks) {
        let target: Ant | null = null;
        forEachNear(state, grid, qx, qy, gridScaleOf(state.config), (other) => {
          if (other.colony === colony.id || other.air !== undefined) return;
          if (target === null || other.hp < target.hp || (other.hp === target.hp && other.id < target.id)) target = other;
        });
        if (target !== null) {
          const hit: Ant = target;
          const amount = "biteDamage" in rules ? rules.biteDamage : perTick!;
          if (credit !== undefined) creditLastHit(credit, hit.id, hit.hp, damage.get(hit.id) ?? 0, amount, colony.id);
          damage.set(hit.id, (damage.get(hit.id) ?? 0) + amount);
          if (sources !== undefined) recordSource(sources, hit.id, amount, null);
          if ("biteDamage" in rules) q.lastBiteTick = tick;
          bitten = hit.id;
        }
      }
      const biters = queenBiters.get(q);
      if (biters !== undefined || bitten !== null) {
        events.push({ type: "queen_bites", tick, colony: colony.id, queenId: q.id, tileX: qx, tileY: qy,
          biters: biters === undefined ? [] : biters.sort((a, b) => a - b), targetId: bitten });
      }
      let hp = before - (queenDamage.get(q) ?? 0);
      let enemyNear = false;
      // An airborne enemy flyer does not stop her recovering.
      forEachNear(state, grid, qx, qy, rules.regenClearTiles, (other) => {
        if (other.colony !== colony.id && other.air === undefined && withinTiles(qx, qy, Math.floor(other.x / SUB), Math.floor(other.y / SUB), rules.regenClearTiles)) enemyNear = true;
      });
      if (enemyNear || hp >= rules.hp) q.regenFromTick = tick;
      else if (tick - (q.regenFromTick ?? tick) >= rules.regenIntervalTicks) {
        hp = Math.min(rules.hp, hp + rules.regenHp);
        q.regenFromTick = tick;
      }
      if (hp === before) continue;
      q.hp = Math.max(0, hp);
      events.push({ type: "queen_hp", tick, colony: colony.id, queenId: q.id, hp: q.hp, tileX: qx, tileY: qy });
      if (q.hp === 0) {
        q.lostTick = tick;
        if (credit !== undefined) creditKill(state, credit, q);
        events.push({ type: "queen_lost", tick, colony: colony.id, queenId: q.id, tileX: qx, tileY: qy });
        clearLostQueenSpawn(state, colony.id, q);
      }
    }
  }
}
