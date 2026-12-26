// Golden parity: new recordings of the captured scenario (seed 6006, redesign rules, four
// ticks, one join at tick 0) still decompress, record and hand off exactly as the captured goldens.
// Goldens: run one of the capture at commit 8327b0816a43e559876262682c6320ec7f0f5527 (rules 27), whose exporter
// this test follows step for step. The hashes below are run one's, except the readable record: it is run one's plus the two null seat fields
// (serviceTier, handle), which every SeatRecord now carries; and the final state hash, both frame digests and the private envelope, which were
// re-pinned when opening food within the start ants' sight moved to the fine row they stand in (same frame lengths, other food bytes).
// Every payload but the log was re-pinned again when an unrated lobby match began carrying its drawn colony names: this unrated
// fixture lobby draws "Lake Skinner Colony" against "Lake Hodges Colony", which its opening snapshot carries (stream version 26:
// +41 framed bytes) and its decoded frames and readable record carry as setup.colonyNames (+59 bytes each).
//
// The one documented run-to-run difference is the random MatchStream identity: it is /0/full/match in
// both frame arrays and the suffix of the replay, envelope and readable-record id. Here it is pinned to
// run one's identity, so every other byte must equal run one's. Compressed bytes are free to change
// (the compressed copy is written in parts while the match runs), so the stored replay and the checkpoint
// are compared after decompression, and the envelope with its checkpoint repacked by gzipMessages.
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_LIVE_CONFIG } from "../../src/live/config.ts";
import { decodeMessage } from "../../src/live/format.ts";
import { LiveHub } from "../../src/live/hub.ts";
import { unpackMessages } from "../../src/live/snapshot.ts";
import { createRecordHandoff } from "../../src/records/handoff.ts";
import { decodeInput } from "../../src/records/inputs.ts";
import { createRecordReplayStore } from "../../src/records/replay-store.ts";
import { createRecordService } from "../../src/records/service.ts";
import { gzipMessages } from "../../src/replays/pack.ts";
import { ReplayCreateError, type ReplayObject } from "../../src/replays/store.ts";
import { stateHash, tickLine } from "../../src/sim/log.ts";
import { createMatch } from "../../src/sim/map.ts";
import { step } from "../../src/sim/step.ts";
import { ManualClock } from "../live/helpers.ts";
import { playable } from "../playable.ts";
// The captured scenario was recorded before the no-bot-moves rule, so it keeps that recording's config.
import { recordedHousePlan } from "../house-plan.ts";
import { createOnlyRecords } from "../records/create-only-records.js";
import { rules27Redesign } from "../rules27.ts";

const { GOLDEN_IDENTITY } = vi.hoisted(() => ({ GOLDEN_IDENTITY: 194180557898392 }));

// Only the MatchStream identity draw, randomInt(1, 2 ** 48) in src/live/hub.ts, is pinned; every other call is real.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const randomInt = (...args: unknown[]): unknown =>
    args.length === 2 && args[0] === 1 && args[1] === 2 ** 48 ? GOLDEN_IDENTITY : (actual.randomInt as (...a: unknown[]) => unknown)(...args);
  return { ...actual, randomInt };
});

/** The capture's code version, carried in the envelope header. */
const CAPTURE_COMMIT = "8327b0816a43e559876262682c6320ec7f0f5527";
const STARTED_AT = Date.parse("2026-01-01T00:00:00.000Z");
const GOLDEN_ID = `2026-01-01T00-00-00-000Z-${GOLDEN_IDENTITY}`;

/** The captured golden's run one: byte length and SHA-256 of each payload. */
const GOLDEN = {
  checkpointFramed: { byteLength: 16544, sha256: "08701ce01c7dbe7e02f446b216d45abc9f315baedf631bffd639a258d289af40" },
  releasedFramed: { byteLength: 16552, sha256: "34cc0b20ed0f3e801f03255b21b71597c8fdc026cb1eb08e24692bbb35a8953f" },
  checkpointDecoded: { byteLength: 157700, sha256: "9a77d85773999d34d20d70543286b531ce2282924b6606b68b2cfc351cb162cd" },
  releasedDecoded: { byteLength: 157709, sha256: "daaea27632809d353844bed3bd1fc2ea7206f9e1240cae851bfd182e03430d38" },
  // Run one's readable record (5700 bytes, f5db6739…) plus the two null seat fields on its one seat,
  // `"serviceTier":null,"handle":null,` (33 bytes) after thinkingLevel (5733 bytes, a3224f49…); then, as the record
  // service publishes it, its one unavailable reason as REPLIES_NOT_RETAINED (+25 bytes),
  // `,"codeVersion":"8327b0816a43e559876262682c6320ec7f0f5527"` (+57) and `,"replies":null` (+15) last (5830 bytes,
  // 2855643e…); then, a public record, `,"rerun":{"seed":6006,"stops":[],"abandonments":[],"idle":[],"houseActive":[]}`
  // (+78) after its events, run one's log seed and its server controls (none: this capture logs no control); every other
  // byte is run one's (5908 bytes, f0ba6894…), until its setup's drawn colony names (+59 bytes; 5967 bytes, 3f063c62…) and
  // its seat's declared client, none logged here: `"clientName":null,"clientVersion":null,"clientInfoSource":null,` after
  // serviceTier (+63 bytes).
  readableRecord: { byteLength: 6030, sha256: "ae5afe6b0d843ca06f98a47f0cb7fba8a81a103fa60f2bece23da77484d71ec8" },
  privateEnvelope: { byteLength: 7128, sha256: "24bd1a262c0abef2ea0b70f7ae612d815769c5593042433e5f0a50651688888b" },
  logJsonl: { byteLength: 4449, sha256: "bee2ef46b57482e748c5042aa0d1b9fe76dc4b6db0daad8eb997ab05e5809762" },
} as const;

const digest = (bytes: Uint8Array) => ({ byteLength: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") });
const utf8 = (text: string) => new TextEncoder().encode(text);

async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

let hub: LiveHub | null = null;
afterEach(() => { hub?.close(); hub = null; });

it("the stored replay, checkpoint, readable record and private input envelope match run one's goldens", async () => {
  const clock = new ManualClock();
  clock.advance(STARTED_AT);
  const pending = new Map<string, Uint8Array>(), published = new Map<string, Uint8Array>();
  const writer = (objects: Map<string, Uint8Array>) => ({
    async create(object: ReplayObject) {
      if (objects.has(object.name)) throw new ReplayCreateError(412);
      objects.set(object.name, new Uint8Array(object.body));
    },
  });
  const publicStore = writer(published);
  const logs: string[] = [];
  const handoff = createRecordHandoff({ codeVersion: CAPTURE_COMMIT, store: writer(pending), log: (line) => logs.push(line) });
  hub = new LiveHub({ clock, replayStore: publicStore, captureMatchLogs: true, recordHandoff: handoff, config: DEFAULT_LIVE_CONFIG });
  const service = createRecordService({
    inputs: { list: async () => [...pending.keys()], get: async (name) => pending.get(name) ?? null, createMarker: async () => true, markerReason: async () => null,
      delete: async (name) => { pending.delete(name); } },
    records: createOnlyRecords(publicStore),
    replays: createRecordReplayStore({ publicStore, readPublic: async (id) => published.get(`${id}.bin`) ?? null }),
    codeVersion: CAPTURE_COMMIT, now: () => clock.now(), log: (line) => logs.push(line),
  });

  let state = createMatch(6006, playable(recordedHousePlan({ ...rules27Redesign(), matchTicks: 4 })));
  hub.startMatch(1, state, { lobbyId: "synthetic-fixture-lobby", visibility: "public", rated: false });
  while (state.result === null) {
    expect(state.tick).toBeLessThan(4);
    const commands = state.tick === 0 ? [{ type: "join" as const, agentId: "synthetic-secret-agent", modelLabel: "fixture-agent", thinkingLevel: "high" as const }] : [];
    hub.appendLog(1, tickLine(state.tick, commands));
    const out = step(state, commands);
    clock.advance(100);
    hub.pushTick(1, out);
    state = out.state;
  }
  expect(stateHash(state)).toBe("3eb15f773ded978a"); // re-pinned with the opening food's fine-row move

  // The private checkpoint is handed off at match end; nothing is public yet.
  await until(() => pending.size === 1, "the private input envelope");
  const envelope = [...pending.values()][0]!;
  const input = decodeInput(envelope);
  expect(published.size).toBe(0);
  hub.setNextStart(1, new Date(STARTED_AT + 120_000));
  await service.sweep();
  expect(published.size).toBe(0);
  clock.advance(59_999);
  expect(published.size).toBe(0);
  clock.advance(1);
  await until(() => published.has(`${GOLDEN_ID}.bin`), "the released replay");
  await service.sweep();
  expect([...published.keys()].sort()).toEqual([`${GOLDEN_ID}.bin`, `${GOLDEN_ID}.json`]);
  expect(pending.size).toBe(0);

  // Frames: both copies decompress to run one's exact framed bytes and decoded frames.
  const checkpointFramed = gunzipSync(input.binary), releasedFramed = gunzipSync(published.get(`${GOLDEN_ID}.bin`)!);
  const checkpointFrames = unpackMessages(checkpointFramed).map(decodeMessage);
  const releasedFrames = unpackMessages(releasedFramed).map(decodeMessage);
  expect(checkpointFrames[0]!.full!.match).toBe(GOLDEN_IDENTITY);
  expect(releasedFrames[0]!.full!.match).toBe(GOLDEN_IDENTITY);
  expect(digest(checkpointFramed)).toEqual(GOLDEN.checkpointFramed);
  expect(digest(releasedFramed)).toEqual(GOLDEN.releasedFramed);
  expect(digest(utf8(JSON.stringify(checkpointFrames)))).toEqual(GOLDEN.checkpointDecoded);
  expect(digest(utf8(JSON.stringify(releasedFrames)))).toEqual(GOLDEN.releasedDecoded);

  // The readable record the record service wrote is run one's, byte for byte.
  expect(digest(published.get(`${GOLDEN_ID}.json`)!)).toEqual(GOLDEN.readableRecord);

  // The private input envelope: run one's header, and a checkpoint that repacks to run one's envelope.
  expect({ ...input, binary: undefined, logLines: undefined }).toEqual({ id: GOLDEN_ID, codeVersion: CAPTURE_COMMIT, endedAt: STARTED_AT + 400,
    lobbyId: null, publishAfter: STARTED_AT + 60_400, rated: false, binary: undefined, logLines: undefined });
  expect(digest(utf8(`${input.logLines.join("\n")}\n`))).toEqual(GOLDEN.logJsonl);
  const headerBytes = 4 + new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength).getUint32(0);
  const repacked = await gzipMessages(unpackMessages(checkpointFramed));
  const canonical = new Uint8Array(headerBytes + repacked.byteLength);
  canonical.set(envelope.subarray(0, headerBytes));
  canonical.set(repacked, headerBytes);
  expect(digest(canonical)).toEqual(GOLDEN.privateEnvelope);
  expect(logs).toEqual([]);
});
