import { describe, expect, it } from "vitest";
import { rulesConfig, SUB } from "../../src/sim/config.js";
import { flyFlyers } from "../../src/sim/flyers.js";
import { tileCentre } from "../../src/sim/geometry.js";
import { releaseClaim } from "../../src/sim/marks.js";
import { patrolChains } from "../../src/sim/patrol.js";
import { assignPointRests } from "../../src/sim/pointSlots.js";
import { isPassable } from "../../src/sim/terrain.js";
import type { Mark, SimEvent, SimState } from "../../src/sim/types.js";
import { addAnt, emptyMatch } from "./fixtures.js";

function scene(verb: Mark["verb"], count: number, tileX = 30, tileY = 20) {
  const state = emptyMatch(0, { ...rulesConfig("redesign"), terrain: undefined, foodLayout: undefined });
  const mark: Mark = { id: 1, tileX, tileY, colony: 0, verb, count, caste: "flyer", agentId: "a", words: [], laidTick: 0, steering: 0 };
  state.marks.push(mark);
  const flyers = Array.from({ length: count }, () => addAnt(state, 0, 20, 20, { flyer: true, claim: mark.id }));
  return { state, flyers, mark };
}
function fly(state: SimState) {
  const events: SimEvent[] = [];
  flyFlyers(state, new Map(state.marks.map(m => [m.id, m])), patrolChains(state), state.tick++, events);
  return events;
}
const xy = (p: { x: number; y: number }) => [p.x, p.y];

describe("flyers ordered to a point", () => {
  it.each(["ATTACK", "DEFEND", "GATHER", "PATROL"] as const)("34 flyers take the actual ground cluster on %s", verb => {
    const { state, flyers, mark } = scene(verb, 34);
    // Allocate independently for ground ants with the same anchor and seed. Their reservations and order survive flight.
    const ground = flyers.map(() => addAnt(state, 0, 20, 20));
    const goal = { kind: "mark", key: "ground", targetId: mark.id, nativeReached: false, x: tileCentre(mark.tileX), y: tileCentre(mark.tileY) } as const;
    const places = assignPointRests(state, new Map(ground.map(a => [a.id, goal])));
    const expected = ground.map(a => xy(places.get(a.id)!));
    const groundOrder = ground.map(a => a.id);
    // Read landings on the actual arrival tick, before ground movement on subsequent ticks.
    const landed = new Map<number, number[]>();
    for (let i = 0; i < 35; i++) for (const e of fly(state)) if (e.type === "flyer_landing") {
      const ant = flyers.find(a => a.id === e.antId)!;
      expect(ant.takeOffTick).toBe(e.tick + 30);
      landed.set(ant.id, xy(ant));
    }
    expect(state.ants.filter(a => !a.flyer).map(a => a.id)).toEqual(groundOrder);
    expect(ground.map(a => xy(a.pointRest!))).toEqual(expected);
    if (verb === "ATTACK" || verb === "DEFEND") expect(flyers.map(a => landed.get(a.id))).toEqual(expected);
    else {
      expect(flyers.every(a => a.air?.hovering)).toBe(true);
      expect(landed.size).toBe(0);
    }
    expect(flyers.map(xy)).toEqual(expected);
    for (const [i, a] of flyers.entries()) for (const b of flyers.slice(i + 1)) expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(1.2 * SUB);
    fly(state);
    expect(flyers.map(xy)).toEqual(expected);
  });

  it("keeps incumbents' places through joins and releases, retargets a moved mark and releases its places on linking", () => {
    const { state, flyers, mark } = scene("PATROL", 4);
    fly(state);
    const spots = flyers.map(a => a.flyerSpot);
    releaseClaim(state, flyers[0]!);
    const newcomer = addAnt(state, 0, 20, 20, { flyer: true, claim: mark.id });
    fly(state);
    expect(flyers.slice(1).map(a => a.flyerSpot)).toEqual(spots.slice(1));
    expect(newcomer.flyerSpot).toEqual(spots[0]);
    Object.assign(mark, { tileX: mark.tileX + 6 });
    fly(state);
    expect(newcomer.flyerSpot!.tileX).toBe(mark.tileX);
    expect(newcomer.air!.destX).not.toBe(spots[0]!.x);
    const next = { ...mark, id: 2, tileX: mark.tileX + 4 };
    state.marks.push(next);
    fly(state);
    expect(newcomer.flyerSpot).toBeUndefined();
    expect([mark, next].some(m => tileCentre(m.tileX) === newcomer.air!.destX && tileCentre(m.tileY) === newcomer.air!.destY)).toBe(true);
  });

  it("two teammates' two-flyer GATHER marks on one tile hold four separate positions", () => {
    const { state, flyers, mark } = scene("GATHER", 2);
    for (let i = 0; i < 20; i++) fly(state);
    const before = flyers.map(xy);
    const other = { ...mark, id: 2, agentId: "teammate" };
    state.marks.push(other);
    const added = [1, 2].map(() => addAnt(state, 0, 20, 20, { flyer: true, claim: other.id }));
    for (let i = 0; i < 20; i++) fly(state);
    expect(flyers.map(xy)).toEqual(before);
    const group = [...flyers, ...added];
    expect(group.every(a => a.air?.hovering)).toBe(true);
    for (const [i, a] of group.entries()) for (const b of group.slice(i + 1)) {
      expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(state.config.pointArrival!.minimumSpacing);
    }
  });

  it("enemy marks on the same tile do not move or reserve friendly places", () => {
    const { state, flyers, mark } = scene("GATHER", 2);
    const control = scene("GATHER", 2);
    for (let i = 0; i < 20; i++) { fly(state); fly(control.state); }
    const before = flyers.map(xy);
    const enemy = { ...mark, id: 2, agentId: "enemy", colony: 1 as const };
    state.marks.push(enemy);
    for (let i = 0; i < 4; i++) addAnt(state, 1, 20, 20, { flyer: true, claim: enemy.id });
    const add = (s: SimState) => addAnt(s, 0, 20, 20, { flyer: true, claim: mark.id });
    const recruit = add(state), expected = add(control.state);
    for (let i = 0; i < 20; i++) { fly(state); fly(control.state); }
    expect(flyers.map(xy)).toEqual(before);
    expect(xy(recruit)).toEqual(xy(expected));
  });

  it("uses land around a board-edge mark across water from the launch site", () => {
    const { state, flyers } = scene("GATHER", 34, 0, 0);
    Object.assign(state, { terrain: { mapId: "test", mapName: "test", water: [{ x: 10, y: 0, width: 2, height: state.config.mapHeight }],
      rocks: [{ x: 1, y: 1, width: 3, height: 3, appearance: 0 }] } });
    fly(state);
    for (const a of flyers) {
      const spot = a.flyerSpot!, x = Math.floor(spot.x / SUB), y = Math.floor(spot.y / SUB);
      expect(x).toBeLessThan(10);
      expect(isPassable(state, x, y)).toBe(true);
    }
  });
});
