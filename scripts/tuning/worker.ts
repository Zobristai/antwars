// One trusted tuning-harness job in a fresh process, on one materialised source tree. Run by harness.ts, never by hand.
// It imports the tree's own modules beside the harness's code, so it gives no verdict: regen uses it to play the base
// commit, and profile to see where a tree's time goes. Exactness and timing play a tree through isolate.ts instead.
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Scenario } from "./isolate.ts";
import type { TapeEntry } from "./player.ts";
import { tickSummary } from "./stats.ts";
import { flyerOrders, type ScenarioSpec, type WindowSpec } from "./workload.ts";

export interface GrowJob {
  readonly mode: "grow"; readonly tree: string; readonly spec: ScenarioSpec; readonly step: number;
  /** The public record file of a match scenario. */
  readonly record?: string;
  /** Private folder for the scenario and its saved states. */
  readonly out: string;
}
export interface ProfileJob {
  readonly mode: "profile"; readonly tree: string; readonly scenario: string; readonly state?: string; readonly startTick: number; readonly ticks: number; readonly out: string;
}
/** Prints the seed in each public record file, in order. */
export interface SeedsJob { readonly mode: "seeds"; readonly tree: string; readonly records: readonly { readonly id: string; readonly file: string }[] }
/** What a saved state holds; every report shows it for each window. */
export interface Population { readonly ants: number; readonly perColony: readonly number[]; readonly flyers: number; readonly airborne: number; readonly marks: number }
export interface GrownWindow extends WindowSpec {
  readonly startTick: number; readonly population: Population;
  /** Of the end state as played from the window's saved state. */
  readonly endStateSha256: string;
}
export interface Grown {
  readonly map: string; readonly seed: number; readonly colonies: number; readonly colonyCap: number; readonly rules: string; readonly seats: number; readonly node: string;
  readonly playedTicks: number; readonly result: unknown; readonly peakAnts: number; readonly refusedOrders: number; readonly windows: readonly GrownWindow[];
  /** Every 1,000 ticks: tick, ants, airborne flyers and mean tick time. A rough reading, never scored. */
  readonly growth: readonly { readonly tick: number; readonly ants: number; readonly airborne: number; readonly meanMs: number }[];
}

const job = JSON.parse(process.argv[2]!) as GrowJob | ProfileJob | SeedsJob;
const src = (file: string): Promise<any> => import(join(job.tree, "src", file));
const [Map_, Step, Config] = [await src("sim/map.ts"), await src("sim/step.ts"), await src("sim/config.ts")];
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function population(state: any): Population {
  const count = (test: (ant: any) => boolean) => state.ants.filter(test).length;
  return { ants: state.ants.length, perColony: state.colonies.map((c: any) => count(a => a.colony === c.id)), flyers: count(a => a.flyer === true),
    airborne: count(a => a.air !== undefined), marks: state.marks.length };
}

/** The configuration the game server builds for a match on this map: src/server.ts comparisonOptions, src/main.ts and src/mcp/game.ts undrawnConfig. */
async function liveConfig(map: string): Promise<unknown> {
  const [Server, Shapes] = [await src("server.ts"), await src("sim/mapShapes.ts")];
  const config = { ...Server.comparisonOptions({}, {}).simConfig, ffaTerritoryWinnerFirst: true }, four = Shapes.quadrantMatchMaps() as { id: string }[];
  const maps = four.some(m => m.id === map) ? four : config.terrain.maps as { id: string }[];
  if (!maps.some(m => m.id === map)) throw new Error(`no live map ${map}: ${[...config.terrain.maps, ...four].map((m: any) => m.id).join(", ")}`);
  return { ...config, terrain: { ...config.terrain, maps, mapId: map } };
}

interface Played { readonly scenario: Scenario; readonly orders: ((state: any) => unknown[]) | null; readonly limit: number; readonly check: ((state: any, refused: number) => void) | null }
async function fromRecord(file: string, id: string): Promise<Played> {
  const { scanRecord } = await src("accounts/postMortemRecord.ts");
  const { id: recorded, reduced } = await scanRecord(createReadStream(file), undefined, "rerun", () => {});
  if (`match-${String(recorded).slice(0, 19)}` !== id) throw new Error(`the record given for ${id} is of another match`);
  if (reduced.rerun === null || reduced.config === null || reduced.result === null) throw new Error(`the record of ${id} cannot be replayed`);
  const { rerun, result } = reduced, tape = new Map<number, [number, unknown[], unknown]>(), next = new Map<number, number>(), answers: boolean[] = [];
  const at = (tick: number) => { let entry = tape.get(tick); if (entry === undefined) tape.set(tick, entry = [tick, [], false]); return entry; };
  const commands = new Map<number, any[]>(reduced.seats.map((s: any) => [s.seat, s.commands]));
  for (const call of reduced.calls) {
    const i = next.get(call.seat) ?? 0, command = commands.get(call.seat)![i];
    next.set(call.seat, i + 1); answers.push(command.accepted);
    at(call.tick)[1].push({ ...command.request, agentId: `seat-${call.seat}` });
  }
  // The order src/sim/log.ts terminalAt reads them in: an idle end first, then an abandonment, then a stop.
  for (const tick of rerun.stops) at(tick)[2] = true;
  for (const tick of rerun.abandonments) at(tick)[2] = "abandoned";
  for (const { tick, colonies } of rerun.idle) at(tick)[2] = { idle: colonies };
  return { scenario: { id, seed: rerun.seed, config: reduced.config, house: rerun.houseActive, tape: [...tape.values()].sort((a, b) => a[0] - b[0]) as unknown as TapeEntry[] },
    orders: null, limit: Infinity,
    check: (state, refused) => {
      const got = state.result;
      if (got === null || got.tick !== result.tick || got.winner !== result.winner || got.reason !== result.reason || refused !== answers.filter(ok => !ok).length) {
        throw new Error(`${id} no longer replays to its recorded result at this commit`);
      }
    } };
}

async function grow(g: GrowJob): Promise<Grown> {
  const { source, windows } = g.spec;
  const played: Played = source.kind === "match" ? await fromRecord(g.record!, g.spec.id)
    : { scenario: { id: g.spec.id, seed: source.seed as number, config: await liveConfig(source.map), tape: [], house: [[0, source.limit]] },
      orders: source.orders === "flyers" ? state => flyerOrders(state, Config.SUB) : null, limit: source.limit, check: null };
  const { scenario } = played, tape = new Map(scenario.tape.map(e => [e[0], e])), given: TapeEntry[] = [];
  const saved: { tick: number; text: string; population: Population }[] = [], growth: { tick: number; ants: number; airborne: number; meanMs: number }[] = [];
  let state = Map_.createMatch(scenario.seed, scenario.config), refused = 0, peakAnts = 0, ms = 0;
  const cap = state.config.colonyCap * state.colonies.length;
  const startOf = ({ at, ticks }: WindowSpec): number | undefined => {
    if ("tick" in at) return saved.find(s => s.tick === at.tick)?.tick;
    if ("capPermille" in at) return saved.find(s => s.population.ants * 1000 >= at.capPermille * cap)?.tick;
    // The busiest state sits in the middle of its window, not at its start, so the last few states cannot be it.
    const before = Math.floor(ticks / 2 / g.step) * g.step, last = saved.at(-1)!.tick, fit = saved.filter(s => s.tick >= before && s.tick - before + ticks <= last);
    return fit.length === 0 ? undefined : fit.reduce((best, s) => s.population[at.most] > best.population[at.most] ? s : best).tick - before;
  };
  const save = () => { if (state.tick % g.step === 0) saved.push({ tick: state.tick, text: JSON.stringify(state), population: population(state) }); };
  // A window at the busiest state is known only once everything is played; the others can stop the growth early.
  const settled = () => source.kind === "grown" && windows.every(w => { const from = "most" in w.at ? undefined : startOf(w); return from !== undefined && from + w.ticks <= state.tick; });
  const tickOf = (from: any, inputs: readonly unknown[], terminal: unknown) =>
    Step.advance(from, inputs, undefined, undefined, undefined, terminal, scenario.house.some(([a, b]) => a <= from.tick && from.tick <= b));
  save();
  while (state.result === null && state.tick < played.limit && !settled()) {
    const tick = state.tick, inputs = played.orders?.(state) ?? tape.get(tick)?.[1] ?? [], terminal = tape.get(tick)?.[2] ?? false;
    if (played.orders !== null && inputs.length > 0) given.push([tick, inputs, false]);
    const t0 = performance.now(), out = tickOf(state, inputs, terminal);
    ms += performance.now() - t0;
    refused += out.results.filter((r: any) => !r.ok).length;
    state = out.state; peakAnts = Math.max(peakAnts, state.ants.length);
    save();
    if (state.tick % 1000 === 0) { const p = population(state); growth.push({ tick: state.tick, ants: p.ants, airborne: p.airborne, meanMs: Math.round(ms / 10) / 100 }); ms = 0; }
  }
  played.check?.(state, refused);
  mkdirSync(g.out, { recursive: true });
  const inputsAt = played.orders === null ? tape : new Map(given.map(e => [e[0], e]));
  /** The end state's text when a window is played from its saved state, which must hold the same values as the uninterrupted match. */
  const endFrom = (from: { tick: number; text: string }, to: { tick: number; text: string }): string => {
    // The match itself starts at tick 0, not at a saved copy of it.
    if (from.tick === 0) return to.text;
    let replayed = JSON.parse(from.text);
    while (replayed.tick < to.tick) { const entry = inputsAt.get(replayed.tick); replayed = tickOf(replayed, entry?.[1] ?? [], entry?.[2] ?? false).state; }
    const text = JSON.stringify(replayed);
    // Not the same text: a field set to undefined is not saved, so it can come back in another place in its object.
    if (text !== to.text && !isDeepStrictEqual(JSON.parse(text), JSON.parse(to.text))) throw new Error(`${g.spec.id} does not continue the same from its saved state at tick ${from.tick}`);
    return text;
  };
  const placed = windows.map((w): GrownWindow => {
    const startTick = startOf(w), from = saved.find(s => s.tick === startTick), to = startTick === undefined ? undefined : saved.find(s => s.tick === startTick + w.ticks);
    if (from === undefined || to === undefined) throw new Error(`${g.spec.id} has no window at ${JSON.stringify(w.at)}: it ran ${state.tick} ticks and peaked at ${peakAnts} of ${cap} ants`);
    if (from.tick > 0) writeFileSync(join(g.out, `${from.tick}.json`), from.text);
    return { ...w, startTick: from.tick, population: from.population, endStateSha256: sha256(endFrom(from, to)) };
  });
  writeFileSync(join(g.out, "scenario.json"), JSON.stringify({ ...scenario, tape: played.orders === null ? scenario.tape : given } satisfies Scenario));
  return { map: state.terrain?.mapId, seed: scenario.seed, colonies: state.colonies.length, colonyCap: state.config.colonyCap, rules: state.config.rules, seats: state.agents.length,
    node: process.version, playedTicks: state.tick, result: state.result, peakAnts, refusedOrders: refused, windows: placed, growth };
}

/** CPU-profile the ticks only, not start-up, and write the V8 profile. */
async function profile(p: ProfileJob) {
  const s = JSON.parse(readFileSync(p.scenario, "utf8")) as Scenario, tape = new Map(s.tape.map(e => [e[0], e])), session = new Session(), tickMs: number[] = [];
  let state = p.state === undefined ? Map_.createMatch(s.seed, s.config) : JSON.parse(readFileSync(p.state, "utf8"));
  const before = population(state);
  session.connect();
  await session.post("Profiler.enable");
  await session.post("Profiler.start");
  while (state.result === null && tickMs.length < p.ticks) {
    const tick = state.tick, entry = tape.get(tick), t0 = performance.now();
    state = Step.advance(state, entry?.[1] ?? [], undefined, undefined, undefined, entry?.[2] ?? false, s.house.some(([from, to]) => from <= tick && tick <= to)).state;
    tickMs.push(performance.now() - t0);
  }
  writeFileSync(p.out, JSON.stringify((await session.post("Profiler.stop")).profile));
  session.disconnect();
  return { population: before, ticks: tickMs.length, endTick: state.tick, tickMs: tickMs.length > 0 ? tickSummary(tickMs) : null };
}

async function seeds(s: SeedsJob): Promise<number[]> {
  const found: number[] = [];
  for (const { id, file } of s.records) found.push((await fromRecord(file, id)).scenario.seed);
  return found;
}

console.log(JSON.stringify(job.mode === "grow" ? await grow(job) : job.mode === "seeds" ? await seeds(job) : await profile(job)));
