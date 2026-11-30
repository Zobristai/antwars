import type { StreamFlyer } from "../../src/live/format.ts";
import { WALK_FRAME_MS, type Frame, type Flight } from "./buffer.ts";
import { easeInOut, reducedMotion } from "./camera.ts";

/** Airborne height above the ground point: 2D ant lengths and 3D tiles, respectively. */
export const AIR_LIFT_2D_LENGTHS = 0.75;
export const AIR_LIFT_3D_TILES = 0.6;
const TRANSITION_MS = 300;

/** Sample the same body pose for both boards. No state carries over a join or seek. */
export class FlightPoses {
  private readonly latest = new Map<number, Flight>();
  private readonly takeoffAge = new Map<number, number>();
  private clock = 0;
  private reduced = false;

  update(frame: Frame, reduced = reducedMotion()) {
    this.reduced = reduced;
    this.clock = frame.renderMs / WALK_FRAME_MS;
    this.latest.clear();
    this.takeoffAge.clear();
    if (!reduced) for (const flight of frame.flights) {
      // Keep the take-off even after its own ease expires: its landing may still be in this frame.
      if (flight.kind === "takeoff") this.takeoffAge.set(flight.antId, flight.ageMs);
      if (flight.ageMs < TRANSITION_MS) this.latest.set(flight.antId, flight);
    }
  }

  forFlyer(id: number, state: StreamFlyer["state"]) {
    const airborne = state === "flying" || state === "hovering";
    const event = this.latest.get(id);
    const phase = this.clock + id;
    let bobPhase = phase;
    let height = airborne ? 1 : 0;
    if (airborne && event?.kind === "takeoff") {
      height = easeInOut(event.ageMs / TRANSITION_MS);
    } else if (!airborne && event?.kind === "landing") {
      const riseMs = (this.takeoffAge.get(id) ?? Infinity) - event.ageMs;
      if (riseMs < TRANSITION_MS) {
        // Interrupted rise: settle the lift AND bob reached at landing in the unused part of the ease.
        height = easeInOut(riseMs / TRANSITION_MS) * (1 - easeInOut(event.ageMs / (TRANSITION_MS - riseMs)));
        bobPhase -= event.ageMs / WALK_FRAME_MS;
      } else {
        height = 1 - easeInOut(event.ageMs / TRANSITION_MS);
      }
    }
    // Fold close to the ground and narrow the wings through the middle of the ease.
    const look = height < 0.2 ? 0 : state === "hovering" ? 2 : 1;
    const frame = this.reduced ? (look === 2 ? 0 : 1) : height < 0.75 ? 0 : Math.floor(phase) % (look === 2 ? 2 : 3);
    // One pixel each side of level (two pixels total travel) for a 28 px body.
    const bob = this.reduced ? 0 : height * Math.sin(bobPhase * 2 * Math.PI / 3) * (1 / 28);
    return { look, frame, height, bob } as const;
  }
}
