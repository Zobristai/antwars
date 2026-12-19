import { beforeAll, describe, expect, it } from "vitest";
import { squadDirections } from "../../src/sim/agents.js";
import { rulesConfig, SUB } from "../../src/sim/config.js";
import { chebyshev, tileCentre, UNIT, ZERO } from "../../src/sim/geometry.js";
import { newMatchConfig } from "../../src/sim/gridScale.js";
import { colonySight } from "../../src/sim/lineMarks.js";
import { beginLocalGoals, readLocalGoal } from "../../src/sim/localArrival.js";
import { activeQueens, buildGrid, cloneState, createMatch, newAnt } from "../../src/sim/map.js";
import { quadrantMapConfig } from "../../src/sim/quadrantMaps.js";
import { advance, advanceSoftAnts } from "../../src/sim/step.js";
import type { Agent, Caste, SimInput, SimState } from "../../src/sim/types.js";
import { addAnt, emptyMatch } from "./fixtures.js";

describe("squad attack at an enemy queen", () => {
  function setup() {
    const state = emptyMatch(4000, newMatchConfig(rulesConfig("redesign")));
    const queen = activeQueens(state.colonies[0])[0]!;
    const tileX = Math.floor(queen.queenX / SUB), tileY = Math.floor(queen.queenY / SUB);
    const ant = addAnt(state, 1, tileX + 5, tileY, { squad: "raider" });
    const agent: Agent = { id: "raider", colony: 1, joinSeq: 0, modelLabel: null, parentAgentId: null,
      squad: [ant.id], order: { kind: "attack", tileX, tileY }, lastCallTick: state.tick,
      lastCommandTick: state.tick, idle: false, pendingEvents: [] };
    state.agents.push(agent);
    return { state, agent, ant, queen, tileX, tileY };
  }

  it("walks back into reach even with a squadmate already biting and an old resting spot", () => {
    const { state, agent, ant, queen, tileX, tileY } = setup();
    const companion = addAnt(state, 1, tileX, tileY, { squad: agent.id });
    agent.squad.push(companion.id);
    ant.pointRest = { key: "old", x: ant.x, y: ant.y };
    beginLocalGoals(state);
    const { dirs } = squadDirections(state, buildGrid(state), [], agent, state.tick);
    expect(dirs.get(companion.id)).toEqual(ZERO);
    expect(readLocalGoal(state, ant)).toMatchObject({ kind: "combat", nativeReached: false, x: queen.queenX, y: queen.queenY });
    const x = ant.x;
    const frame = advanceSoftAnts(state, dirs, new Set());
    expect(frame.pointRests.has(ant.id)).toBe(false);
    expect(ant.x).toBeLessThan(x);
  });

  it.each(["in reach", "near the target"])("keeps priority for an enemy ant %s", where => {
    const { state, agent, ant, tileX, tileY } = setup();
    const contact = where === "in reach";
    const enemy = contact ? addAnt(state, 0, tileX + 6, tileY) : addAnt(state, 0, tileX, tileY + 4);
    beginLocalGoals(state);
    const { dirs } = squadDirections(state, buildGrid(state), [], agent, state.tick);
    expect(readLocalGoal(state, ant)).toMatchObject({ kind: "combat", x: enemy.x, y: enemy.y, nativeReached: contact });
    if (contact) expect(dirs.get(ant.id)).toEqual(ZERO);
  });

  it("marches past an overflow spot without chasing a defender before entering the attack area", () => {
    const { state, agent, ant, tileX, tileY } = setup();
    ant.x = tileCentre(tileX + state.config.attackRadiusTiles + 1);
    ant.pointRest = { key: "overflow", x: ant.x, y: ant.y };
    addAnt(state, 0, tileX, tileY + 4);
    beginLocalGoals(state);
    const { dirs } = squadDirections(state, buildGrid(state), [], agent, state.tick);
    expect(dirs.get(ant.id)).toEqual({ x: -UNIT, y: 0 });
    expect(advanceSoftAnts(state, dirs, new Set()).pointRests.has(ant.id)).toBe(false);
  });

  it("keeps an overflow spot when the order tile is visible but the queen beyond it is not", () => {
    const { state, agent, ant, tileX, tileY } = setup();
    agent.order = { kind: "attack", tileX: tileX + 2, tileY };
    ant.x = tileCentre(tileX + state.config.sightTiles + 1);
    ant.pointRest = { key: "overflow", x: tileCentre(tileX + 9), y: ant.y };
    const seen = colonySight(state, 1);
    expect(seen[tileY * state.config.mapWidth + tileX + 2]).toBe(1);
    expect(seen[tileY * state.config.mapWidth + tileX]).toBe(0);
    beginLocalGoals(state);
    squadDirections(state, buildGrid(state), [], agent, state.tick);
    expect(readLocalGoal(state, ant)?.kind).toBe("point");
  });

  it.each(["grace", "shield", "no point arrival", "no queen HP", "lost queen", "go_to", "outside attack area", "shielded overflow"])(
    "keeps the ordinary point goal for %s", condition => {
      const { state: initial, agent, ant, queen, tileX, tileY } = setup();
      let state = initial;
      if (condition === "grace") state = { ...state, config: { ...state.config, combatGraceTicks: state.tick + 1 } };
      if (condition === "shield") state.tick = state.config.queenHp!.shieldTicks - 1;
      if (condition === "no point arrival") state = { ...state, config: { ...state.config, pointArrival: undefined } };
      if (condition === "no queen HP") state = { ...state, config: { ...state.config, queenHp: undefined } };
      if (condition === "lost queen") queen.lostTick = state.tick;
      if (condition === "go_to") agent.order = { kind: "go_to", tileX, tileY };
      if (condition === "outside attack area") ant.x = tileCentre(tileX + state.config.attackRadiusTiles + 1);
      if (condition === "shielded overflow") {
        state.tick = state.config.queenHp!.shieldTicks - 1;
        ant.x = tileCentre(tileX + state.config.attackRadiusTiles + 1);
        ant.pointRest = { key: "overflow", x: ant.x, y: ant.y };
      }
      beginLocalGoals(state);
      squadDirections(state, buildGrid(state), [], agent, state.tick);
      expect(readLocalGoal(state, ant)).toMatchObject({ kind: "point", x: tileCentre(tileX), y: tileCentre(tileY) });
    });
});

// Start each raid from the same map just before the scripted seats join. Remove defenders and stop
// their hatching so returning guards cannot mask a stall. Only the original squads count, not refills.
function raid(state: SimState, seats: number, caste: Caste, startRow?: number) {
  const names = Array.from({ length: seats }, (_, i) => `raider${i}`);
  advance(state, names.map((agentId): SimInput => ({ type: "join", agentId, placement: 1 })));
  while (state.tick < state.config.queenHp!.shieldTicks && state.result === null) advance(state);
  const queen = activeQueens(state.colonies[0])[0]!;
  const tileX = Math.floor(queen.queenX / SUB), tileY = Math.floor(queen.queenY / SUB);
  state.ants = state.ants.filter(a => a.colony !== 0 && chebyshev(Math.floor(a.x / SUB), Math.floor(a.y / SUB), tileX, tileY) > 12);
  for (const colony of state.colonies) if (colony.id !== 1) colony.foodStore = 0;
  const ids = new Set<number>();
  for (const agent of state.agents) {
    for (const ant of state.ants) if (ant.squad === agent.id) ant.squad = null;
    agent.squad = [];
    for (let i = 0; i < state.config.squadSize; i++) {
      const x = tileCentre(tileX + 8 + ids.size % 5), y = tileCentre((startRow ?? tileY - 4) + Math.floor(ids.size / 5));
      const ant = newAnt(state.config, state.nextAntId++, 1, x, y, caste);
      ant.squad = agent.id;
      agent.squad.push(ant.id);
      state.ants.push(ant);
      ids.add(ant.id);
    }
  }
  expect(ids.size).toBe(seats * 6);
  const orders = names.map((agentId): SimInput => ({ type: "order", agentId, order: { kind: "attack", tileX, tileY } }));
  const out = advance(state, orders);
  expect(out.results.map(r => r.ok)).toEqual(names.map(() => true));
  const biters = new Set<number>();
  let lastBite = 0;
  for (let step = 1; step <= 200 && queen.lostTick === null && state.ants.some(a => ids.has(a.id)); step++) {
    for (const event of advance(state).events) {
      if (event.type !== "queen_bites" || event.colony !== 0 || event.queenId !== queen.id) continue;
      for (const id of event.biters) if (ids.has(id)) { biters.add(id); lastBite = step; }
    }
    if (step - lastBite > 60) break;
  }
  const survivors = state.ants.filter(a => ids.has(a.id));
  const tiles = survivors.map(a => [Math.floor(a.x / SUB), Math.floor(a.y / SUB)]);
  expect(queen.lostTick !== null || survivors.length === 0, `survivors at ${JSON.stringify(tiles)}, last bite at ${lastBite}`).toBe(true);
  expect(biters).toEqual(ids);
}

for (const [map, config] of [
  ["two colonies on Open Field", newMatchConfig(rulesConfig("redesign"))],
  ["four colonies on Crossroads", quadrantMapConfig("crossroads")],
] as const) {
  describe(`accepted squad attack orders against an unguarded queen: ${map}`, () => {
    let start: SimState;
    beforeAll(() => {
      start = createMatch(12345, config);
      for (let i = 0; i < 2800; i++) advance(start);
    }, 60_000);
    it.each([2, 3, 4])("%i squads of workers keep biting until she or they die", seats => {
      raid(cloneState(start), seats, "worker");
    }, 60_000);
    it("two squads of soldiers keep biting until she or they die", () => {
      raid(cloneState(start), 2, "soldier");
    }, 60_000);
  });
}

it("all four squads of workers bite a corner queen even when resting spots spill outside the attack area", () => {
  const state = createMatch(12345, { ...newMatchConfig(rulesConfig("redesign")), terrain: undefined, foodLayout: undefined, foodPatches: [] });
  state.tick = state.config.queenHp!.shieldTicks - 1;
  state.colonies[0].queens = [{ ...activeQueens(state.colonies[0])[0]!, queenX: tileCentre(0), queenY: tileCentre(0) }];
  raid(state, 4, "worker", 8);
});

describe("changing a squad order to attack", () => {
  function approach(distance: number, sightTiles?: number) {
    const config = newMatchConfig(rulesConfig("redesign"));
    const state = createMatch(12345, { ...config, sightTiles: sightTiles ?? config.sightTiles,
      terrain: undefined, foodLayout: undefined, foodPatches: [] });
    state.tick = state.config.queenHp!.shieldTicks;
    state.ants = state.ants.filter(a => a.colony === 1);
    for (const colony of state.colonies) colony.foodStore = 0;
    const agentId = "raider";
    advance(state, [{ type: "join", agentId, placement: 1 }]);
    const tileX = 20, tileY = 40;
    const go = advance(state, [{ type: "order", agentId, order: { kind: "go_to", tileX: tileX + distance, tileY } }]);
    expect(go.results[0]?.ok).toBe(true);
    for (const ant of state.ants) if (ant.squad === agentId) {
      ant.x = ant.pointRest!.x;
      ant.y = ant.pointRest!.y;
    }
    state.tick += config.commandFloorTicks;
    const attack: SimInput = { type: "order", agentId, order: { kind: "attack", tileX, tileY } };
    const control = cloneState(state);
    state.colonies[0].queens = [{ ...activeQueens(state.colonies[0])[0]!, queenX: tileCentre(tileX), queenY: tileCentre(tileY) }];
    return { state, control, attack, tileX, tileY };
  }

  const positions = (state: SimState) => state.ants.filter(a => a.squad === "raider").map(a => [a.x, a.y]);

  it.each(["distant", "inside attack area with short sight"])("moves identically with or without a hidden queen: %s", scenario => {
    const distant = scenario === "distant";
    const { state, control, attack, tileX, tileY } = distant ? approach(40) : approach(5, 2);
    expect(positions(state)).toHaveLength(6);
    expect(positions(control)).toEqual(positions(state));
    for (let i = 0; i < (distant ? 10 : 1); i++) {
      expect(colonySight(state, 1)[tileY * state.config.mapWidth + tileX]).toBe(0);
      for (const match of [state, control]) {
        const out = advance(match, i === 0 ? [attack] : []);
        if (i === 0) expect(out.results[0]?.ok).toBe(true);
      }
      expect(positions(state)).toEqual(positions(control));
    }
  });

  it("does not treat the previous go_to slots as overflow for a new attack on a visible queen", () => {
    const { state, attack, tileX, tileY } = approach(9);
    expect(colonySight(state, 1)[tileY * state.config.mapWidth + tileX]).toBe(1);
    const fresh = cloneState(state);
    for (const ant of fresh.ants) if (ant.squad === "raider") delete ant.pointRest;
    for (const match of [state, fresh]) expect(advance(match, [attack]).results[0]?.ok).toBe(true);
    expect(positions(state)).toEqual(positions(fresh));
  });
});
