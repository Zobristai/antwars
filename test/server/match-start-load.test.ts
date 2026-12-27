import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { newMatchMaps, quadrantMatchMaps } from "../../src/sim/mapShapes.ts";

const starts = [...newMatchMaps(), ...quadrantMatchMaps()].flatMap(map => [
  { map: map.id, mode: "empty", agents: 0 }, { map: map.id, mode: "joined", agents: map.quadrant ? 4 : 2 },
]);
starts.push({ map: "open-field", mode: "held", agents: 0 });

// Serial, even when other files run in parallel. No averaging, warmup match or retry.
it.each(starts)("keeps every fresh $map start turn below 100 ms ($mode)", async ({ map, mode, agents }) => {
  const { stdout } = await promisify(execFile)(process.execPath, ["--max-semi-space-size=8", "--import", "./src/ts-resolve.mjs",
    "test/server/match-start-child.ts", map, mode], { timeout: 20_000 });
  const result = JSON.parse(stdout.trim().split("\n").find(line => line.startsWith("{"))!);
  console.info("match start", result);
  expect(result).toMatchObject({ map, mode, agents, scale: 2 });
  expect(result.maxBlockingMs).toBeLessThan(100);
}, 25_000);
