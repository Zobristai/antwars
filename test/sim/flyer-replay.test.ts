import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { SpectatorRecorder } from "../../src/live/model.js";
import { decodeMessage } from "../../src/live/format.js";
import { describe, expect, it } from "vitest";
import { recordLog } from "../../src/live/record.js";
import { DEFAULT_CONFIG, PUBLIC_CONFIG, rulesConfig, type SimConfig } from "../../src/sim/config.js";
import { newMatchConfig } from "../../src/sim/gridScale.js";
import { headerLine, parseLog, replay, stateHash, tickLine } from "../../src/sim/log.js";
import { createMatch } from "../../src/sim/map.js";
import { step } from "../../src/sim/step.js";
import type { SimInput, SimState } from "../../src/sim/types.js";

/**
 * Matches with flyers play and record under rules version 28 and replay exactly; configurations
 * that keep rules 27 have no flyers. The committed rules-27 recordings' replays are pinned where they are recorded
 * (test/replays/recordings-across-change.test.ts, recording-goldens.test.ts, pre-compression-replays.test.ts).
 */

/** Open Field, which breeds flyers quickly on its own economy. */
const SEED = 8;
const TICKS = 600;

/** Both colonies seated at match start and breeding flyers; colony 1 switches back to mixed halfway. */
const SCRIPT = new Map<number, readonly SimInput[]>([
  [0, [
    { type: "join", agentId: "a", placement: 0, queenId: 0 }, { type: "join", agentId: "b", placement: 1, queenId: 0 },
    { type: "set_brood", agentId: "a", brood: "flyers" }, { type: "set_brood", agentId: "b", brood: "flyers" },
  ]],
  [150, [{ type: "observe", agentId: "a" }, { type: "count_mark", agentId: "b", verb: "DEFEND", count: 3 }]],
  [300, [{ type: "set_brood", agentId: "b", brood: "mixed" }]],
]);

/** Play the script as the server does, writing the match log, and keep the state hash after every tick. */
function played(config: SimConfig): { lines: string[]; hashes: string[]; state: SimState } {
  let state = createMatch(SEED, config);
  const lines = [headerLine(SEED, config)];
  const hashes: string[] = [];
  while (state.tick < TICKS) {
    const inputs = SCRIPT.get(state.tick) ?? [];
    if (inputs.length > 0) lines.push(tickLine(state.tick, inputs));
    state = step(state, inputs).state;
    hashes.push(stateHash(state));
  }
  return { lines, hashes, state };
}

describe("a match with flyers", () => {
  const config = newMatchConfig(rulesConfig("redesign"));
  const match = played(config);

  it("plays under rules version 28, breeding flyers in both colonies", () => {
    expect(JSON.parse(match.lines[0]!)).toMatchObject({ type: "header", rulesVersion: 28, config });
    expect(parseLog(match.lines).header.config.flyers).toEqual(config.flyers);
    const flyers = (colony: 0 | 1) => match.state.ants.filter((ant) => ant.colony === colony && ant.flyer === true).length;
    expect(flyers(0)).toBeGreaterThanOrEqual(5);
    expect(flyers(1)).toBeGreaterThanOrEqual(3);
  });

  it("replays from its match log to identical state hashes after every tick", () => {
    const replayed: string[] = [];
    replay(match.lines, TICKS, (state) => { replayed.push(stateHash(state)); });
    expect(replayed).toHaveLength(TICKS);
    expect(replayed).toEqual(match.hashes);
  }, 60_000);

  it("records to the spectator stream from its match log, one message per tick", () => {
    expect(recordLog(match.lines, TICKS)).toHaveLength(TICKS + 1);
  }, 60_000);
});

describe("configurations that keep rules 27", () => {
  it("have no flyers and record rules version 27", () => {
    const kept: Record<string, SimConfig> = {
      "code default": DEFAULT_CONFIG, "rules unset in code": rulesConfig(undefined), v4: rulesConfig("v4"), "count-marks": rulesConfig("count-marks"),
    };
    expect(kept["rules unset in code"]).toBe(PUBLIC_CONFIG);
    for (const [name, config] of Object.entries(kept)) {
      expect(config.flyers, name).toBeUndefined();
      expect(JSON.parse(headerLine(SEED, config)).rulesVersion, name).toBe(27);
    }
  });
});

// Recorded on 3a48a086, before point spreading: four flyers hover at one GATHER mark.
describe("a recorded point order", () => {
  const original = readFileSync(new URL("../replays/fixtures/stacked-flyers.jsonl", import.meta.url), "utf8").trimEnd().split("\n");
  const ticks = 300;
  it("still reaches the tile centre, with identical per-tick state hashes and recording bytes", () => {
    const hashes = createHash("sha256");
    const state = replay(original, ticks, s => { hashes.update(stateHash(s)); });
    expect(state.config.flyerPointSpreading).toBeUndefined();
    expect(state.ants.filter(a => a.air?.hovering).map(a => [a.x, a.y])).toEqual(Array(4).fill([18500, 49500]));
    expect(hashes.digest("hex")).toBe("0cd92adbfae9eaa56ece2a436d5257b53b928e2bc7e3e7a83f3429db3c102f4a");
    expect(createHash("sha256").update(Buffer.concat(recordLog(original, ticks))).digest("hex"))
      .toBe("035f931831fb94771ff046a18e8654e7c59abcde26b455e299735f43be9e9d3c");
  });
  it("shows the same four separate hover positions live and in a recording under the new rules", () => {
    const { header, ticks: orders } = parseLog(original);
    const config = { ...header.config, flyerPointSpreading: true } as const;
    const lines = [headerLine(header.seed, config), ...original.slice(1)];
    let state = createMatch(header.seed, config);
    const recorder = new SpectatorRecorder(state);
    const frames = recordLog(lines, ticks);
    for (let i = 0; i < ticks; i++) {
      const out = step(state, orders.get(i) ?? []);
      state = out.state;
      const live = recorder.record(out).ants, recorded = decodeMessage(frames[i + 1]!).ants;
      if (i === ticks - 1) for (const ants of [live, recorded]) {
        const positions = ants.flyers!.flatMap((f, j) => f?.state === "hovering" ? [`${ants.x[j]},${ants.y[j]}`] : []);
        expect(positions).toHaveLength(4);
        expect(new Set(positions).size).toBe(4);
      }
      expect([live.id, live.x, live.y, live.flyers]).toEqual([recorded.id, recorded.x, recorded.y, recorded.flyers]);
    }
  });
});
