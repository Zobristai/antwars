// During a server handover the match client keeps a
// seat call retrying for up to 60 s through transient HTTP statuses, timeouts and refused
// connections, including on a reconnect's initialize and re-join, then
// completes it in the same seat. Past 60 s, and for other HTTP 4xx answers,
// the error is reported as today: lib/mcp.mjs throws `${method} failed: HTTP
// ${status}` for a non-OK answer and lets fetch's own timeout and network
// errors through, and
// the CLI prints `antwars-seat <command>: <message>` and exits 1.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../lib/cli.mjs";
import { QUEUE_STATUS_RETRIES } from "../lib/seat.mjs";
import { fakeClock, freshShell, startFake } from "./fake-server.mjs";

const KEY = "sk-antwars-test-5b21c7d09e44";
const KEY_NAME = "ANTWARS_HOUSE_TEST_SEAT";

// Every case runs on fake time and takes well under a second here; on a heavily loaded machine
// vitest's default 5 s per case was too short.
vi.setConfig({ testTimeout: 60_000 });

const seats = [];
const commands = [];
afterEach(async () => {
  // Vitest does not stop a case's command when the case fails or runs past its timeout, so it can
  // still be running here. Closing the case's fake makes it fail at once on fake time; waiting for
  // it while this case's output capture is still installed keeps whatever it prints out of a later
  // case's capture.
  for (const seat of seats) await seat.fake.close();
  await Promise.allSettled(commands.splice(0));
  for (const seat of seats.splice(0)) rmSync(seat.dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** A configured seat, ready for its first go against the fake. */
async function preparedSeat({ key = KEY, ...fakeOptions } = {}) {
  const clock = fakeClock();
  const fake = await startFake({ key, clock, pairAfterMs: 0, ...fakeOptions });
  const dir = mkdtempSync(join(tmpdir(), "antwars-handover-"));
  writeFileSync(join(dir, "keys.env"), `${KEY_NAME}=${JSON.stringify(key)}\n`);
  const env = { ANTWARS_KEY_FILE: join(dir, "keys.env"), ANTWARS_SEAT_STATE: join(dir, "state"), ANTWARS_ENTRY_URL: fake.url,
    ANTWARS_MIN_CALL_MS: "600", ANTWARS_POLL_MS: "3000" };
  seats.push({ fake, dir });
  const printed = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { printed.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { printed.push(String(chunk)); return true; });
  const cli = (...argv) => {
    const command = main(argv, { env, clock, readStat: freshShell() });
    commands.push(command);
    return command;
  };
  expect(await cli("setup", "--handle", "antwars/test", "--key-name", KEY_NAME, "--mode", "house-1v1",
    "--model-label", "claude-opus-5-5", "--thinking-level", "max")).toBe(0);
  const state = (name) => JSON.parse(readFileSync(join(dir, "state", name), "utf8"));
  return { clock, fake, cli, printed, state, dir };
}

async function joinedSeat(fakeOptions = {}) {
  const s = await preparedSeat(fakeOptions);
  expect(await s.cli("go")).toBe(0);
  return s;
}

function progressEntries(s) {
  return readFileSync(join(s.dir, "state", "progress.log"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line));
}

function httpFailures(s) {
  return progressEntries(s).filter((event) => event.step === "http_failure");
}

/** One agent command: exit code, fake time taken, everything printed, and the requests the fake answered normally. */
async function run(s, ...argv) {
  s.printed.length = 0;
  const before = s.fake.calls.length;
  const start = s.clock.now();
  const exit = await s.cli(...argv);
  return { exit, elapsedMs: s.clock.now() - start, output: s.printed.join(""), calls: s.fake.calls.slice(before).map((c) => c.tool ?? c.method) };
}

/** The observe view as the fake's joined session answers it; a session that has not joined is answered not_joined. */
function expectSeatView(output) {
  expect(JSON.parse(output)).toMatchObject({ view: { colony: 0, squad: [{ antId: 7 }] } });
}

describe.each([500, 502, 504])("a transient HTTP %i during the first join", (status) => {
  it.each(["initialize", "join"])("recovers from one failed %s and joins within the command window", async (on) => {
    const s = await preparedSeat();
    s.fake.outage({ status, ms: 1_000, on, matchOnly: true });
    const result = await run(s, "go");
    expect(result.exit).toBe(0);
    expect(s.state("status.json").step).toBe("joined");
    expect(s.fake.outageHits).toHaveLength(1);
    const [hit] = s.fake.outageHits;
    expect(hit.server).toBe("match");
    expect(hit.tool ?? hit.method).toBe(on);
    expect(s.clock.now() - hit.at).toBeLessThan(60_000);
    expect(s.fake.toolCalls("join")).toHaveLength(1);
    expect(httpFailures(s)).toEqual([]);
  });
});

describe("a successful response ends without the requested reply", () => {
  const noReply = { status: 200, rawBody: ": keepalive\n\n", contentType: "text/event-stream" };

  it("joins after the first match initialize returns an empty 200 without a session header", async () => {
    const s = await preparedSeat();
    s.fake.outage({ status: 200, rawBody: "", ms: 1_000, on: "initialize", matchOnly: true });
    const result = await run(s, "go");
    expect(result.exit).toBe(0);
    expect(s.fake.outageHits).toEqual([expect.objectContaining({ server: "match", method: "initialize", kind: 200 })]);
    expect(s.fake.calls.filter((call) => call.server === "match" && call.method === "initialize")).toHaveLength(1);
    expect(s.fake.toolCalls("join")).toHaveLength(1);
    expect(s.state("status.json").step).toBe("joined");
    expect(s.clock.now() - s.fake.outageHits[0].at).toBeLessThan(60_000);
  });

  it("still fails immediately on an empty entry initialize without a session header", async () => {
    const s = await preparedSeat();
    s.fake.outage({ status: 200, rawBody: "", ms: 1_000, on: "initialize" });
    const result = await run(s, "go");
    expect(result.exit).toBe(1);
    expect(result.output).toContain("initialize failed: HTTP 200");
    expect(s.fake.outageHits).toEqual([expect.objectContaining({ server: "entry", method: "initialize", kind: 200 })]);
  });

  it("joins with the original call id after a truncated JSON reply", async () => {
    const s = await preparedSeat();
    s.fake.outage({ status: 200, rawBody: '{"jsonrpc":"2.0","id":', contentType: "application/json", ms: 1_000, on: "join", matchOnly: true });
    const result = await run(s, "go");
    expect(result.exit).toBe(0);
    expect(s.fake.outageHits).toHaveLength(1);
    const [lost] = s.fake.outageHits;
    expect(lost.callId).toMatch(/\S/);
    expect(s.fake.toolCalls("join")).toEqual([expect.objectContaining({ callId: lost.callId })]);
    expect(s.state("status.json").step).toBe("joined");
    expect(s.clock.now() - lost.at).toBeLessThan(60_000);
  });

  it("finishes the first join through a reply-less stream, a 503 and a forgotten session", async () => {
    const s = await preparedSeat();
    s.fake.outage({ ...noReply, ms: 1_000, on: "join", matchOnly: true });
    s.fake.outage({ status: 503, ms: 1_000, on: "join", matchOnly: true });
    // The replacement server does not know the session that opened the stream.
    s.clock.onAdvance(() => { if (s.fake.outageHits.length === 1) s.fake.expireSessions(); });
    const result = await run(s, "go");
    expect(result.exit).toBe(0);
    expect(s.fake.outageHits.map((hit) => hit.kind)).toEqual([200, 503]);
    const [lost, retried] = s.fake.outageHits;
    expect(lost.callId).toEqual(expect.any(String));
    expect(retried.callId).toBe(lost.callId);
    expect(retried.at - lost.at).toBeGreaterThanOrEqual(1_000);
    expect(progressEntries(s).filter((e) => e.step === "session_gone").map((e) => e.method)).toEqual(["tools/call"]);
    const joins = s.fake.toolCalls("join");
    expect(joins).toHaveLength(2); // The fresh session's re-join, then the original command.
    expect(joins[1].callId).toBe(lost.callId);
    expect(s.state("status.json").step).toBe("joined");
    expect(s.clock.now() - lost.at).toBeLessThan(60_000);
  });

  it("repeats the handshake and resends the same rejoin if its reply and session are lost", async () => {
    const s = await joinedSeat();
    s.fake.expireSessions(); // The saved observe session is gone, so a rejoin is needed.
    s.fake.outage({ ...noReply, ms: 1_000, on: "join" });
    let replaced = false;
    s.clock.onAdvance(() => {
      if (!replaced && s.fake.outageHits.length) {
        replaced = true;
        s.fake.expireSessions(); // The new session is retired during that rejoin.
      }
    });
    const result = await run(s, "observe", "--raw");
    expect(result.exit).toBe(0);
    expectSeatView(result.output);
    expect(result.calls).toEqual(["initialize", "initialize", "join", "observe"]);
    const [lost] = s.fake.outageHits;
    expect(lost.callId).toEqual(expect.any(String));
    expect(s.fake.toolCalls("join").at(-1).callId).toBe(lost.callId);
    expect(result.elapsedMs).toBeLessThan(60_000);
  });

  it("does not send an order past its deadline when not_applied follows a missing reply", async () => {
    const s = await joinedSeat({ notApplied: { tool: "order", times: 1, retryAfterMs: 70_000 } });
    s.fake.outage({ ...noReply, ms: 1_000, on: "order" });
    const result = await run(s, "order", "--ants", "[1,2]", "--tileX", "7", "--tileY", "1");
    expect(result.exit).toBe(1);
    expect(result.output).toContain("timeout");
    expect(s.clock.now() - s.fake.outageHits[0].at).toBe(60_000);
    expect(s.fake.toolCalls("order")).toHaveLength(1); // Only the not_applied response.
    expect(s.fake.orders()).toEqual([]);
  });

  it("reports the missing reply when empty responses exhaust the original deadline", async () => {
    const s = await joinedSeat();
    s.fake.outage({ status: 204, rawBody: "", ms: 120_000, on: "observe" });
    const result = await run(s, "observe");
    expect(result.exit).toBe(1);
    expect(result.output).toBe("antwars-seat observe: tools/call: no JSON-RPC reply in response\n");
    const hits = s.fake.outageHits;
    expect(hits.length).toBeGreaterThan(1);
    expect(s.clock.now() - hits[0].at).toBe(60_000);
    expect(hits.at(-1).at - hits[0].at).toBeLessThan(60_000);
  });

  it("does not retry a reply-less entry response", async () => {
    const s = await joinedSeat();
    s.fake.outage({ ...noReply, ms: 60_000, on: "queue_status" });
    const result = await run(s, "leave");
    expect(result.exit).toBe(1);
    expect(result.output).toBe("antwars-seat leave: tools/call: no JSON-RPC reply in response\n");
    expect(s.fake.outageHits).toHaveLength(1);
  });
});

describe("terminal match HTTP failures", () => {
  it("keeps a short-key seat playable and omits the failure body from logs and status", async () => {
    const key = "Q~!";
    const s = await joinedSeat({ key });
    s.fake.outage({ status: 403, ms: 1, on: "observe", payload: `test-response-marker: ${key}` });
    expect((await run(s, "observe")).exit).toBe(1);
    const failures = httpFailures(s);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ status: 403, note: expect.stringContaining("body omitted") });
    expect(failures[0]).not.toHaveProperty("bodyExcerpt");
    const status = await run(s, "status");
    expect(status.exit).toBe(0);
    for (const output of [readFileSync(join(s.dir, "state", "progress.log"), "utf8"),
      readFileSync(join(s.dir, "state", "status.json"), "utf8"), status.output]) {
      expect(output).not.toContain(key);
      expect(output).not.toContain("test-response-marker");
    }
  });

  it("logs only the standard 503 phrase for a short-key seat", async () => {
    const key = "Q~!";
    const marker = "test-response-marker";
    const s = await joinedSeat({ key });
    s.fake.outage({ status: 503, ms: 120_000, on: "observe", payload: `${marker}: Service Unavailable (${key})` });
    const observe = await run(s, "observe");
    expect(observe.exit).toBe(1);
    expect(httpFailures(s)).toEqual([expect.objectContaining({ status: 503, bodyExcerpt: "Service Unavailable" })]);
    const status = await run(s, "status");
    expect(status.exit).toBe(0);
    for (const output of [readFileSync(join(s.dir, "state", "progress.log"), "utf8"),
      readFileSync(join(s.dir, "state", "status.json"), "utf8"), observe.output, status.output]) {
      expect(output).not.toContain(key);
      expect(output).not.toContain(marker);
    }
  });

  it("omits the standard 502 phrase when it contains the seat key", async () => {
    const key = "Bad";
    const s = await joinedSeat({ key });
    s.fake.outage({ status: 502, ms: 120_000, on: "observe", payload: "Bad Gateway" });
    const observe = await run(s, "observe");
    expect(observe.exit).toBe(1);
    const failures = httpFailures(s);
    expect(failures).toEqual([expect.objectContaining({ status: 502, note: "Response body omitted." })]);
    expect(failures[0]).not.toHaveProperty("bodyExcerpt");
    const status = await run(s, "status");
    expect(status.exit).toBe(0);
    for (const output of [readFileSync(join(s.dir, "state", "progress.log"), "utf8"),
      readFileSync(join(s.dir, "state", "status.json"), "utf8"), observe.output, status.output]) {
      expect(output).not.toContain(key);
    }
  });

  it("omits an unrecognized failure body containing a JSON-escaped seat key", async () => {
    const s = await joinedSeat();
    const encoded = "\\u0073" + KEY.slice(1);
    const rawBody = `{"detail":"${encoded}"}`;
    expect(JSON.parse(rawBody).detail).toBe(KEY);
    s.fake.outage({ status: 403, ms: 1, on: "observe", rawBody });
    expect((await run(s, "observe")).exit).toBe(1);
    const failures = httpFailures(s);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ status: 403, note: "Response body omitted." });
    expect(failures[0]).not.toHaveProperty("bodyExcerpt");
    const status = await run(s, "status");
    expect(status.exit).toBe(0);
    for (const output of [readFileSync(join(s.dir, "state", "progress.log"), "utf8"),
      readFileSync(join(s.dir, "state", "status.json"), "utf8"), status.output]) {
      expect(output).not.toContain(KEY.slice(1)); // common to the plain and escaped spelling
    }
  });

  it("appends a failure after match_over without replacing the terminal status", async () => {
    const s = await joinedSeat({ matchOverAfterObserves: 1 });
    expect((await run(s, "observe")).exit).toBe(0);
    const before = s.state("status.json");
    expect(before.step).toBe("match_over");
    s.fake.outage({ status: 403, ms: 1, on: "observe", payload: "Forbidden" });
    expect((await run(s, "observe")).exit).toBe(1);
    expect(httpFailures(s)).toEqual([expect.objectContaining({ status: 403, bodyExcerpt: "Forbidden" })]);
    expect(s.state("status.json")).toEqual(before);
    expect((await run(s, "observe")).exit).toBe(0);
    expect(s.state("status.json")).toEqual(before);
  });

  it("still records an ordinary leave_nothing update after match_over", async () => {
    const s = await joinedSeat({ matchOverAfterObserves: 1 });
    expect((await run(s, "observe")).exit).toBe(0);
    expect(s.state("status.json").step).toBe("match_over");
    expect((await run(s, "leave")).exit).toBe(0);
    expect(s.state("status.json")).toMatchObject({ step: "leave_nothing", queue: "matched" });
    expect(progressEntries(s).at(-1).step).toBe("leave_nothing");
  });

  it("keeps retry and recovery notices in history after match_over", async () => {
    const s = await joinedSeat({ matchOverAfterObserves: 1 });
    expect((await run(s, "observe")).exit).toBe(0);
    const before = s.state("status.json");
    expect(before.step).toBe("match_over");
    const seenDuringRetry = [];
    s.clock.onAdvance(() => seenDuringRetry.push(s.state("status.json")));
    s.fake.outage({ status: 502, ms: 1_000, on: "observe" });
    expect((await run(s, "observe")).exit).toBe(0);
    expect(progressEntries(s).slice(-2).map((e) => e.step)).toEqual(["server_unavailable", "server_available"]);
    expect(seenDuringRetry.length).toBeGreaterThan(0);
    for (const state of seenDuringRetry) expect(state).toEqual(before);
    expect(s.state("status.json")).toEqual(before);
  });

  it.each(["initialize", "notifications/initialized", "join"])("logs only known HTTP text from the last response to %s", async (on) => {
    const s = await preparedSeat();
    const prefix = "x".repeat(244);
    s.fake.outage({ status: 502, ms: 1_000, on, matchOnly: true, payload: "first attempt" });
    s.fake.outage({ status: 504, ms: 120_000, on, matchOnly: true, payload: prefix + KEY + "Gateway Timeout" });
    const result = await run(s, "go");
    expect(result.exit).toBe(1);
    expect(s.clock.now() - s.fake.outageHits[0].at).toBeLessThanOrEqual(60_000);
    expect(s.fake.outageHits.at(-1).kind).toBe(504);
    expect(httpFailures(s)).toEqual([expect.objectContaining({
      server: "match", method: on === "join" ? "tools/call" : on, status: 504, bodyExcerpt: "Gateway Timeout",
    })]);
  });
});

// [what the server does, fake outage, today's error message when a tools/call meets it]
const OUTAGES = [
  ["answers HTTP 503", { status: 503 }, "tools/call failed: HTTP 503"],
  ["answers HTTP 429", { status: 429 }, "tools/call failed: HTTP 429"],
  ["times out", { hold: true }, "The operation was aborted due to timeout"],
  ["refuses connections", { refuse: true }, "fetch failed"],
];

describe.each(OUTAGES)("while the match server %s", (_label, outage, todayError) => {
  it("a seat call keeps retrying and, once the server answers within 60 s, completes in the same seat with no error", async () => {
    const s = await joinedSeat();
    s.fake.outage({ ...outage, ms: 45_000 });
    const r = await run(s, "observe", "--raw");
    expect(r.exit).toBe(0);
    expectSeatView(r.output);
    expect(r.calls).toEqual(["observe"]);
    expect(s.fake.outageHits.length).toBeGreaterThanOrEqual(outage.refuse ? 1 : 2);
    expect(r.elapsedMs).toBeGreaterThanOrEqual(45_000);
    expect(r.elapsedMs).toBeLessThan(60_000);
  });

  it.each(["initialize", "join"])("a reconnect whose %s meets it keeps retrying, re-joins the same seat by key and completes the call", async (on) => {
    const s = await joinedSeat();
    s.fake.expireSessions();
    s.fake.outage({ ...outage, ms: 45_000, on });
    const r = await run(s, "observe", "--raw");
    expect(r.exit).toBe(0);
    expectSeatView(r.output);
    expect(r.calls).toEqual(["initialize", "join", "observe"]);
    expect(s.fake.toolCalls("join").at(-1).args.key).toBe(KEY);
    expect(s.fake.outageHits.map((hit) => hit.tool ?? hit.method)).toContain(on);
    // The re-join is logged, then the completed observe of the started match moves status on to match_started.
    expect(readFileSync(join(s.dir, "state", "progress.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line).step).slice(-2)).toEqual(["rejoined", "match_started"]);
    expect(r.elapsedMs).toBeGreaterThanOrEqual(45_000);
    expect(r.elapsedMs).toBeLessThan(60_000);
  });

  it("past 60 s the call reports the error as today", async () => {
    const s = await joinedSeat();
    s.fake.outage({ ...outage, ms: 120_000 });
    const r = await run(s, "observe", "--raw");
    expect(r.exit).toBe(1);
    expect(r.output).toBe(`antwars-seat observe: ${todayError}\n`);
    expect(r.calls).toEqual([]);
    expect(r.elapsedMs).toBeGreaterThanOrEqual(59_000);
    expect(r.elapsedMs).toBeLessThanOrEqual(61_000);
  });
});

describe("the 60 s window is one per command", () => {
  it("a reconnect's initialize still failing past 60 s reports the error as today", async () => {
    const s = await joinedSeat();
    s.fake.expireSessions();
    s.fake.outage({ status: 503, ms: 120_000, on: "initialize" });
    const r = await run(s, "observe");
    expect(r.exit).toBe(1);
    expect(r.output).toBe("antwars-seat observe: initialize failed: HTTP 503\n");
    expect(r.elapsedMs).toBeLessThanOrEqual(61_000);
  });

  it("the re-join shares the call's deadline: 35 s on initialize and then 35 s on join is past 60 s", async () => {
    const s = await joinedSeat();
    s.fake.expireSessions();
    s.fake.outage({ status: 503, ms: 35_000, on: "initialize" });
    s.fake.outage({ status: 503, ms: 35_000, on: "join" });
    const r = await run(s, "observe");
    expect(r.exit).toBe(1);
    expect(r.output).toBe("antwars-seat observe: tools/call failed: HTTP 503\n");
    expect(r.calls).toEqual(["initialize"]);
    expect(r.elapsedMs).toBeLessThanOrEqual(61_000);
  });

  it("nothing is sent once the deadline has passed: a re-join due after a 59 s initialize outage is not sent and the call reports the timeout", async () => {
    const s = await joinedSeat();
    s.fake.expireSessions();
    s.fake.outage({ hold: true, ms: 59_000, on: "initialize" });
    s.fake.outage({ hold: true, ms: 120_000, on: "join" });
    const r = await run(s, "observe");
    expect(r.exit).toBe(1);
    expect(r.output).toBe("antwars-seat observe: The operation was aborted due to timeout\n");
    expect(r.calls).toEqual(["initialize"]);
    expect(s.fake.outageHits.filter((hit) => hit.tool === "join")).toEqual([]);
    // First send after 600 ms call spacing, deadline 60 s later; the re-join's turn comes one spacing after initialize.
    expect(r.elapsedMs).toBeLessThan(600 + 60_000 + 600);
  });

  it("a resend the server asked for earlier does not lift the deadline for a later reconnect: its call is not sent past it", async () => {
    const s = await joinedSeat({ notApplied: { tool: "rules", times: 1, retryAfterMs: 1_000 } });
    const before = s.fake.calls.length;
    let armed = false;
    // On the wait after the not_applied answer: the server forgets the session, then holds initialize and the call.
    s.clock.onAdvance(async () => {
      if (armed || !s.fake.calls.slice(before).some((call) => call.tool === "rules")) return;
      armed = true;
      s.fake.expireSessions();
      s.fake.outage({ hold: true, ms: 57_400, on: "initialize" });
      s.fake.outage({ hold: true, ms: 120_000, on: "rules" });
    });
    const r = await run(s, "rules");
    expect(armed).toBe(true);
    expect(r.exit).toBe(1);
    expect(r.output).toBe("antwars-seat rules: The operation was aborted due to timeout\n");
    expect(s.fake.outageHits.filter((hit) => hit.tool === "rules")).toEqual([]);
    expect(r.elapsedMs).toBeLessThan(600 + 60_000 + 600);
  });

  it("lobby_loading in a re-join keeps its own bound past 60 s, then the call completes", async () => {
    const s = await joinedSeat();
    s.fake.expireSessions();
    s.fake.setLobbyLoading(70);
    const r = await run(s, "observe", "--raw");
    expect(r.exit).toBe(0);
    expectSeatView(r.output);
    expect(r.calls.filter((call) => call === "join")).toHaveLength(71);
    expect(r.elapsedMs).toBeGreaterThan(70_000);
  });

  it("a tools listing also rides out a 503", async () => {
    const s = await joinedSeat();
    s.fake.outage({ status: 503, ms: 20_000 });
    const r = await run(s, "tools");
    expect(r.exit).toBe(0);
    expect(r.output).toContain("order --ants --tileX? --tileY?");
  });
});

// Once a command has met a 503, 429, timeout or
// refused connection, a re-join's lobby_loading answer no longer lifts its 60 s deadline. Before, a lobby_loading resend
// due after the deadline was still sent with a fresh 30 s timeout, so an unanswered send reported at about 90 s.
describe("a reconnect that meets both a transient failure and lobby_loading keeps the 60 s deadline", () => {
  it("503 on the re-join, then three lobby_loading answers, then a re-join with no answer: nothing is sent past 60 s and the call reports the timeout", async () => {
    const s = await joinedSeat();
    const before = s.fake.calls.length;
    s.fake.expireSessions();
    // From the call's first send: the re-join starts at 1.8 s and meets HTTP 503 until 57.8 s, then lobby_loading at
    // 57.8 s, 58.8 s and 59.8 s; any later join is held unanswered.
    s.fake.outage({ status: 503, ms: 56_000, on: "join" });
    s.fake.setLobbyLoading(3);
    let armed = false;
    s.clock.onAdvance(async () => {
      if (armed || s.fake.calls.slice(before).filter((call) => call.tool === "join").length < 3) return;
      armed = true;
      s.fake.outage({ hold: true, ms: 120_000, on: "join" });
    });
    const r = await run(s, "observe");
    expect(armed).toBe(true);
    expect(r.exit).toBe(1);
    expect(r.output).toBe("antwars-seat observe: The operation was aborted due to timeout\n");
    expect(r.calls).toEqual(["initialize", "join", "join", "join"]);
    expect(s.fake.toolCalls("join").slice(-3).map((call) => call.result.structuredContent.error.code)).toEqual(Array(3).fill("lobby_loading"));
    expect(s.fake.outageHits.filter((hit) => hit.kind === 503).length).toBeGreaterThanOrEqual(2);
    expect(s.fake.outageHits.filter((hit) => hit.kind === "hold")).toEqual([]);
    expect(r.elapsedMs).toBeLessThan(600 + 60_000 + 600);
  });

  it("lobby_loading on the re-join, then 503 until just before 60 s, then the call: the call is not sent past 60 s and reports the timeout", async () => {
    const s = await joinedSeat();
    const before = s.fake.calls.length;
    s.fake.expireSessions();
    s.fake.setLobbyLoading(1);
    let armed = false;
    // After the re-join's lobby_loading answer (1.8 s from the call's first send): HTTP 503 on join until 59.8 s, when
    // the re-join succeeds; the call that completes the reconnect is due after 60 s and would be held unanswered.
    s.clock.onAdvance(async () => {
      if (armed || !s.fake.calls.slice(before).some((call) => call.tool === "join")) return;
      armed = true;
      s.fake.outage({ status: 503, ms: 57_000, on: "join" });
      s.fake.outage({ hold: true, ms: 120_000, on: "observe" });
    });
    const r = await run(s, "observe");
    expect(armed).toBe(true);
    expect(r.exit).toBe(1);
    expect(r.output).toBe("antwars-seat observe: The operation was aborted due to timeout\n");
    expect(r.calls).toEqual(["initialize", "join", "join"]);
    expect(s.fake.toolCalls("join").at(-1).args.key).toBe(KEY);
    expect(s.fake.outageHits.filter((hit) => hit.kind === 503).length).toBeGreaterThanOrEqual(2);
    expect(s.fake.outageHits.filter((hit) => hit.kind === "hold")).toEqual([]);
    expect(r.elapsedMs).toBeLessThan(600 + 60_000 + 600);
  });
});

describe("other HTTP 4xx answers", () => {
  it.each([400, 401, 403, 405, 409, 413])("HTTP %i is reported as today and not retried", async (status) => {
    const s = await joinedSeat();
    s.fake.outage({ status, ms: 60_000 });
    const r = await run(s, "observe");
    expect(r.exit).toBe(1);
    expect(r.output).toBe(`antwars-seat observe: tools/call failed: HTTP ${status}\n`);
    expect(s.fake.outageHits).toHaveLength(1);
    // The fake body says `HTTP <number>`, not the standard reason phrase.
    const failures = httpFailures(s);
    expect(failures).toEqual([expect.objectContaining({ status, note: "Response body omitted." })]);
    expect(failures[0]).not.toHaveProperty("bodyExcerpt");
    expect(r.elapsedMs).toBeLessThan(1_000);
  });
});

// Another instance takes the slot between a reconnect's initialize and its initialized notification:
// the notification reaches a server that does not know the session, which answers HTTP 404.
describe("a 404 to the initialized notification", () => {
  it("starts the handshake again with a fresh initialize, re-joins the same seat by key and completes the call", async () => {
    const s = await joinedSeat();
    s.fake.expireSessions();
    s.fake.forgetInitialized(1);
    const r = await run(s, "observe", "--raw");
    expect(r.exit).toBe(0);
    expectSeatView(r.output);
    expect(r.calls).toEqual(["initialize", "notifications/initialized", "initialize", "join", "observe"]);
    expect(s.fake.toolCalls("join").at(-1).args.key).toBe(KEY);
    const steps = readFileSync(join(s.dir, "state", "progress.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(steps.filter((line) => line.step === "session_gone").map((line) => line.method)).toEqual(["tools/call", "notifications/initialized"]);
    // The re-join is logged, then the completed observe of the started match moves status on to match_started.
    expect(readFileSync(join(s.dir, "state", "progress.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line).step).slice(-2)).toEqual(["rejoined", "match_started"]);
    expect(r.elapsedMs).toBeLessThan(60_000);
  });

  it("keeps starting it again only until the command's 60 s deadline, then reports the timeout", async () => {
    const s = await joinedSeat();
    s.fake.expireSessions();
    s.fake.forgetInitialized(Infinity);
    const r = await run(s, "observe");
    expect(r.exit).toBe(1);
    expect(r.output).toBe("antwars-seat observe: The operation was aborted due to timeout\n");
    expect(r.calls.filter((call) => call === "join" || call === "observe")).toEqual([]);
    expect(r.elapsedMs).toBeLessThanOrEqual(61_000);
  });

  it("on the entry client is reported at once, as before", async () => {
    const s = await joinedSeat();
    s.fake.forgetInitialized(1);
    const r = await run(s, "leave");
    expect(r.exit).toBe(1);
    expect(r.output).toBe("antwars-seat leave: initialized notification failed: HTTP 404\n");
    expect(r.calls.filter((call) => call === "initialize")).toHaveLength(1);
  });
});

describe("the entry client keeps today's behaviour", () => {
  it.each([429, 500, 502, 503, 504])("an entry call answered HTTP %i is reported at once, not retried", async (status) => {
    const s = await joinedSeat();
    s.fake.outage({ status, ms: 60_000, on: "queue_status" });
    const r = await run(s, "leave");
    expect(r.exit).toBe(1);
    expect(r.output).toBe(`antwars-seat leave: tools/call failed: HTTP ${status}\n`);
    expect(httpFailures(s)).toEqual([]);
    expect(s.fake.outageHits).toHaveLength(1);
  });
});

// go's wait for a pairing polls queue_status at the entry point. A transient failure there (the OUTAGES above) is read
// again on the next poll, up to QUEUE_STATUS_RETRIES failures in a row; nothing is rejoined or renewed meanwhile. A
// refusal, or any other answer, still ends the wait at once.
describe("go's wait rides out a transient queue_status failure, within a bound", () => {
  /** The outage takes the polls after the baseline queue_status; a held poll costs one 30 s attempt timeout. */
  const pollOutage = (outage, ms) => ({ ...outage, ms, on: "queue_status", after: 1 });
  const failedPolls = (s) => progressEntries(s).filter((event) => event.step === "queue_status_failed");
  /** Past its one join_queue, go only read at the entry point: no rejoin, renewal or leave. */
  const expectOnlyPolled = (s) => {
    const reads = new Set(["queue_status", "join_queue", "read_lobby", "locate_match"]);
    expect(s.fake.calls.filter((c) => c.server === "entry" && c.tool && !reads.has(c.tool))).toEqual([]);
    expect(s.fake.toolCalls("join_queue")).toHaveLength(1);
  };
  /** The command's last printed line: its error, after any step lines such as wait_link. */
  const lastLine = (r) => r.output.trimEnd().split("\n").at(-1);

  it.each(OUTAGES)("a poll that %s is read again on the next poll and go joins", async (_label, outage) => {
    const s = await preparedSeat({ pairAfterMs: 300_000 });
    s.fake.outage(pollOutage(outage, outage.hold ? 100_000 : 15_000));
    const r = await run(s, "go");
    expect(r.exit).toBe(0);
    expect(s.state("status.json").step).toBe("joined");
    expect(failedPolls(s).length).toBeGreaterThanOrEqual(1);
    expect(failedPolls(s).length).toBeLessThanOrEqual(QUEUE_STATUS_RETRIES);
    expect(s.fake.outageHits[0].tool).toBe("queue_status");
    expectOnlyPolled(s);
  });

  it.each(OUTAGES)("a poll that %s past the bound ends go after QUEUE_STATUS_RETRIES retries", async (_label, outage, todayError) => {
    const s = await preparedSeat({ pairAfterMs: null });
    s.fake.outage(pollOutage(outage, 3_600_000));
    const r = await run(s, "go");
    expect(r.exit).toBe(1);
    expect(lastLine(r)).toBe(`antwars-seat go: queue_status failed ${QUEUE_STATUS_RETRIES + 1} times in a row (last: ${todayError}); go did not leave the queue: run go again to keep waiting`);
    expect(failedPolls(s)).toHaveLength(QUEUE_STATUS_RETRIES);
    expect(failedPolls(s).map((event) => event.queueStatusFailed.failedPolls)).toEqual(Array.from({ length: QUEUE_STATUS_RETRIES }, (_, i) => i + 1));
    expectOnlyPolled(s);
  });

  it("a successful poll starts the count again", async () => {
    const s = await preparedSeat({ pairAfterMs: 300_000 });
    // Two spans of failed polls, each shorter than the bound but longer than it together, with good polls between.
    s.fake.outage(pollOutage({ status: 503 }, 24_000));
    s.fake.outage({ status: 503, ms: 24_000, on: "queue_status", after: 3 });
    const r = await run(s, "go");
    expect(r.exit).toBe(0);
    expect(failedPolls(s).length).toBeGreaterThan(QUEUE_STATUS_RETRIES);
    expect(Math.max(...failedPolls(s).map((event) => event.queueStatusFailed.failedPolls))).toBeLessThanOrEqual(QUEUE_STATUS_RETRIES);
    expectOnlyPolled(s);
  });

  it.each([
    ["is refused (invalid_key)", { refuseQueueStatus: { after: 1, error: "invalid_key" } }, null, "queue_status refused: invalid_key (Refused.)"],
    ["answers HTTP 403", {}, { status: 403 }, "tools/call failed: HTTP 403"],
  ])("a poll that %s ends go at once", async (_label, fakeOptions, outage, error) => {
    const s = await preparedSeat({ pairAfterMs: null, ...fakeOptions });
    if (outage) s.fake.outage(pollOutage(outage, 3_600_000));
    const r = await run(s, "go");
    expect(r.exit).toBe(1);
    expect(lastLine(r)).toBe(`antwars-seat go: ${error}`);
    expect(failedPolls(s)).toEqual([]);
    // The baseline and the one failed poll: nothing is sent after it.
    expect(s.fake.toolCalls("queue_status").length + s.fake.outageHits.length).toBe(2);
    expectOnlyPolled(s);
  });
});
