import { TICK_MS } from "../../src/live/snapshot.ts";
import { Frame, Playback } from "./buffer.ts";
import { RECORDING_AHEAD } from "./recording.ts";
import type { SpectatorSource } from "./source.ts";
import { measurementNow } from "./timing.ts";

/** Check between whole batches. A single expensive batch already consumes the frame.
 * Capture freezes the measurement clock during a frame, so the 8 ms budget never expires
 * there; the bounded recording queue still limits how many batches can run. */
const SEEK_SLICE_MS = 8;

/** A seek replays every delta from the beginning. Sample those batches to trim the playback buffer,
 * but keep both the visible frame and its animation time until the requested position is ready. */
export class ReplayFrames {
  frame = new Frame();
  time = 0;
  landed = false;
  private generation = 0;
  private incoming: Frame | null = null;

  /** Checked on arrival: taking a batch can itself start a seek when resuming after a board change. */
  restart(generation: number): boolean {
    if (generation === this.generation) return false;
    this.generation = generation;
    this.incoming = new Frame();
    return true;
  }

  /** Both page loops sample every batch, even when several fit before the next paint. */
  take(input: Pick<SpectatorSource, "recording" | "take">, realMs: number, playback: Playback, measure = measurementNow) {
    const recording = input.recording;
    const deadline = recording?.seeking ? measure() + SEEK_SLICE_MS : 0;
    let workerMs = 0, deliveryMs = 0;
    for (;;) {
      const arrivals = input.take(realMs);
      // Trails come from the tick at or immediately before the displayed position.
      // Keep that bracket even if a recovery stalls or ends short of its target.
      // With another continuous tick already queued, the earliest possible landing
      // advances by one tick at most, never past the requested position.
      const position = recording?.seeking ? recording.position : -Infinity;
      const earliest = recording?.seekTarget != null && recording.stats.bufferedMessages > 0
        ? Math.min(recording.seekTarget, position + TICK_MS) : position;
      for (const arrival of arrivals) {
        if (recording && this.restart(recording.generation)) playback = new Playback();
        if (arrival.kind === "prepared") {
          playback.pushPrepared(arrival.prepared, arrival.at);
          workerMs += arrival.workerMs;
          deliveryMs += arrival.deliveryMs;
        } else playback.push(arrival.m, arrival.at, arrival.at + TICK_MS > earliest);
      }
      if (!recording?.seeking || !arrivals.length || recording.stats.bufferedMessages < RECORDING_AHEAD) break;
      this.sample(playback, recording.time, true);
      if (measure() >= deadline) break;
    }
    return { playback, workerMs, deliveryMs };
  }

  sample(playback: Playback, now: number, seeking: boolean): boolean {
    this.landed = false;
    if (seeking) {
      if (this.incoming) playback.sample(now, this.incoming, true);
      return this.frame.board !== null;
    }
    const drew = playback.sample(now, this.incoming ?? this.frame);
    if (drew && this.incoming) {
      this.frame = this.incoming;
      this.incoming = null;
      this.landed = true;
    }
    this.time = now;
    return drew;
  }
}
