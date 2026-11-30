import { describe, expect, it } from "vitest";
import { decodeMessage, type StreamFlyer, type StreamMessage } from "../../src/live/format.ts";
import { TICK_MS } from "../../src/live/snapshot.ts";
import { Frame, Playback, RENDER_DELAY_MS } from "../../web/src/buffer.ts";
import { TeamView } from "../../web/src/team-view.ts";
import { flyerOf, isAirborne } from "../../web/src/flyer-state.ts";
import { scale2Packets } from "../../web/capture/scale2-recording.ts";

// A recorded opening: 60 ants, alternating colonies 0 and 1, ids 1 to 60, the colonies' ants far apart.
const base = decodeMessage(scale2Packets(1)[0]!);

/**
 * Each flyer's state in the message of a tick, by ant id; every other ant is not a flyer.
 * Ant 1 flies, lands on tick 5 and may take off from tick 35 (the rules' 30 ticks later): the stream reads it locked out
 * while the processed tick (the message's tick - 1) is before 35. Ant 5 landed earlier and may take off from tick 25;
 * ant 2, of the other colony, from tick 20. Ant 3 hovers throughout, ant 7 stands grounded throughout.
 */
function flyersAt(tick: number): Map<number, StreamFlyer> {
  const locked = (takeOffTick: number): StreamFlyer => tick - 1 < takeOffTick ? { state: "lockedOut", takeOffTick } : { state: "grounded" };
  return new Map<number, StreamFlyer>([
    [1, tick <= 5 ? { state: "flying", destX: 4000, destY: 9000 } : locked(35)],
    [2, locked(20)],
    [3, { state: "hovering", destX: 5000, destY: 11008 }],
    [5, locked(25)],
    [7, { state: "grounded" }],
  ]);
}

/** The message of a tick: a full snapshot when full, the ants stepping one sub-tile a tick, carrying flyers unless plain. */
function message(tick: number, full: boolean, plain = false): StreamMessage {
  const states = flyersAt(tick);
  const flyers = Array.from(base.ants.id, (id) => states.get(id) ?? null);
  return {
    ...base, tick, events: [], full: full ? structuredClone(base.full) : null,
    ants: { ...base.ants, x: base.ants.x.map((x) => x + tick), ...(plain ? {} : { flyers }) },
  };
}

describe("lockout state in the sampled frame", () => {
  it("reads each frame ant's flyer state by id, in Full view and in a colony's view", () => {
    const pb = new Playback(), frame = new Frame(), view = new TeamView();
    for (let tick = 0; tick <= 12; tick++) pb.push(message(tick, tick === 0), tick * TICK_MS);
    pb.sample(1000 + RENDER_DELAY_MS, frame);
    const states = flyersAt(10);
    const byId = (f: Frame) => Array.from({ length: f.count }, (_, i) => [f.id[i]!, flyerOf(f, i)] as const);
    for (const [id, flyer] of byId(frame)) expect(flyer).toEqual(states.get(id) ?? null);
    view.choice = 0;
    const shown = view.apply(frame);
    expect(shown.id[2]).toBe(5);
    expect(flyerOf(shown, 2)).toEqual({ state: "lockedOut", takeOffTick: 25 });
    for (const [id, flyer] of byId(shown)) expect(flyer).toEqual(states.get(id) ?? null);
    expect(byId(shown).filter(([, f]) => isAirborne(f)).map(([id]) => id)).toEqual([3]);
    expect(isAirborne(null)).toBe(false);
    expect(isAirborne({ state: "lockedOut", takeOffTick: 3 })).toBe(false);
    expect(isAirborne({ state: "flying", destX: 1, destY: 1 })).toBe(true);
  });
});
