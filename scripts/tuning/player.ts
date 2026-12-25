// The process that runs a candidate's simulator code. It plays ticks and sends back raw bytes, and decides nothing:
// the evaluator (isolate.ts), in a separate process, holds the clock, the references, the comparison and the score,
// and treats everything this process says as untrusted.
//
// isolate.ts copies this file into the root of the source tree it plays, and starts it there with an empty environment
// under Node's permission mode, able to read that tree alone. Before any simulator module loads, the few ways left to
// reach outside the process are removed: every import from outside the tree's src, and the globals that lead to them.
//
// The simulator's code shares this process's built-in objects, so it could change how its own results are written out:
// replace JSON.stringify, say, or hide a field from it. So after the simulator's code has run and before anything is
// written, this file checks that every built-in object is as it was before that code loaded, and that the results are
// plain data, which JSON shows whole. Both checks use only what they took hold of beforehand (see the end of this file).
//
// Protocol, over blocking pipes. Each request is two frames: a JSON header, then a saved state (empty: start the match
// at tick 0 from the header's seed and config). The reply is a run of typed frames ending in an END frame.
import { readSync, writeSync } from "node:fs";
import { registerHooks } from "node:module";
import { types } from "node:util";
import { runInNewContext } from "node:vm";

/** Reply frame types. */
export const FRAME = { state: 0, events: 1, results: 2, recorded: 3, unshown: 4, timed: 5, tampered: 7, hidden: 8, end: 9 } as const;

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
  const root = new URL("./src/", import.meta.url).href, sim = `${root}sim/`;
  registerHooks({
    resolve(specifier, context, next) {
      const found = next(specifier, context);
      // The simulator's own files, the ones a candidate may edit among them, import only each other.
      if (!found.url.startsWith(context.parentURL?.startsWith(sim) ? sim : root)) throw new Error("only the simulator's own modules can be imported here");
      return found;
    },
  });
  for (const name of ["process", "fetch", "WebSocket", "EventSource", "Worker", "BroadcastChannel", "navigator", "console"]) Reflect.deleteProperty(globalThis, name);

  const unchanged = builtins();
  /** Check what the simulator's code has just returned; anything wrong ends the process, with no reply. */
  const trust = (value: unknown): void => {
    unshown = []; visited = 0;
    const bad = !unchanged() ? TAMPERED : !plain(value, "") ? HIDDEN : null;
    if (bad !== null) { writeSync(1, bad); throw new Error("refused"); }
  };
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
      trust([state, events, results]);
      send(FRAME.timed, `${JSON.stringify(state)}\n${JSON.stringify(events)}\n${JSON.stringify(results)}\n${JSON.stringify(unshown)}`);
    } else {
      trust(state);
      send(FRAME.state, JSON.stringify(state));
      send(FRAME.unshown, JSON.stringify(unshown));
      // The recorder copies states through the simulator's map.ts, so its own code can run here too.
      const recorder = new Model.SpectatorRecorder(state), opening = { ...recorder.initial(), full: recorder.initialFull() };
      trust(null);
      const first = Format.encodeMessage(opening);
      trust(null);
      send(FRAME.recorded, first);
      while (more()) {
        // Each part is read once, and only what was read is checked, sent, recorded and played on.
        const played = play(), out = { state: played.state, events: played.events, results: played.results };
        ticks++;
        trust(out);
        state = out.state;
        send(FRAME.state, JSON.stringify(state));
        send(FRAME.events, JSON.stringify(out.events));
        send(FRAME.results, JSON.stringify(out.results));
        send(FRAME.unshown, JSON.stringify(unshown));
        // Recording and encoding call into the simulator's files too, so the built-ins are checked after each.
        const recorded = recorder.record(out);
        trust(null);
        const message = Format.encodeMessage({ tick: recorded.tick, ants: recorded.ants, full: null, events: recorded.events });
        trust(null);
        send(FRAME.recorded, message);
      }
    }
    send(FRAME.end, "");
  }
}

// ---- checks on the simulator's results ----------------------------------------------------------------------------
// Taken before any of the tree's code loads. Below, loops count and own properties are read by descriptor: no iterator,
// array method or other built-in that the tree's code could have replaced is used.
const { getOwnPropertyDescriptor, getPrototypeOf, ownKeys } = Reflect, { isArray } = Array, { getOwnPropertyNames, getOwnPropertySymbols, hasOwn, is, prototype: objectPrototype } = Object;
const { isProxy, isBoxedPrimitive, isMap, isSet, isWeakMap, isWeakSet, isDate, isRegExp, isAnyArrayBuffer, isArrayBufferView, isPromise, isNativeError, isArgumentsObject } = types;
const arrayPrototype = Array.prototype;
const emptyFrame = (type: number): Buffer => Buffer.from([type, 0, 0, 0, 0]);
const TAMPERED = emptyFrame(FRAME.tampered), HIDDEN = emptyFrame(FRAME.hidden);

/**
 * Remember every built-in object of the language, and the few of Node's used here, as they are now; the function returned
 * says whether all are still the same.
 */
function builtins(): () => boolean {
  // A new context's global object has the language's own names and no others. Node adds to its global object as it runs.
  const names = [...runInNewContext("Object.getOwnPropertyNames(globalThis)") as string[], "Buffer", "TextEncoder", "TextDecoder"].filter(name => hasOwn(globalThis, name));
  interface Kept { readonly object: object; readonly prototype: object | null; readonly keys: readonly PropertyKey[]; readonly own: readonly PropertyDescriptor[] }
  const kept: Kept[] = [], seen = new Set<unknown>([globalThis]), globals = names.map(name => getOwnPropertyDescriptor(globalThis, name)!);
  // Everything reachable from those names, and the prototypes only syntax or a method call leads to.
  const found: unknown[] = [...globals.map(d => d.value), [][Symbol.iterator](), new Map()[Symbol.iterator](), new Set()[Symbol.iterator](), ""[Symbol.iterator](), "".matchAll(/a/g),
    function* () {}, async function () {}, async function* () {}];
  while (found.length > 0) {
    const object = found.pop();
    if (object === null || (typeof object !== "object" && typeof object !== "function") || seen.has(object)) continue;
    seen.add(object);
    const prototype = getPrototypeOf(object), keys = ownKeys(object), own = keys.map(key => getOwnPropertyDescriptor(object, key)!);
    kept.push({ object, prototype, keys, own });
    found.push(prototype);
    for (const d of own) found.push(d.value, d.get, d.set);
  }
  const same = (d: PropertyDescriptor | undefined, was: PropertyDescriptor) => d !== undefined && is(d.value, was.value) && d.get === was.get && d.set === was.set;
  return () => {
    for (let i = 0; i < names.length; i++) if (!same(getOwnPropertyDescriptor(globalThis, names[i]!), globals[i]!)) return false;
    for (let i = 0; i < kept.length; i++) {
      const { object, prototype, keys, own } = kept[i]!, now = ownKeys(object);
      if (now.length !== keys.length || getPrototypeOf(object) !== prototype) return false;
      for (let k = 0; k < keys.length; k++) {
        if (now[k] !== keys[k] || !same(getOwnPropertyDescriptor(object, keys[k]!), own[k]!)) return false;
      }
    }
    return true;
  };
}

/**
 * What JSON leaves out or shows as something else, as the last plain() found it: a field set to undefined, -0, NaN and
 * the infinities, each with how many values came before it and its key. It is sent and compared beside the JSON.
 */
let unshown: string[] = [], visited = 0;
/** Objects with contents or a value of their own that no property shows, whatever prototype they have been given. */
const exotic = (value: object): boolean => isBoxedPrimitive(value) || isMap(value) || isSet(value) || isWeakMap(value) || isWeakSet(value) || isDate(value) || isRegExp(value) ||
  isAnyArrayBuffer(value) || isArrayBufferView(value) || isPromise(value) || isNativeError(value) || isArgumentsObject(value);
/**
 * Whether a value is wholly shown by its JSON and unshown: plain objects and arrays, every property an ordinary visible
 * one. False for a proxy, a getter, a method (toJSON, say), a symbol or non-enumerable key, a gap or an extra name in an
 * array, another prototype, or a disguised built-in object. JSON.stringify runs no code of the tree's on what passes.
 */
function plain(value: unknown, key: PropertyKey): boolean {
  visited++;
  if (typeof value === "number") {
    if (value === 0 ? is(value, -0) : value - value !== 0) unshown[unshown.length] = `${visited} ${String(key)} ${is(value, -0) ? "-0" : value}`;
    return true;
  }
  if (value === undefined) { unshown[unshown.length] = `${visited} ${String(key)} undefined`; return true; }
  if (typeof value !== "object" || value === null) return typeof value !== "function" && typeof value !== "symbol" && typeof value !== "bigint";
  if (isProxy(value) || exotic(value)) return false;
  const shown = (name: PropertyKey): boolean => {
    const d = getOwnPropertyDescriptor(value, name);
    return d !== undefined && hasOwn(d, "value") && d.enumerable === true && plain(d.value, name);
  };
  if (isArray(value)) {
    // Its elements and its length, and nothing else.
    if (getPrototypeOf(value) !== arrayPrototype || getOwnPropertySymbols(value).length > 0 || getOwnPropertyNames(value).length !== value.length + 1) return false;
    for (let i = 0; i < value.length; i++) if (!shown(i)) return false;
    return true;
  }
  if (getPrototypeOf(value) !== objectPrototype) return false;
  const keys = ownKeys(value);
  for (let i = 0; i < keys.length; i++) if (typeof keys[i] !== "string" || !shown(keys[i]!)) return false;
  return true;
}

// isolate.ts imports the frame types from this file; only the copy it starts in a source tree plays anything.
if (import.meta.main) await main();
