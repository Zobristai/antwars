/** Opt-in identity check for a late clip start. See web/capture/README.md. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { decodeMessage } from "../../src/live/format.ts";
import { TICK_MS, unpackMessages } from "../../src/live/snapshot.ts";
import { Frame, Playback, RENDER_DELAY_MS } from "../../web/src/buffer.ts";

const url = "https://antwars.ai/replays/2026-11-30T00-52-49-297Z-263476891432469";
const response = await fetch(url);
assert(response.ok, `Replay download failed (${response.status})`);
const bytes = new Uint8Array(await response.arrayBuffer());
assert.equal(createHash("sha256").update(bytes).digest("hex"), "c17da97195cdf0c06180d3f9796125fe0c028b753320def07fdca1a8d89353ec");
const packets = unpackMessages(bytes);
const playback = new Playback(), frame = new Frame();
let next = 0, message = decodeMessage(packets[next]);
const first = message.tick, hash = createHash("sha256");
let clock = 0, samples = 0;
function sample() {
  while ((message.tick - first) * TICK_MS <= clock) {
    playback.push(message, (message.tick - first) * TICK_MS);
    assert(++next < packets.length, "recording ended before the target tick");
    message = decodeMessage(packets[next]);
  }
  assert(playback.sample(clock, frame));
  const n = frame.count;
  // Before travel interpolation starts, both renderers draw the recorded coordinates.
  hash.update(Float64Array.of(clock, n));
  for (const field of [frame.id, frame.drawX ?? frame.x, frame.drawY ?? frame.y, frame.drawRotation ?? frame.rotation, frame.walk]) hash.update(field.subarray(0, n));
  hash.update(frame.trails);
  samples++;
}

// Cumulative baselines from the unoptimized replay walk (ac675a9c).
const checkpoints = [
  { tick: 2000, samples: 802, digest: "4aba522f91f3a4ba031d582d0dcc3b9311defca207ebcd9c65afa8d564f4f81f" },
  { tick: 9738, samples: 3898, digest: "6cd7a1c9c3cab4c01c084064cdc8b161fd5d892340f00bfd2a5e81e9da59b3fc" },
];
sample();
for (const checkpoint of checkpoints) {
  const { tick } = checkpoint;
  const target = (tick - first) * TICK_MS + RENDER_DELAY_MS;
  while (clock < target) { clock = Math.min(clock + 250, target); sample(); }
  assert.equal(frame.tick, tick);
  assert.equal(frame.renderMs, tick * TICK_MS);
  const digest = hash.copy().digest("hex");
  assert.equal(samples, checkpoint.samples);
  assert.equal(digest, checkpoint.digest, `replay output differs through tick ${tick}`);
  console.log(JSON.stringify({ tick, clock, samples, digest }));
}
