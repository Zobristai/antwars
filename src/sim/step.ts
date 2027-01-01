import { assignPointRests, preparePointRests, type PointRestPreparation } from "./pointSlots.js";
import { moveToPointRest } from "./navigation.js";
import { moveOnLand } from "./terrain.js";
import { applySoftSeparation } from "./softSeparation.js";
import { beginLocalGoals, clearLocalGoal, clusterArrivals, currentLocalGoals, takeLocalGoals, type LocalArrival } from "./localArrival.js";
import { speedPerTick, SUB } from "./config.js";
import { velocity, ZERO, type Vec } from "./geometry.js";
import {
  applyInput,
  countMarkDirection,
  defaultAllocator,
  fillSquads,
  lapseSquads,
  pruneSquads,
  squadDirections,
  trimSquads,
  type Allocator,
  type InputOutcome,
} from "./agents.js";
import { resolveCombat } from "./combat.js";
import { awaitsFlight, flyFlyers, freeFlyerDirection, groundView, heldFlyers, keepOnHoldTiles, liftAnts, mergeAnts } from "./flyers.js";
import { foodTiles, hatch, pickupAndDeliver, regrow, retargetClusterForager } from "./forage.js";
import { enforceQueenGuardCap, houseDirection, houseFounding, localDirection, localSoldierAssignments, rebalanceRoles, rememberWorkerGuards, type HouseFoundingObserver } from "./houseBot.js";
import { buildGrid, cloneState, GridTracker, type Grid } from "./map.js";
import { claimCountMarks, expireMarks, localRulesSide, type StepObservers } from "./marks.js";
import { assignQueenOwners } from "./queenOwners.js";
import { clearReleasedPatrolWaypoints, nextPatrolWaypoint, patrolChains, type PatrolChains } from "./patrol.js";
import { spawnWalkDirection } from "./spawnWalk.js";
import { fourColonyEnd } from "./elimination.js";
import { decideTimeUp, queensKilled, sustainedTerritoryWin, updateOverrun, updateTerritory } from "./territory.js";
import type { ColonyId, InputResult, MatchResult, SimEvent, SimInput, SimState, StepOutput } from "./types.js";
import { createVisibility, recordSeenFood, recordSightings, takeView } from "./view.js";

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** The original pre-input phase, shared with private match-start preparation. */
function* housePhase(state: SimState, gridOf: (state: SimState) => Grid = buildGrid, sliced = false) {
  const { config } = state;
  // 1. Original house phase, before inputs change the world. Never reorder it
  // for active seats: roles, food targets and all later randomness stay stable.
  rebalanceRoles(state);
  // Ground planning (contact, pursuit and strength) reads the ants on the ground; sight and combat read them all.
  const startGrid = gridOf(groundView(state));
  const food = foodTiles(state);
  const house = new Map<number, Vec>();
  const foraging = new Set<number>();
  const local = state.colonies.map((colony) => localRulesSide(state, colony.id));
  const soldiers = local.some(Boolean) ? localSoldierAssignments(state) : null;
  rememberWorkerGuards(state, soldiers);
  // A cold route may build a whole distance field. Do not plan the entire population in one turn.
  let planned = 0;
  for (const ant of state.ants) {
    if (sliced && planned++ % 8 === 0) yield;
    if (ant.squad !== null || ant.claim !== undefined) continue;
    // A free flyer holds its tile; one still in the air is the flight's to move.
    if (ant.flyer === true) {
      if (ant.air === undefined) house.set(ant.id, freeFlyerDirection(state, ant));
      continue;
    }
    const walk = spawnWalkDirection(state, ant, local[ant.colony] === true);
    if (walk !== null) {
      house.set(ant.id, walk);
      continue;
    }
    if (local[ant.colony]) {
      const own = localDirection(state, startGrid, ant, soldiers);
      house.set(ant.id, own.dir);
      if (own.foraging) foraging.add(ant.id);
      continue;
    }
    house.set(ant.id, houseDirection(state, startGrid, food, ant));
    if (ant.role === "forager") foraging.add(ant.id);
  }

  return { startGrid, food, house, foraging, soldiers };
}

const initialPointRests = new WeakMap<SimState, PointRestPreparation>();

/**
 * Each running match's one neighbour grid, synced at every phase that reads
 * one instead of rebuilt. advance keeps it across ticks; step's copy starts its own.
 */
const liveGrids = new WeakMap<SimState, GridTracker>();
/** The grid tracker a running match's ticks use, once it has ticked; for tests and measurement. */
export function liveGridTracker(state: SimState): GridTracker | undefined {
  return liveGrids.get(state);
}
/** Prepare only private planning/arrival data, never a full tick or a published ant. */
export function prepareInitialPointRests(previous: SimState): PointRestPreparation | undefined {
  if (previous.tick !== 0 || previous.result !== null ||
      previous.config.pointArrival === undefined || previous.config.softSeparation === undefined) return undefined;
  const ready = initialPointRests.get(previous);
  if (ready !== undefined) return ready;
  const planning = cloneState(previous);
  beginLocalGoals(planning);
  finishSteps(housePhase(planning));
  const prepared = preparePointRests(planning, currentLocalGoals(planning));
  takeLocalGoals(planning);
  if (prepared !== undefined) initialPointRests.set(previous, prepared);
  return prepared;
}

/** The same complete intent/arrival/forage/motion phase is used by step and probes. */
/** detail false (the tick's own call, which reads only settledLocalGuards) skips the frame's copies, native positions and motion metrics; play is the same. */
export function advanceSoftAnts(state: SimState, nativeDirections: ReadonlyMap<number, Vec>, foraging: ReadonlySet<number>, chains?: PatrolChains, prepared?: PointRestPreparation, detail = true) {
  return finishSteps(softAntSteps(state, nativeDirections, foraging, chains, prepared, detail, false));
}

function* softAntSteps(state: SimState, nativeDirections: ReadonlyMap<number, Vec>, foraging: ReadonlySet<number>,
  chains: PatrolChains | undefined, prepared: PointRestPreparation | undefined, detail: boolean, sliced: boolean, tickOnly = false) {
  const config = state.config, rules = config.softSeparation!;
  const patrol = config.patrolLinkTiles === undefined ? undefined : (chains ?? patrolChains(state));
  const ants = state.ants, n = ants.length;
  // The tick's own call keeps each origin by the ant's place in state.ants, and reads the frame's goals in place:
  // a retarget below replaces only the retargeted ant's own goal, after that ant's goal was read.
  const origins = new Map<number, { x: number; y: number }>(), originList: Vec[] = new Array(detail ? 0 : n);
  const decisionGoals = detail ? new Map(currentLocalGoals(state)) : currentLocalGoals(state);
  const pointRests = assignPointRests(state, decisionGoals, prepared);
  // Assigning rests never moves an ant. Save origins while splitting off the resting ants, in state order.
  const hasPointRests = pointRests.size > 0;
  let rests: ReturnType<typeof pointRests.get>[] | undefined;
  let restIndices: number[] | undefined;
  let freeAnts: (typeof ants)[number][];
  if (hasPointRests) {
    rests = new Array(n);
    restIndices = [];
    freeAnts = [];
    for (let i = 0; i < n; i++) {
      const ant = ants[i]!;
      if (detail) origins.set(ant.id, { x: ant.x, y: ant.y });
      else originList[i] = { x: ant.x, y: ant.y };
      const rest = pointRests.get(ant.id);
      rests[i] = rest;
      if (rest === undefined) freeAnts.push(ant);
      else restIndices.push(i);
    }
  } else {
    freeAnts = ants.slice();
    for (let i = 0; i < n; i++) {
      const ant = ants[i]!;
      if (detail) origins.set(ant.id, { x: ant.x, y: ant.y });
      else originList[i] = { x: ant.x, y: ant.y };
    }
  }
  const decisionArrival = clusterArrivals(freeAnts, decisionGoals, rules.arrivalLinkRadius);
  const restCount = restIndices === undefined ? 0 : restIndices.length;
  const zeroDirection = 1, foodGoal = 2, notFoodGoal = 4;
  const flags = new Uint8Array(n);
  let restGoals: ReturnType<typeof decisionGoals.get>[] | undefined;
  if (restCount > 0) {
    restGoals = new Array(restCount);
    for (let j = 0; j < restCount; j++) {
      const idx = restIndices![j]!, ant = ants[idx]!, id = ant.id, rest = rests![idx]!;
      const arrived = ant.x === rest.x && ant.y === rest.y;
      const goal = decisionGoals.get(id)!;
      // Moving to a rest bypasses retargeting; its movement flags are already final.
      if (arrived) restGoals[j] = goal;
      else flags[idx] = goal.kind === 'food' ? foodGoal : notFoodGoal;
      // The tick reads rests by index, not through the diagnostic arrival map.
      if (!tickOnly) decisionArrival.set(id, { key: goal.key, arrived, native: arrived,
        rootId: arrived ? id : null, parentId: null, hops: arrived ? 0 : null });
    }
  }
  const arrivals = detail ? new Map<number, LocalArrival>(decisionArrival) : decisionArrival;
  const directions = detail ? new Map(nativeDirections) : nativeDirections as Map<number, Vec>;
  const retargeted: number[] = [];
  // Hold only a currently reachable, selected guard post. No historical arrival
  // survives a changed goal, lost contact chain, or combat choice on the next tick.
  const settledGuards = new Set<number>();
  // Local-rules guards settled at their queen stay soft, not held, but feel only the
  // small radius instead of the soldier personal space. Absent on stored matches.
  const settledLocalGuards = new Set<number>(), guardSettle = rules.guardSettle === true;
  // Only cache what the arrival pass already knows. With neither goal bit set, movement still looks it up if needed.
  const hasForaging = foraging.size > 0;
  if (arrivals.size > 0 || restCount > 0) {
    let restCursor = 0;
    for (let i = 0; i < n; i++) {
      const ant = ants[i]!, id = ant.id;
      let arrived: boolean;
      let goal: ReturnType<typeof decisionGoals.get>;
      if (restCursor < restCount && restIndices![restCursor] === i) {
        const j = restCursor++;
        if (flags[i] !== 0) continue;
        arrived = true;
        goal = restGoals![j];
      } else {
        const arrival = arrivals.get(id);
        if (arrival === undefined || !arrival.arrived) continue;
        arrived = true;
        goal = decisionGoals.get(id);
      }
      // Movement consumes zeroDirection directly. Only exported frames need the map update.
      if (!tickOnly) directions.set(id, ZERO);
      let dirZero = zeroDirection;
      if (patrol !== undefined && goal?.kind === 'mark'
        && goal.targetId === ant.patrolWaypoint && ant.claim !== undefined) {
        const own = patrol.get(ant.claim), target = patrol.get(goal.targetId!);
        if (own !== undefined && target?.chain === own.chain) nextPatrolWaypoint(ant, patrol);
      }
      // Rules 27: a seated colony's workers, free or claimed, keep the food they chose
      // and may crowd it; only house-bot sides keep the crowding retarget.
      if (hasForaging && goal?.kind === 'food' && !ant.carrying && ant.caste !== 'soldier'
        && !goal.nativeReached && foraging.has(id) && !(localRulesSide(state, ant.colony))) {
        directions.set(id, retargetClusterForager(state, ant));
        if (!tickOnly) retargeted.push(id);
        dirZero = 0;
        const replacement = currentLocalGoals(state).get(id);
        goal = replacement;
        if (replacement === undefined) {
          if (!tickOnly) arrivals.delete(id);
          arrived = false;
        } else {
          arrived = replacement.nativeReached;
          if (!tickOnly) arrivals.set(id, { key: replacement.key, native: arrived, arrived,
            rootId: arrived ? id : null, parentId: null, hops: arrived ? 0 : null });
        }
      }
      // The final goal and arrival are now known, even when retargeting replaced or removed them.
      flags[i] = dirZero | (goal?.kind === 'food' ? foodGoal : notFoodGoal);
      if (arrived && goal !== undefined) {
        if (goal.guardPost) settledGuards.add(id);
        if (guardSettle && goal.kind === 'guard') settledLocalGuards.add(id);
      }
    }
  }
  const goals = takeLocalGoals(state);
  const speed = speedPerTick(config), maxX = config.mapWidth * SUB - 1, maxY = config.mapHeight * SUB - 1;
  const terrain = state.terrain;
  const nativePositions = new Map<number, { x: number; y: number }>();
  for (let i = 0; i < n; i++) {
    if (sliced && i % 16 === 0) yield;
    const ant = ants[i]!, id = ant.id, f = flags[i]!;
    if (ant.softFoodTarget !== undefined && ((f & notFoodGoal) !== 0 || ((f & foodGoal) === 0 && goals.get(id)?.kind !== 'food'))) ant.softFoodTarget = undefined;
    const rest = rests !== undefined ? rests[i] : undefined;
    if (rest !== undefined) {
      moveToPointRest(state, ant, rest, speed);
    } else {
      const dir = (f & zeroDirection) !== 0 ? ZERO : (directions.get(id) ?? ZERO);
      if (terrain !== undefined) moveOnLand(config, terrain, ant, dir, speed);
      else { const v = velocity(dir, speed); ant.x = clamp(ant.x + v.x, 0, maxX); ant.y = clamp(ant.y + v.y, 0, maxY); ant.vx = v.x; ant.vy = v.y; }
    }
    if (detail) nativePositions.set(id, { x: ant.x, y: ant.y });
  }
  if (sliced) yield;
  const motion = applySoftSeparation(state, detail ? origins : originList, settledGuards, patrol, pointRests, settledLocalGuards, detail, true);
  return { pointRests, goals, decisionGoals, arrivals, decisionArrival, nativeDirections, directions, origins, nativePositions, retargeted, settledLocalGuards, motion };
}

/**
 * Server-only terminal control for one tick: operator stop (true), rated house
 * abandonment, or an idle end naming the colonies whose seats went idle (one or both).
 */
export type ServerTerminal = boolean | "abandoned" | { readonly idle: readonly ColonyId[] };

/**
 * Advance the match by one tick: step(state, inputsForTick) -> { state, events, results }.
 * Pure: the input state is not modified (the tick runs on a copy). Inputs apply in the given order.
 * The live server and replay re-runs use advance, which runs the same tick in place.
 *
 * Phases, in order:
 * 1. roles and house-bot directions, from the start-of-tick state, before any input;
 * 2. agent inputs; 3. squad timer, then squads fill in join order;
 * command-idle rules settle expiry before phase 1 from the previous tick's
 * accepted commands; a command waking a seat changes free-ant planning next tick;
 * 4. velocities (house bot for non-squad ants, orders for squads; marks steer squads only under follow_trail);
 * 5. movement; 6. combat and deaths; 7. territory; 8. food and hatching;
 * 9. squad upkeep and mark expiry; 10. overrun and time-up;
 * 11. fogged sightings, then one result (with the agent's view) per input.
 *
 * Variants only: count-mark claims are settled after squads fill and
 * claimed ants follow their mark, and claims are trimmed back to their share
 * after the tick's deaths and births; a seated redesign side's free ants follow
 * local ant rules; queens with HP replace the overrun timer. observers watch
 * the comparison measures and never change state or order.
 */
export function step(
  previous: SimState,
  inputs: readonly SimInput[] = [],
  allocator: Allocator = defaultAllocator,
  observeHouseFounding?: HouseFoundingObserver,
  observers?: StepObservers,
  /** Server-only terminal tick; not an agent input or a simulation rule. */
  stopNow: ServerTerminal = false,
  /** Logged server policy: live seats never lapse into command-idle takeover. */
  houseActive = false,
): StepOutput {
  return finishSteps(tickInPlace(cloneState(previous), initialPointRests.get(previous), inputs, allocator, observeHouseFounding, observers, stopNow, houseActive));
}

/**
 * The same tick as step, run in place: the given state is modified and returned
 * as out.state, with no whole-state copy. Identical play to step on the same input.
 */
export function advance(
  state: SimState,
  inputs: readonly SimInput[] = [],
  allocator: Allocator = defaultAllocator,
  observeHouseFounding?: HouseFoundingObserver,
  observers?: StepObservers,
  /** Server-only terminal tick; not an agent input or a simulation rule. */
  stopNow: ServerTerminal = false,
  /** Logged server policy: live seats never lapse into command-idle takeover. */
  houseActive = false,
): StepOutput {
  // Point rests are prepared only for a tick-0 state; the same object must not reuse them on a later tick.
  const prepared = state.tick === 0 ? initialPointRests.get(state) : undefined;
  return finishSteps(tickInPlace(state, prepared, inputs, allocator, observeHouseFounding, observers, stopNow, houseActive));
}

/** Offline, replay and running ticks never schedule a turn. */
function finishSteps<T>(steps: Generator<unknown, T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Only the server's unpublished first tick can suspend. The caller owns the private copy. */
export function firstTickSteps(state: SimState, inputs: readonly SimInput[]): Generator<void | "prepared", StepOutput> {
  return tickInPlace(state, undefined, inputs, defaultAllocator, undefined, undefined, false, true, true);
}

function* tickInPlace(
  state: SimState,
  preparedPointRests: PointRestPreparation | undefined,
  inputs: readonly SimInput[],
  allocator: Allocator,
  observeHouseFounding: HouseFoundingObserver | undefined,
  observers: StepObservers | undefined,
  stopNow: ServerTerminal,
  houseActive: boolean,
  sliced = false,
): Generator<void | "prepared", StepOutput> {
  const events: SimEvent[] = [];
  const { config } = state;
  const tick = state.tick;

  if (state.result !== null) {
    const grid = buildGrid(state);
    const results: InputResult[] = inputs.map((input) => {
      const agent = state.agents.find((a) => a.id === input.agentId);
      return {
        ok: false,
        error: { code: "match_over", message: "This match has ended; call join for the next match." },
        view: agent === undefined ? null : takeView(state, grid, agent),
      };
    });
    return { state, events, results };
  }

  let tracker = liveGrids.get(state);
  if (tracker === undefined) { tracker = new GridTracker(); liveGrids.set(state, tracker); }
  const liveGrid = (s: SimState): Grid => tracker.sync(s);

  if (config.softSeparation !== undefined) beginLocalGoals(state);

  // Settle command-idle expiry once, from the previous tick's accepted commands.
  // Waking commands apply below, so free-ant planning takes control back next tick.
  if (!houseActive && config.commandIdleTicks !== undefined) lapseSquads(state, tick, events);

  const { startGrid, food, house, foraging, soldiers } = yield* housePhase(state, liveGrid, sliced);
  if (sliced) {
    yield;
    // Unlike a published tick zero, this private tick can prepare rests from its actual
    // pre-input goals. The usual matches() check still guards reuse after inputs.
    if (config.pointArrival && config.softSeparation) preparedPointRests = preparePointRests(state, currentLocalGoals(state));
    yield "prepared"; // Later failures belong to the tick, not match setup.
  }

  // 2-3. Agent inputs, squad timer, squad supply.
  const outcomes: InputOutcome[] = [];
  for (const input of inputs) {
    const outcome = applyInput(state, input, tick, allocator, events);
    outcomes.push(outcome);
    events.push({ type: "agent_call", tick, agentId: input.agentId, call: input.type, accepted: outcome.error === null });
  }
  // Rules 27: a live queen still unowned once the tick's agents have joined is drawn an owner.
  assignQueenOwners(state);
  if (!houseActive && config.commandIdleTicks === undefined) lapseSquads(state, tick, events);
  fillSquads(state, allocator, tick, events);
  // Rules 27 REMOVE: the claim pass releases the removed marks' ants, which the
  // house phase skipped while claimed; they start their defaults this tick.
  const removed = new Set(outcomes.flatMap((outcome) => outcome.removedMarkId === undefined ? [] : [outcome.removedMarkId]));
  const unmarked = removed.size === 0 ? [] : state.ants.filter((ant) => ant.claim !== undefined && removed.has(ant.claim));
  claimCountMarks(state, tick, observers);
  for (const ant of unmarked) {
    if (ant.squad !== null || ant.claim !== undefined || !localRulesSide(state, ant.colony)) continue;
    // A released flyer holds its tile; one still in the air flies on and lands first.
    if (ant.flyer === true) {
      if (ant.air === undefined) house.set(ant.id, freeFlyerDirection(state, ant));
      continue;
    }
    // A released ant never resumes a spawn walk; it ends at claim time.
    delete ant.spawnWalk;
    const own = localDirection(state, startGrid, ant, soldiers ?? undefined);
    house.set(ant.id, own.dir);
    if (own.foraging) foraging.add(ant.id);
  }
  if (observers?.claims !== undefined && config.countMarks !== undefined) {
    observers.claims({ tick, claims: state.ants.filter((a) => a.claim !== undefined).map((a) => ({ antId: a.id, markId: a.claim! })) });
  }

  // 4-5. Velocities and movement.
  for (const mark of state.marks) mark.steering = 0;
  const softMode = config.softSeparation !== undefined;
  // Soft mode sets every ant's direction below, so it fills the house map in place instead of a copy:
  // a free ant's entry is read before it is set, and squad entries are only squad members'.
  const dirs = softMode ? house : new Map<number, Vec>();
  if (softMode) for (const ant of state.ants) if (ant.squad !== null || ant.claim !== undefined) clearLocalGoal(state, ant);
  const squadForaging = new Set<number>();
  for (const agent of state.agents) {
    const squad = squadDirections(state, startGrid, food, agent, tick);
    for (const [id, dir] of squad.dirs) dirs.set(id, dir);
    for (const id of squad.foraging) squadForaging.add(id);
  }
  const speed = speedPerTick(config);
  const maxX = config.mapWidth * SUB - 1;
  const maxY = config.mapHeight * SUB - 1;
  const markById = new Map(state.marks.map((m) => [m.id, m]));
  const patrol = config.patrolLinkTiles === undefined ? undefined : patrolChains(state);
  if (config.patrolLinkTiles !== undefined) clearReleasedPatrolWaypoints(state);
  // Flyers take off, fly, hover and land here, before any ground ant moves and before combat.
  // A flyer in the air this tick has already moved: it sits out ground directions, soft
  // separation, point rests and local arrival, and is back in state.ants before combat.
  const flightEvents = events.length;
  const flown = config.flyers === undefined ? [] : flyFlyers(state, markById, patrol, tick, events);
  // The flight pass pushes an event only for a take-off or a landing. After one, the claimed ants below plan on
  // the ground as the flight left it: a flyer that landed is a ground ant they fight, one that took off is not.
  const claimGrid = events.length === flightEvents ? startGrid : liveGrid(groundView(state));
  for (const ant of flown) {
    foraging.delete(ant.id);
    if (softMode) clearLocalGoal(state, ant);
  }
  liftAnts(state, flown);
  const held = config.flyers === undefined ? [] : heldFlyers(state);
  for (const ant of state.ants) {
    let dir: Vec;
    if (ant.squad !== null) {
      dir = dirs.get(ant.id) ?? ZERO;
      if (squadForaging.has(ant.id)) foraging.add(ant.id);
      else foraging.delete(ant.id);
    } else if (ant.claim !== undefined) {
      const mark = markById.get(ant.claim)!;
      if (ant.flyer === true && awaitsFlight(ant, mark)) {
        // A grounded flyer its order sends into the air (locked out, or with no LINE spot yet) waits where it stands.
        dir = ZERO;
        foraging.delete(ant.id);
      } else {
        const claimed = countMarkDirection(state, claimGrid, food, ant, mark, patrol);
        dir = claimed.dir;
        if (claimed.foraging) foraging.add(ant.id);
        else foraging.delete(ant.id);
      }
    } else {
      dir = house.get(ant.id) ?? ZERO;
    }
    if (softMode) { dirs.set(ant.id, dir); continue; }
    if (state.terrain !== undefined) { moveOnLand(config, state.terrain, ant, dir, speed); continue; }
    const v = velocity(dir, speed);
    ant.vx = v.x;
    ant.vy = v.y;
    ant.x = clamp(ant.x + ant.vx, 0, maxX);
    ant.y = clamp(ant.y + ant.vy, 0, maxY);
  }

  if (softMode) {
    if (sliced) yield;
    const frame = yield* softAntSteps(state, dirs, foraging, patrol, preparedPointRests, false, sliced, true);
    observers?.settledLocalGuards?.({ tick, antIds: frame.settledLocalGuards });
  }
  keepOnHoldTiles(held);
  mergeAnts(state, flown);

  if (sliced) yield;
  // 6. Combat on the moved positions.
  resolveCombat(state, liveGrid(state), tick, events);
  pruneSquads(state);

  // 7. Territory on the survivors.
  // Territory reads the ants, not a grid: no sync is needed for it.
  updateTerritory(state, undefined, tick);

  // 8. Food, house-only founding, and hatching. Founding cannot take an agent colony's store.
  houseFounding(state, tick, events, observeHouseFounding);
  // Rules 27: a queen the house founded for an all-idle seated colony is drawn an owner too.
  assignQueenOwners(state);
  pickupAndDeliver(state, foraging);
  // A four-colony colony the server ends idle this tick leaves in phase 10 and hatches nothing on it.
  hatch(state, tick, events, observers?.hatchBlocked, state.colonies.length > 2 && typeof stopNow === "object" ? stopNow.idle : undefined);
  regrow(state, tick);

  // 9. Squads stay within half the colony; marks fade.
  trimSquads(state, tick, events);
  expireMarks(state, tick + 1);
  if (config.patrolLinkTiles !== undefined) clearReleasedPatrolWaypoints(state);

  // 10. Win conditions.
  let result: MatchResult | null;
  if (state.colonies.length > 2) {
    // Four colonies: eliminations, the last colony standing, the majority hold and the time-up ranking.
    result = fourColonyEnd(state, tick, stopNow);
  } else {
    // Overrun counts the ants alive now, including any hatched this tick.
    result = config.queenHp !== undefined ? queensKilled(state, tick) : updateOverrun(state, liveGrid(state), tick, events);
    if (result === null) result = sustainedTerritoryWin(state, tick);
    if (result === null && (stopNow || tick + 1 >= config.matchTicks)) result = decideTimeUp(state, tick, "time_up");
    // A server abandonment has no winner, even if a natural win coincides with
    // its terminal tick. Historical ticks (including operator stop) are unchanged.
    if (stopNow === "abandoned") result = { winner: null, reason: "abandoned", decidedBy: "draw", tick };
    // A server idle end likewise decides its terminal tick: the idle colony loses; both idle is a draw.
    if (typeof stopNow === "object") result = stopNow.idle.length === 1
      ? { winner: stopNow.idle[0] === 0 ? 1 : 0, reason: "idle", decidedBy: "idle", tick }
      : { winner: null, reason: "idle", decidedBy: "draw", tick };
  }
  enforceQueenGuardCap(state);
  state.tick = tick + 1;
  if (result !== null) {
    state.result = result;
    events.push({ type: "match_end", tick, result });
  }

  if (sliced) yield;
  // 11. Fog, then each call's result with its view.
  const visibility = createVisibility(state);
  recordSightings(state, events, visibility);
  recordSeenFood(state, visibility);
  // Only the views read the end-of-tick grid: a tick without inputs syncs none.
  const endGrid = outcomes.length === 0 ? undefined : liveGrid(state);
  const resultOf = (outcome: InputOutcome): InputResult => {
    const agent = state.agents.find((a) => a.id === outcome.agentId);
    const baseView = agent === undefined ? null : takeView(state, endGrid!, agent, visibility);
    const view = baseView === null || outcome.countMarkAcceptance === undefined ? baseView
      : { ...baseView, events: [...baseView.events, outcome.countMarkAcceptance] };
    if (outcome.error === null && view !== null) return outcome.broodSet === undefined ? { ok: true, view } : { ok: true, view, broodSet: outcome.broodSet };
    return { ok: false, error: outcome.error ?? { code: "unknown_agent", message: "No such agent." }, view };
  };
  const results: InputResult[] = [];
  for (const outcome of outcomes) {
    if (sliced) yield;
    results.push(resultOf(outcome));
  }
  return { state, events, results };
}

