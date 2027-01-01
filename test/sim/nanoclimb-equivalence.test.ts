import { describe, expect, it } from "vitest";
import { adjacentEnemyQueen, resolveCombat } from "../../src/sim/combat.js";
import { SUB, rulesConfig, speedPerTick, type SimConfig } from "../../src/sim/config.js";
import type { Vec } from "../../src/sim/geometry.js";
import { gridScaleOf, newMatchConfig } from "../../src/sim/gridScale.js";
import { buildGrid, cloneState, createMatch, newAnt } from "../../src/sim/map.js";
import { quadrantMapConfig } from "../../src/sim/quadrantMaps.js";
import { applySoftSeparation } from "../../src/sim/softSeparation.js";
import { updateTerritory } from "../../src/sim/territory.js";
import type { Ant, SimEvent, SimState } from "../../src/sim/types.js";
import { emptyMatch } from "./fixtures.js";

// The crowded-match shortcuts must choose exactly what the plain rules choose. Each oracle below states its rule
// over every ant, with no grid, cache or early exit.

/** Deterministic LCG: no Math.random, so failures reproduce. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x100000000; };
}

const open: SimConfig = { ...newMatchConfig(rulesConfig("redesign")), startAnts: 0, terrain: undefined, foodLayout: undefined, foodPatches: [] };
const scenes = [["two colonies", 2], ["four colonies", 4]] as const;
const tile = (v: number) => Math.floor(v / SUB);
const reaches = (a: Vec, b: Vec, r: number) => Math.abs(tile(a.x) - tile(b.x)) <= r && Math.abs(tile(a.y) - tile(b.y)) <= r;

/** Ants crowded into a few tiles, so tiles hold large stacks, with exact twins, varied HP and some airborne flyers. */
function crowd(colonies: 2 | 4, seed: number, ants: number, tiles: number): SimState {
  const state: SimState = colonies === 2 ? emptyMatch(0, open) : { ...createMatch(100, quadrantMapConfig("strait")), terrain: undefined };
  expect(state.colonies.length).toBe(colonies);
  const { config } = state, random = lcg(seed);
  state.ants = [];
  state.tick = Math.max(config.combatGraceTicks, config.queenHp!.shieldTicks) + 1;
  const left = Math.floor(config.mapWidth / 2 - tiles / 2) * SUB, top = Math.floor(config.mapHeight / 2 - tiles / 2) * SUB;
  for (let i = 0; i < ants; i++) {
    const colony = Math.floor(random() * colonies) as Ant["colony"], soldier = random() < 0.4;
    const x = left + Math.floor(random() * tiles * SUB), y = top + Math.floor(random() * tiles * SUB);
    const ant = newAnt(config, state.nextAntId++, colony, x, y, soldier ? "soldier" : "worker");
    ant.hp = 1000 + 100 * Math.floor(random() * 30);
    if (!soldier && random() < 0.25) Object.assign(ant, { flyer: true, air: { destX: x, destY: y, hovering: true, released: false } });
    else if (random() < 0.05) ant.carrying = true;
    state.ants.push(ant);
    if (i % 9 === 0) state.ants.push(newAnt(config, state.nextAntId++, colony, x, y, soldier ? "worker" : "soldier"));
  }
  return state;
}

describe.each(scenes)("crowded-match equivalence with %s", (_name, colonies) => {
  it("bites the lowest-HP, lowest-id enemy in reach, on crowded and sparse tiles", () => {
    let bites = 0, stacked = 0;
    for (const [seed, ants, tiles] of [[11, 500, 4], [12, 1200, 9], [13, 500, 30]] as const) {
      const state = crowd(colonies, seed, ants, tiles), reach = gridScaleOf(state.config);
      const want = new Map(state.ants.map((ant) => {
        const enemies = ant.carrying ? [] : state.ants.filter((other) => other.colony !== ant.colony &&
          (other.air === undefined) === (ant.air === undefined) && reaches(ant, other, reach));
        enemies.sort((a, b) => a.hp - b.hp || a.id - b.id);
        return [ant.id, enemies[0]?.id ?? -1];
      }));
      const perTile = new Map<number, number>();
      for (const ant of state.ants) { const at = tile(ant.y) * state.config.mapWidth + tile(ant.x); perTile.set(at, (perTile.get(at) ?? 0) + 1); }
      stacked += [...perTile.values()].filter((n) => n >= 8).length;
      const events: SimEvent[] = [], before = [...state.ants];
      resolveCombat(state, buildGrid(state), state.tick, events);
      expect(new Map(before.map((ant) => [ant.id, ant.lastTargetId]))).toEqual(want);
      const fights = events.flatMap((e) => (e.type === "fight" ? [[e.antId, e.targetId]] : []));
      expect(fights).toEqual(before.filter((ant) => want.get(ant.id) !== -1).map((ant) => [ant.id, want.get(ant.id)]));
      bites += fights.length;
    }
    expect(bites).toBeGreaterThan(500);
    expect(stacked).toBeGreaterThan(20);
  });

  it("bites a queen from every tile in reach and from none beyond it", () => {
    const base = crowd(colonies, 0, 0, 1), reach = gridScaleOf(base.config);
    let bitten = 0;
    for (const { id, queens } of base.colonies) for (const queen of queens!) {
      for (let dx = -reach - 2; dx <= reach + 2; dx++) for (const dy of [-reach - 1, -reach, 0, reach, reach + 1]) {
        const state = cloneState(base), x = queen.queenX + dx * SUB, y = queen.queenY + dy * SUB;
        if (x < 0 || y < 0 || x >= state.config.mapWidth * SUB || y >= state.config.mapHeight * SUB) continue;
        const ant = newAnt(state.config, state.nextAntId++, ((id + 1) % colonies) as Ant["colony"], x, y, "soldier");
        state.ants.push(ant);
        const near = Math.abs(dx) <= reach && Math.abs(dy) <= reach;
        expect(adjacentEnemyQueen(state, ant)?.id).toBe(near ? queen.id : undefined);
        const events: SimEvent[] = [];
        resolveCombat(state, buildGrid(state), state.tick, events);
        const biters = events.flatMap((e) => (e.type === "queen_bites" && e.colony === id ? e.biters : []));
        expect(biters).toEqual(near ? [ant.id] : []);
        bitten += biters.length;
      }
    }
    expect(bitten).toBeGreaterThan(10);
  });

  it("claims, locks and refreshes each cell as its ants alone decide", () => {
    let locks = 0, claims = 0;
    for (const [seed, ants, tiles] of [[21, 300, 30], [22, 200, 60], [23, 120, 12]] as const) {
      const state = crowd(colonies, seed, ants, tiles), { config, tick } = state, scale = gridScaleOf(config), random = lcg(seed);
      for (let i = 0; i < state.owner.length; i++) {
        state.owner[i] = (Math.floor(random() * (colonies + 1)) - 1) as SimState["owner"][number];
        state.lastVisit[i] = tick - Math.floor(random() * 2 * config.territoryDecayTicks);
      }
      const owner = Array.from(state.owner), lastVisit = Array.from(state.lastVisit), stats = state.stats.ownerChanges;
      const ground = state.ants.filter((ant) => ant.air === undefined);
      let changes = 0;
      for (let y = 0; y < config.mapHeight; y++) for (let x = 0; x < config.mapWidth; x++) {
        const at = y * config.mapWidth + x, cell = (v: number) => Math.floor(v / scale);
        const here = ground.filter((ant) => cell(tile(ant.x)) === cell(x) && cell(tile(ant.y)) === cell(y));
        if (here.length === 0) { if (owner[at] !== -1 && tick - lastVisit[at]! >= config.territoryDecayTicks) owner[at] = -1; continue; }
        if (here.some((ant) => ground.some((other) => other.colony !== ant.colony && reaches(ant, other, scale)))) {
          if (here.some((ant) => ant.colony === owner[at])) lastVisit[at] = tick;
          locks++;
          continue;
        }
        if (owner[at] !== -1 && owner[at] !== here[0]!.colony) changes++;
        owner[at] = here[0]!.colony; lastVisit[at] = tick;
        claims++;
      }
      updateTerritory(state, undefined, tick);
      expect(Array.from(state.owner)).toEqual(owner);
      expect(Array.from(state.lastVisit)).toEqual(lastVisit);
      expect(state.stats.ownerChanges - stats).toBe(changes);
    }
    expect(locks).toBeGreaterThan(100);
    expect(claims).toBeGreaterThan(100);
  });

  it.each([true, false])("separates a crowd in the same order and by the same steps (metrics %s, any ant order)", (observe) => {
    let pushed = 0;
    for (const [seed, ants, tiles] of [[31, 400, 3], [32, 400, 8], [33, 300, 30]] as const) for (const reversed of [false, true]) {
      const state = crowd(colonies, seed, ants, tiles), random = lcg(seed), rules = state.config.softSeparation!;
      const origins = new Map<number, Vec>(), guards = new Set<number>(), local = new Set<number>(), rests = new Map<number, Vec>();
      for (const ant of state.ants) {
        origins.set(ant.id, { x: ant.x + Math.floor(random() * 41) - 20, y: ant.y + Math.floor(random() * 41) - 20 });
        const role = random();
        if (ant.caste === "soldier" && role < 0.15) { guards.add(ant.id); if (role < 0.1) local.add(ant.id); }
        else if (role > 0.9) rests.set(ant.id, { x: ant.x, y: ant.y });
      }
      if (reversed) state.ants.reverse();

      const wide = rules.soldierRadius ?? rules.radius, cell = Math.max(rules.radius, wide);
      const cap = (x: number, y: number, limit: number): Vec => {
        const length = Math.hypot(x, y), scale = length > limit ? limit / length : 1;
        return { x: Math.trunc(x * scale), y: Math.trunc(y * scale) };
      };
      const inside = (v: number, tilesAcross: number) => Math.max(0, Math.min(tilesAcross * SUB - 1, v));
      const checks = state.colonies.map(() => 0);
      const want = state.ants.map((ant) => {
        const origin = origins.get(ant.id)!, resting = rests.has(ant.id), soldier = ant.caste === "soldier";
        let fx = 0, fy = 0, count = 0;
        if (!resting) {
          const place = (o: Ant) => [Math.floor(o.y / cell) - Math.floor(ant.y / cell), Math.floor(o.x / cell) - Math.floor(ant.x / cell)] as const;
          const near = state.ants.filter((o) => o !== ant && place(o).every((d) => Math.abs(d) <= 1));
          near.sort((a, b) => place(a)[0] - place(b)[0] || place(a)[1] - place(b)[1] || a.id - b.id);
          checks[ant.colony]! += near.length;
          for (const o of near) {
            const small = local.has(ant.id) || (!soldier && ant.colony === o.colony && (local.has(o.id) ||
              (rules.restPass === true && o.caste === "soldier" && rests.has(o.id))));
            const radius = !small && (soldier || o.caste === "soldier") ? wide : rules.radius;
            const dx = ant.x - o.x, dy = ant.y - o.y, d = Math.hypot(dx, dy);
            if (d > radius) continue;
            count++;
            if (d === 0) {
              const sign = ant.id < o.id ? -1 : 1, lo = Math.min(ant.id, o.id), hi = Math.max(ant.id, o.id);
              fx += sign * Math.SQRT1_2;
              fy += sign * ((Math.imul(lo ^ 0x9e3779b9, hi | 1) >>> 0) & 1 ? 1 : -1) * Math.SQRT1_2;
            } else {
              const weight = Math.max(rules.epsilon, radius - d) / radius;
              fx += weight * dx / d; fy += weight * dy / d;
            }
          }
        }
        if (!resting && guards.has(ant.id)) return [ant.id, origin.x, origin.y];
        const scale = count === 0 ? 0 : rules.strength / count;
        const delta = cap(ant.x - origin.x + fx * scale, ant.y - origin.y + fy * scale, resting ? Math.min(rules.maxStep, speedPerTick(state.config)) : rules.maxStep);
        if (count > 0) pushed++;
        return [ant.id, inside(origin.x + delta.x, state.config.mapWidth), inside(origin.y + delta.y, state.config.mapHeight)];
      });
      const seen = applySoftSeparation(state, origins, guards, undefined, rests, local, observe);
      expect(state.ants.map((ant) => [ant.id, ant.x, ant.y])).toEqual(want);
      if (observe) expect(seen.colonies.map((c) => [c.neighbourChecks, c.antTicks]))
        .toEqual(checks.map((n, colony) => [n, state.ants.filter((ant) => ant.colony === colony).length]));
    }
    expect(pushed).toBeGreaterThan(500);
  });
});
