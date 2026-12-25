// The process that runs a candidate's simulator code. It plays ticks and sends back raw bytes, and decides nothing:
// the evaluator (isolate.ts), in a separate process, holds the clock, the references, the comparison and the score,
// and treats everything this process says as untrusted.
//
// isolate.ts copies this file into the root of the source tree it plays, and starts it there with an empty environment
// under Node's permission mode, able to read that tree alone. Before any simulator module loads, the few ways left to
// reach outside the process are removed: every import from outside the tree's src, and the globals that lead to them.
//
// Protocol, over blocking pipes. Each request is two frames: a JSON header, then a saved state (empty: start the match
// at tick 0 from the header's seed and config). The reply is a run of typed frames ending in an END frame.
import { readSync, writeSync } from "node:fs";
import { registerHooks } from "node:module";

/** Reply frame types. */
export const FRAME = { state: 0, events: 1, results: 2, recorded: 3, timed: 4, end: 9 } as const;

/** One tick that carries inputs or a server ending: [tick, inputs, terminal]. */
export type TapeEntry = readonly [tick: number, inputs: readonly unknown[], terminal: unknown];
export interface PlayHeader {
  /** exact: every stream after every tick. timed: only the end state and the window's events and results. */
  readonly mode: "exact" | "timed";
  /** Tick path: advance (the live server's) or step (replay verification's). */
  readonly path: "advance" | "step";
  /** Stop after this many ticks; null plays to the end of the match. */
  readonly ticks: number | null;
  readonly tape: readonly TapeEntry[];
  /** Inclusive tick ranges on which the server's house-active rule held. */
  readonly house: readonly (readonly [number, number])[];
  readonly seed?: number;
  readonly config?: unknown;
}

function send(type: number, data: string | Uint8Array): void {
  const body = typeof data === "string" ? Buffer.from(data) : data, head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32LE(body.length, 1);
  for (const part of [head, body]) for (let at = 0; at < part.length;) at += writeSync(1, part, at, part.length - at);
}
/** The next request frame, or null when the evaluator has closed the pipe. */
function receive(): Buffer | null {
  const read = (length: number): Buffer | null => {
    const bytes = Buffer.allocUnsafe(length);
    for (let at = 0; at < length;) {
      const n = readSync(0, bytes, at, length - at, null);
      if (n === 0) return null;
      at += n;
    }
    return bytes;
  };
  const head = read(4);
  return head === null ? null : read(head.readUInt32LE(0));
}

async function main(): Promise<void> {
  const root = new URL("./src/", import.meta.url).href;
  registerHooks({
    resolve(specifier, context, next) {
      const found = next(specifier, context);
      if (!found.url.startsWith(root)) throw new Error("only the simulator's own modules can be imported here");
      return found;
    },
  });
  for (const name of ["process", "fetch", "WebSocket", "EventSource", "Worker", "BroadcastChannel", "navigator"]) Reflect.deleteProperty(globalThis, name);

  const load = (file: string): Promise<any> => import(`./src/${file}`);
  const [Map_, Step, Model, Format] = [await load("sim/map.ts"), await load("sim/step.ts"), await load("live/model.ts"), await load("live/format.ts")];

  for (let request = receive(); request !== null; request = receive()) {
    const header = JSON.parse(request.toString("utf8")) as PlayHeader, saved = receive();
    if (saved === null) return;
    const tape = new Map(header.tape.map(entry => [entry[0], entry]));
    let state = saved.length > 0 ? JSON.parse(saved.toString("utf8")) : Map_.createMatch(header.seed, header.config);
    const play = () => {
      const tick = state.tick, entry = tape.get(tick), house = header.house.some(([from, to]) => from <= tick && tick <= to);
      return (header.path === "step" ? Step.step : Step.advance)(state, entry?.[1] ?? [], undefined, undefined, undefined, entry?.[2] ?? false, house);
    };
    let ticks = 0;
    const more = () => state.result === null && (header.ticks === null || ticks < header.ticks);
    if (header.mode === "timed") {
      const events: unknown[] = [], results: unknown[] = [];
      while (more()) {
        const out = play();
        state = out.state; ticks++;
        events.push(out.events); results.push(out.results);
      }
      send(FRAME.timed, `${JSON.stringify(state)}\n${JSON.stringify(events)}\n${JSON.stringify(results)}`);
    } else {
      const recorder = new Model.SpectatorRecorder(state);
      send(FRAME.state, JSON.stringify(state));
      send(FRAME.recorded, Format.encodeMessage({ ...recorder.initial(), full: recorder.initialFull() }));
      while (more()) {
        const out = play();
        state = out.state; ticks++;
        send(FRAME.state, JSON.stringify(state));
        send(FRAME.events, JSON.stringify(out.events));
        send(FRAME.results, JSON.stringify(out.results));
        const recorded = recorder.record(out);
        send(FRAME.recorded, Format.encodeMessage({ tick: recorded.tick, ants: recorded.ants, full: null, events: recorded.events }));
      }
    }
    send(FRAME.end, "");
  }
}
// isolate.ts imports the frame types from this file; only the copy it starts in a source tree plays anything.
if (import.meta.main) await main();
