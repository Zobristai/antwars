// One game command per shell command: a game command (any match tool other
// than observe and rules) started by the same shell command as an earlier one
// is refused without being sent, and so is one whose shell command runs a
// sleep, another timed wait or a loop; a game command in its own shell command is sent.
// Each shell command here is a real `bash -c` started in a new process
// session, as a seat's shell runs each command; the harness is the real bin.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { claimGameCommand, isGameCommand, refusalMessage, rememberShellText, shellCommandKey } from "../lib/guard.mjs";
import { startFake, statLine } from "./fake-server.mjs";

const KEY = "a".repeat(24); // a stand-in seat key
const KEY_NAME = "ANTWARS_HOUSE_TEST_SEAT";
const BIN = fileURLToPath(new URL("../bin/antwars-seat", import.meta.url));
const REFUSED = "refused, not sent: this shell command has already sent a game command";
const linux = existsSync("/proc/self/stat");

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

/** A seat joined to a fake match through go; shell(script) runs one shell command in a new session. */
async function joinedSeat() {
  const fake = await startFake({ key: KEY, pairAfterMs: 0 });
  const dir = mkdtempSync(join(tmpdir(), "antwars-seat-one-"));
  cleanups.push(async () => {
    if (existsSync(join(dir, ".antwars-seat", "state"))) writeFileSync(join(dir, ".antwars-seat", "state", "observer.stop"), "stop\n");
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "keys.env"), `${KEY_NAME}=${JSON.stringify(KEY)}\n`);
  const env = { ...process.env, ANTWARS_KEY_FILE: join(dir, "keys.env"), ANTWARS_ENTRY_URL: fake.url, ANTWARS_MIN_CALL_MS: "0",
    ANTWARS_POLL_MS: "20", S: `${process.execPath} ${BIN}` };
  const shell = (script) => new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", script], { cwd: dir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
  const setup = await shell(`$S setup --handle antwars/test --key-name ${KEY_NAME} --mode house-1v1 --model-label m --thinking-level high && $S go`);
  expect(setup.code).toBe(0);
  const state = (name) => readFileSync(join(dir, ".antwars-seat", "state", name), "utf8");
  return { fake, dir, env, shell, state };
}

const ORDER = (n) => `$S order --ants '[${n}]'`;
const refusals = (output) => output.split(REFUSED).length - 1;

describe.runIf(linux)("one game command per shell command (real shells)", () => {
  it("a game command in each of two separate shell commands is sent both times", async () => {
    const s = await joinedSeat();
    expect((await s.shell(ORDER(1))).code).toBe(0);
    expect((await s.shell(ORDER(2))).code).toBe(0);
    expect(s.fake.orders()).toEqual([{ ants: [1] }, { ants: [2] }]);
  }, 30_000);

  const FORMS = [
    { name: "a ; chain", script: `${ORDER(1)}; ${ORDER(2)}`, refused: 1 },
    { name: "an && chain (order then pick_nest)", script: `${ORDER(1)} && $S pick_nest --tileX 3 --tileY 1`, refused: 1 },
    { name: "background jobs started together", script: `${ORDER(1)} & ${ORDER(2)} & ${ORDER(3)} & wait`, refused: 2 },
    { name: "nohup background jobs", script: `nohup ${ORDER(1)} > n1.out 2>&1 & nohup ${ORDER(2)} > n2.out 2>&1 & wait; cat n1.out n2.out`, refused: 1 },
    { name: "wrapper shells (bash -c, sh -c)", script: `bash -c "${ORDER(1)}"; sh -c "${ORDER(2)}; :"`, refused: 1 },
    { name: "the generic call form", script: `$S call order '{"ants":[1]}'; $S call order '{"ants":[2]}'`, refused: 1 },
  ];

  it.each(FORMS)("$name: exactly one game command is sent and the rest are refused, saying why", async ({ script, refused }) => {
    const s = await joinedSeat();
    const run = await s.shell(script);
    expect(s.fake.orders().length + s.fake.toolCalls("pick_nest").length).toBe(1);
    expect(refusals(run.output)).toBe(refused);
    expect(run.output).toContain("one game command (any match tool other than observe and rules) per shell command");
  }, 30_000);

  it("a script file and a node script spawning the harness: one game command sent, the rest refused", async () => {
    const s = await joinedSeat();
    writeFileSync(join(s.dir, "play.sh"), `${ORDER(1)}\n${ORDER(2)}\n${ORDER(3)}\n`);
    writeFileSync(join(s.dir, "play.mjs"), `import { spawnSync } from "node:child_process";
for (const n of [4, 5]) {
  const r = spawnSync(process.execPath, [${JSON.stringify(BIN)}, "order", "--ants", "[" + n + "]"], { encoding: "utf8" });
  process.stdout.write(r.stdout + r.stderr);
}
`);
    const script = await s.shell("sh ./play.sh");
    expect(s.fake.orders()).toEqual([{ ants: [1] }]);
    expect(refusals(script.output)).toBe(2);
    const node = await s.shell("node ./play.mjs");
    expect(s.fake.orders()).toEqual([{ ants: [1] }, { ants: [4] }]);
    expect(refusals(node.output)).toBe(1);
  }, 30_000);

  it("observe and rules are never refused or counted, before or after the game command", async () => {
    const s = await joinedSeat();
    const run = await s.shell(`$S observe; echo "x:$?"; $S rules; echo "x:$?"; ${ORDER(1)}; echo "x:$?"; $S observe; echo "x:$?"; `
      + `$S board; echo "x:$?"; $S rules; echo "x:$?"; $S call observe; echo "x:$?"; $S call rules; echo "x:$?"`);
    expect(run.output.match(/x:\d+/g)).toEqual(Array(8).fill("x:0"));
    expect(s.fake.orders()).toHaveLength(1);
    expect(s.fake.toolCalls("observe").filter((c) => c.server === "match")).toHaveLength(4);
    expect(s.fake.toolCalls("rules")).toHaveLength(3);
  }, 30_000);

  it("a refused game command is logged in progress.log with the tool and reason only; nothing about the key is logged", async () => {
    const s = await joinedSeat();
    await s.shell(`${ORDER(1)}; $S pick_nest --tileX 3 --tileY 1`);
    const refused = s.state("progress.log").trim().split("\n").map((line) => JSON.parse(line)).filter((line) => line.step === "game_command_refused");
    expect(refused).toHaveLength(1);
    expect(Object.keys(refused[0]).sort()).toEqual(["at", "reason", "step", "tool"]);
    expect(refused[0]).toMatchObject({ tool: "pick_nest", reason: "second_in_shell_command" });
    expect(s.state("progress.log")).not.toContain(KEY);
  }, 30_000);

  it("the observer's own calls are not counted: a game command in the shell command that started it is sent, and the observer sends only observe", async () => {
    const s = await joinedSeat();
    const before = s.fake.calls.length;
    const run = await s.shell(`$S observer start --interval 1; ${ORDER(1)}`);
    expect(run.code).toBe(0);
    expect(s.fake.orders()).toEqual([{ ants: [1] }]);
    for (let i = 0; i < 100 && s.fake.toolCalls("observe").filter((c) => c.server === "match").length < 2; i += 1) await new Promise((r) => setTimeout(r, 50));
    expect((await s.shell(ORDER(2))).code).toBe(0);
    expect((await s.shell("$S observer stop")).code).toBe(0);
    const tools = s.fake.calls.slice(before).filter((c) => c.server === "match" && c.tool).map((c) => c.tool);
    expect(new Set(tools)).toEqual(new Set(["observe", "order"]));
    expect(tools.filter((t) => t === "order")).toHaveLength(2);
    expect(tools.filter((t) => t === "observe").length).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it("many processes of one shell command racing for the claim: exactly one game command is sent", async () => {
    const s = await joinedSeat();
    const jobs = Array.from({ length: 8 }, (_, i) => `${ORDER(i + 1)} &`);
    const run = await s.shell(`${jobs.join(" ")} wait`);
    expect(s.fake.orders()).toHaveLength(1);
    expect(refusals(run.output)).toBe(7);
  }, 30_000);

  it("commands typed one after another into one long-lived shell share its session: only its first game command is sent", async () => {
    const s = await joinedSeat();
    const shell = spawn("bash", ["-s"], { cwd: s.dir, env: s.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    shell.stdout.on("data", (chunk) => { output += chunk; });
    shell.stderr.on("data", (chunk) => { output += chunk; });
    const closed = new Promise((resolve) => shell.on("close", resolve));
    const typed = async (line, marker) => {
      shell.stdin.write(`${line}; echo ${marker}\n`);
      for (let i = 0; i < 200 && !output.includes(marker); i += 1) await new Promise((r) => setTimeout(r, 25));
    };
    await typed(ORDER(1), "done-1");
    await typed("$S observe", "done-2");
    await typed(ORDER(2), "done-3");
    shell.stdin.end();
    await closed;
    expect(s.fake.orders()).toEqual([{ ants: [1] }]);
    expect(refusals(output)).toBe(1);
    expect((await s.shell(ORDER(3))).code).toBe(0); // a new shell is a new session
    expect(s.fake.orders()).toEqual([{ ants: [1] }, { ants: [3] }]);
  }, 30_000);

  it("a game command whose shell command has already ended is refused, not sent", async () => {
    const s = await joinedSeat();
    const run = await s.shell(`(sleep 1; ${ORDER(1)} > late.out 2>&1) > /dev/null 2>&1 & exit 0`);
    expect(run.code).toBe(0);
    for (let i = 0; i < 100 && !(existsSync(join(s.dir, "late.out")) && readFileSync(join(s.dir, "late.out"), "utf8")); i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(readFileSync(join(s.dir, "late.out"), "utf8")).toContain("refused, not sent: the shell command that started it has already ended");
    expect(s.fake.orders()).toHaveLength(0);
  }, 30_000);
});

/** The exit trap keeps bash running to the end of its text; without one it replaces itself with the last command. */
const whole = (script) => `trap : EXIT\n${script}`;

describe.runIf(linux)("no game command from a shell command containing a loop (real shells)", () => {
  it.each([
    { name: "for around", script: `for i in 1 2 3; do ${ORDER("$i")}; done`, refused: 3 },
    { name: "while around", script: `i=0; while [ $i -lt 3 ]; do i=$((i+1)); ${ORDER("$i")}; done`, refused: 3 },
    { name: "until around", script: `until false; do ${ORDER(1)}; break; done`, refused: 1 },
    { name: "builtin loop before a final order with shell text retained", script: `for i in 1 2; do :; done; ${ORDER(1)}`, refused: 1 },
    { name: "after a case arm inside a substitution", script: `echo "$(case x in x) :;; esac; for i in 1 2; do :; done)"; ${ORDER(1)}`, refused: 1 },
    { name: "after esac as a pattern alternative", script: `echo "$(case x in x|esac) :;; esac; for i in 1 2; do :; done)"; ${ORDER(1)}`, refused: 1 },
    { name: "observe waits before", script: `for i in 1 2; do $S observe --wait 1; done; ${ORDER(1)}`, refused: 1 },
    { name: "read saved output after", script: `$S call order '{"ants":[1]}'; while read line; do :; done <<< saved`, refused: 1 },
    { name: "until before", script: `until true; do :; done; ${ORDER(1)}`, refused: 1 },
  ])("$name: every attempt is refused and logged, but the order on its own is sent", async ({ script, refused }) => {
    const s = await joinedSeat();
    const run = await s.shell(whole(script));
    expect(s.fake.orders()).toEqual([]);
    const message = "order refused, not sent: the shell command that started it contains a loop. Send this game command on its own";
    expect(run.output.split(message).length - 1).toBe(refused);
    const logs = s.state("progress.log").trim().split("\n").map((line) => JSON.parse(line)).filter((e) => e.step === "game_command_refused");
    expect(logs).toHaveLength(refused);
    for (const log of logs) expect(log).toMatchObject({ tool: "order", reason: "loop_in_shell_command" });
    expect((await s.shell(whole(ORDER(1)))).code).toBe(0);
    expect(s.fake.orders()).toEqual([{ ants: [1] }]);
  }, 30_000);

  it("remembers a loop of observes when bash replaces itself with the final order, but not in a new shell", async () => {
    const s = await joinedSeat();
    // No exit trap or trailing command: the last process may no longer see the shell text.
    const run = await s.shell(`for i in 1 2; do $S observe --wait 1 > /dev/null; done; $S order --ants "[1]"`);
    expect(s.fake.toolCalls("observe").filter((c) => c.server === "match")).toHaveLength(2);
    expect(s.fake.orders()).toEqual([]);
    expect(run.code).toBe(1);
    expect(run.output).toContain("order refused, not sent: the shell command that started it contains a loop. Send this game command on its own");
    expect(s.state("progress.log")).toContain('"reason":"loop_in_shell_command"');
    expect((await s.shell(ORDER(1))).code).toBe(0);
    expect(s.fake.orders()).toEqual([{ ants: [1] }]);
  }, 30_000);

  it("observe and rules still run inside a loop without a game command", async () => {
    const s = await joinedSeat();
    const run = await s.shell(whole("for i in 1 2; do $S observe && $S rules || exit 1; done"));
    expect(run.code).toBe(0);
    expect(s.fake.toolCalls("observe").filter((c) => c.server === "match")).toHaveLength(2);
    expect(s.fake.toolCalls("rules")).toHaveLength(2);
    expect(s.state("progress.log")).not.toContain("game_command_refused");
  }, 30_000);

  it.each([
    `case x in for ) :;; do ) :;; esac`,
    `echo "$(case x in esac) :;; esac; for i in 1 2; do :; done)"`,
  ])("sends an order after a case containing only patterns or quoted text: %s", async (script) => {
    const s = await joinedSeat();
    expect((await s.shell(whole(`${script}; ${ORDER(1)}`))).code).toBe(0);
    expect(s.fake.orders()).toEqual([{ ants: [1] }]);
  }, 30_000);

  it("entry-read in a loop adds only an empty marker to an existing seat state directory", async () => {
    const s = await joinedSeat();
    const state = join(s.dir, ".antwars-seat", "state");
    const before = readdirSync(state);
    const run = await s.shell(`for i in 1 2; do $S entry-read queue_status --key-name ${KEY_NAME} || exit 1; done`);
    expect(run.code).toBe(0);
    const added = readdirSync(state).filter((name) => !before.includes(name));
    expect(added).toEqual([expect.stringMatching(/^shell-loop\.\d+\.\d+$/)]);
    expect(s.state(added[0])).toBe("");
  }, 30_000);

  it.each([
    { name: "in the seat directory", before: "", after: "" },
    { name: "across directories with shared seat state",
      before: `export ANTWARS_SEAT_STATE="$PWD/.antwars-seat/state"; mkdir other && cd other || exit 1; `,
      after: "cd .. || exit 1; " },
  ])("refuses a final order after a loop of entry reads without an exit trap: $name", async ({ before, after }) => {
    const s = await joinedSeat();
    const reads = `for i in 1 2; do $S entry-read queue_status --key-name ${KEY_NAME} || exit 1; done`;
    const run = await s.shell(`${before}${reads}; ${after}${ORDER(1)}`);
    expect(run.code).toBe(1);
    expect(s.fake.orders()).toEqual([]);
    expect(run.output).toContain("contains a loop. Send this game command on its own");
    expect(s.state("progress.log")).toContain('"reason":"loop_in_shell_command"');
    expect((await s.shell(ORDER(1))).code).toBe(0);
    expect(s.fake.orders()).toEqual([{ ants: [1] }]);
  }, 30_000);

  it("sends an order beside loop words in notes, a comment and JSON", async () => {
    const s = await joinedSeat();
    const run = await s.shell(whole(`cat >> notes <<'END'
for i in 1; do echo while; done
END
$S order --json '{"ants":[1],"intent":"wait for backup while holding until dusk"}' # until true; do :; done`));
    expect(run.code).toBe(0);
    expect(s.fake.orders()).toEqual([{ ants: [1], intent: "wait for backup while holding until dusk" }]);
  }, 30_000);
});

describe.runIf(linux)("no game command from a shell command that runs a sleep (real shells)", () => {
  const SLEEP_REFUSED = "order refused, not sent: the shell command that started it contains a sleep. Send this game command on its own";

  it.each([
    { name: "sleep && order", script: `sleep 0.1 && ${ORDER(1)}`, refused: 1 },
    { name: "sleep ; order | head", script: `sleep 0.1; ${ORDER(1)} 2>&1 | head -c 500`, refused: 1 },
    { name: "order ; sleep", script: `${ORDER(1)}; sleep 0.1`, refused: 1 },
    { name: "a loop", script: `for i in 1 2; do ${ORDER("$i")}; sleep 0.1; done`, refused: 2 },
    { name: "a background job", script: `(sleep 0.1; ${ORDER(1)}) & wait`, refused: 1 },
    { name: "bash -c", script: `bash -c "sleep 0.1; ${ORDER(1)}"`, refused: 1 },
    { name: "timeout with a signal", script: `timeout -s TERM 5 sleep 0.1; ${ORDER(1)}`, refused: 1 },
    { name: "env with a split string", script: `env -S 'bash -c "sleep 0.1"'; ${ORDER(1)}`, refused: 1 },
    { name: "a substitution in an unquoted heredoc", script: `cat <<E\n$(sleep 0.1)\nE\n${ORDER(1)}`, refused: 1 },
    { name: "observe and a sleep first", script: `$S observe > o.txt; sleep 0.1; ${ORDER(1)}`, refused: 1 },
  ])("$name: nothing is sent, and the seat is told why; the same game command on its own is then sent", async ({ script, refused }) => {
    const s = await joinedSeat();
    const run = await s.shell(whole(script));
    expect(s.fake.orders()).toEqual([]);
    expect(run.output.split(SLEEP_REFUSED).length - 1).toBe(refused);
    expect(s.state("progress.log")).toContain('"reason":"sleep_in_shell_command"');
    expect((await s.shell(whole(ORDER(1)))).code).toBe(0);
    expect(s.fake.orders()).toEqual([{ ants: [1] }]);
  }, 30_000);

  it("a sleep in a shell command with no game command works, and so does the game command in the next one", async () => {
    const s = await joinedSeat();
    const slept = await s.shell(whole("sleep 0.1; echo done"));
    expect(slept).toEqual({ code: 0, output: "done\n" });
    expect((await s.shell(whole(ORDER(1)))).code).toBe(0);
    expect(s.fake.orders()).toEqual([{ ants: [1] }]);
  }, 30_000);

  it("observe and rules beside a sleep, and observe with its own wait, alone, chained or beside a game command, all work", async () => {
    const s = await joinedSeat();
    const observes = () => s.fake.toolCalls("observe").filter((c) => c.server === "match");
    const slept = await s.shell(whole(`$S observe; echo "x:$?"; sleep 0.1; $S observe --wait 1; echo "x:$?"; $S rules; echo "x:$?"`));
    expect(slept.output.match(/x:\d+/g)).toEqual(["x:0", "x:0", "x:0"]);
    expect((await s.shell(whole("$S observe --wait 1"))).code).toBe(0);
    expect((await s.shell(whole("$S observe --wait 1 && $S observe --wait 1"))).code).toBe(0);
    expect((await s.shell(whole(`$S observe --wait 1 && ${ORDER(1)}`))).code).toBe(0);
    expect(observes()).toHaveLength(6);
    expect(s.fake.orders()).toEqual([{ ants: [1] }]);
  }, 30_000);

  it("a game command beside the word sleep in its intent, an echo, a comment, a notes heredoc, printed code and a lookup is sent", async () => {
    const s = await joinedSeat();
    const run = await s.shell(whole(`$S order --json '{"ants":[1],"intent":"hold; sleep 5"}' # sleep 5
echo "sent; sleep 5 next" >> notes.md
node -e 'console.log("sleep(5)")'
command -v sleep bash
cat >> notes.md <<'E'
sleep 5 isn't allowed
E`));
    expect(run.code).toBe(0);
    expect(s.fake.orders()).toEqual([{ ants: [1], intent: "hold; sleep 5" }]);
  }, 30_000);
});

describe.runIf(linux)("no game command from a shell command containing another timed wait (real shells)", () => {
  const WAIT_REFUSED = "order refused, not sent: the shell command that started it contains a timed wait";

  it.each([
    { name: "a Node wait first", script: `node -e 'setTimeout(()=>{}, 100)'; ${ORDER(1)}` },
    { name: "a Node wait after an option with a separate value", script: `node --input-type module -e 'setTimeout(()=>{}, 100)'; ${ORDER(1)}` },
    { name: "a Node wait after", script: `${ORDER(1)}; node -e 'setTimeout(()=>{}, 100)'` },
    { name: "a referenced Node timer assigned from its module", script: `node -e 'const t=require("node:timers").setTimeout(()=>{},100)'; ${ORDER(1)}` },
    { name: "a referenced Node promise timer", script: `node -e 'require("node:timers/promises").setTimeout(100,null,{ref:true})'; ${ORDER(1)}` },
    { name: "a Node promise timer whose ref: false a computed name overrides", script: `node -e 'require("node:timers/promises").setTimeout(100,null,{ref:false,["ref"]:true})'; ${ORDER(1)}` },
    { name: "a Python wait first", script: `python3 -c 'import time; time.sleep(0.1)' && ${ORDER(1)}` },
    { name: "a Python heredoc wait first", script: `python3 - <<'E'\nimport time\ntime.sleep(0.1)\nE\n${ORDER(1)}` },
    { name: "a Python wait in an f-string first", script: `python3 -c 'import time; print(f"{time.sleep(0.1)}")'; ${ORDER(1)}` },
    { name: "read -t first", script: `read -t 0.1; ${ORDER(1)}` },
    { name: "read -t after", script: `${ORDER(1)}; read -t 0.1` },
    { name: "timeout on a command that only waits", script: `timeout 0.1 tail -f /dev/null; ${ORDER(1)}` },
  ])("$name: nothing is sent, the seat is told why and it is logged; the order on its own is then sent", async ({ script }) => {
    const s = await joinedSeat();
    const run = await s.shell(whole(script));
    expect(s.fake.orders()).toEqual([]);
    expect(run.output.split(WAIT_REFUSED).length - 1).toBe(1);
    const logs = s.state("progress.log").trim().split("\n").map((line) => JSON.parse(line)).filter((e) => e.step === "game_command_refused");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ tool: "order", reason: "timed_wait_in_shell_command" });
    expect((await s.shell(whole(ORDER(1)))).code).toBe(0);
    expect(s.fake.orders()).toEqual([{ ants: [1] }]);
  }, 30_000);

  it.each([
    { name: "a time limit on it", script: `timeout 20 ${ORDER(1)}` },
    { name: "Node reading a saved reply", script: `$S observe --raw > o.json; ${ORDER(1)}; node -e 'console.log(typeof JSON.parse(require("fs").readFileSync("o.json","utf8")))'` },
    { name: "a Node promise timer that is imported but not called", script: `node -e 'const {setTimeout: delay} = require("timers/promises"); console.log("ready")'; ${ORDER(1)}` },
    { name: "a zero Node timer and the promise module's name in text", script: `node -e 'const t=require("node:timers"); t.setTimeout(()=>{},0); console.log("timers/promises")'; ${ORDER(1)}` },
    { name: "a Node timer assigned from its module and cleared", script: `node -e 'const t=require("node:timers").setTimeout(()=>{},5000); clearTimeout(t)'; ${ORDER(1)}` },
    { name: "an unreffed Node promise timer", script: `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false})'; ${ORDER(1)}` },
    { name: "an unreffed Node promise timer with an indexed signal", script: `node -e 'const c=[new AbortController()]; require("node:timers/promises").setTimeout(5000,null,{ref:false,signal:c[0].signal})'; ${ORDER(1)}` },
    { name: "a Python event checked without waiting", script: `python3 -c 'from threading import Event; e=Event(); print(e.wait(timeout=0))'; ${ORDER(1)}` },
    { name: "Python given wait code only as an argument", script: `python3 -c 'import sys; print(sys.argv)' -c 'time.sleep(5)'; ${ORDER(1)}` },
    { name: "timeout on tail following a real file beside /dev/null", script: `echo x > play.log; timeout 0.2 tail -f play.log /dev/null; ${ORDER(1)}` },
    { name: "Python reading saved JSON", script: `echo '{"tick":1}' > o.json; python3 -c 'import json; print(json.load(open("o.json"))["tick"])'; ${ORDER(1)}` },
    { name: "wait words in an echo, a comment and a notes heredoc", script: `echo "setTimeout(f, 5000); read -t 5" >> n.md # time.sleep(5)\ncat >> n.md <<'E'\nnode -e 'setTimeout(f, 5000)'\nE\n${ORDER(1)}` },
  ])("sends a game command beside $name", async ({ script }) => {
    const s = await joinedSeat();
    expect(await s.shell(whole(script))).toMatchObject({ code: 0 });
    expect(s.fake.orders()).toEqual([{ ants: [1] }]);
    expect(s.state("progress.log")).not.toContain("game_command_refused");
  }, 30_000);

  /** One shell command: a wait on its first line and the game command on its last. */
  const waitThenMark = (mark) => `node -e 'setTimeout(()=>{}, 10500)'
export ANTWARS_KEY_FILE="$PWD/keys.env"
S=${BIN}
echo "REMOVE send: $(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"
${mark} --json '{"verb":"REMOVE","markId":5}'`;
  const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;

  it("a Node wait on the first line and the game command on the last is refused wherever the shell keeps its text", async () => {
    const script = waitThenMark("$S count_mark");
    const forms = {
      "an exit trap": whole(script),
      "eval and a command after it": `eval ${quote(script)} < /dev/null && pwd -P > cwd.txt`,
      "an exit trap, under timeout": whole(waitThenMark("timeout 20 $S count_mark")),
    };
    const results = await Promise.all(Object.entries(forms).map(async ([name, text]) => {
      const s = await joinedSeat();
      const run = await s.shell(text);
      const refused = s.state("progress.log").trim().split("\n").map((line) => JSON.parse(line)).filter((e) => e.step === "game_command_refused");
      return { name, code: run.code, told: run.output.includes("count_mark refused, not sent: the shell command that started it contains a timed wait"),
        sent: s.fake.toolCalls("count_mark").length, logged: refused.map(({ tool, reason }) => `${tool} ${reason}`) };
    }));
    expect(results).toEqual(Object.keys(forms).map((name) =>
      ({ name, code: 1, told: true, sent: 0, logged: ["count_mark timed_wait_in_shell_command"] })));
  }, 60_000);

  it("a game command after a slow download in inline code is sent, whether or not bash keeps its text", async () => {
    const slow = createServer((_req, res) => setTimeout(() => res.end('{"tick":1}'), 6000));
    await new Promise((resolve) => slow.listen(0, "127.0.0.1", resolve));
    try {
      const read = `node -e 'fetch("http://127.0.0.1:${slow.address().port}/").then((r) => r.json()).then((o) => console.log("tick", o.tick))'`;
      const scripts = [`${read}\n${ORDER(1)}`, `${read}\ntimeout 20 ${ORDER(1)}`, whole(`${read}\n${ORDER(1)}`)];
      const sent = await Promise.all(scripts.map(async (script) => {
        const s = await joinedSeat();
        const { code, output } = await s.shell(script);
        return { script, code, read: output.includes("tick 1"), orders: s.fake.orders().length };
      }));
      expect(sent).toEqual(scripts.map((script) => ({ script, code: 0, read: true, orders: 1 })));
    } finally {
      await new Promise((resolve) => slow.close(resolve));
    }
  }, 60_000);

  it.each([
    { name: "sleep", script: "sleep 0.1", reason: "sleep_in_shell_command" },
    { name: "timed wait", script: "node -e 'setTimeout(()=>{}, 100)'", reason: "timed_wait_in_shell_command" },
  ])("remembers a short $name seen by an observe when bash replaces itself with the final order", async ({ script, reason }) => {
    const s = await joinedSeat();
    expect((await s.shell(`${script}\n$S observe > o.txt\n${ORDER(1)}`)).code).toBe(1);
    expect(s.fake.orders()).toEqual([]);
    expect(s.state("progress.log")).toContain(`"reason":"${reason}"`);
    expect((await s.shell(ORDER(1))).code).toBe(0);
  }, 30_000);

  it("observe and rules beside a timed wait, and a timed wait with no harness command, all work", async () => {
    const s = await joinedSeat();
    const run = await s.shell(whole(`node -e 'setTimeout(()=>{}, 100)'; $S observe; echo "x:$?"; $S rules; echo "x:$?"`));
    expect(run.output.match(/x:\d+/g)).toEqual(["x:0", "x:0"]);
    expect(await s.shell(whole(`python3 -c 'import time; time.sleep(0.1)'; echo done`))).toEqual({ code: 0, output: "done\n" });
  }, 30_000);
});

describe("guard keys and records", () => {
  const dirs = [];
  afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });
  const stateEnv = () => {
    const dir = mkdtempSync(join(tmpdir(), "antwars-seat-guard-"));
    dirs.push(dir);
    return { env: { ANTWARS_SEAT_STATE: dir }, dir };
  };
  /** A claim whose made-up pids are never looked up among this machine's real processes. */
  const claim = (env, readStat) => claimGameCommand(env, readStat, () => []);
  /** readStat over a table pid -> stat line; "self" names the calling process's pid. */
  const procTable = (self, table) => (pid) => {
    const line = table[pid === "self" ? self : pid];
    if (!line) throw new Error("no such process");
    return line;
  };

  it("game commands are every tool but observe and rules", () => {
    for (const tool of ["order", "pick_nest", "count_mark", "set_brood", "anything"]) expect(isGameCommand(tool)).toBe(true);
    for (const tool of ["observe", "rules"]) expect(isGameCommand(tool)).toBe(false);
  });

  it("the key is the session id and its leader's start time; a process in that session shares it", () => {
    const table = { 500: statLine({ pid: 500, sid: 500, start: 4242 }), 507: statLine({ pid: 507, sid: 500, start: 4300 }) };
    expect(shellCommandKey(procTable(507, table))).toEqual({ status: "ok", sid: 500, start: "4242" });
    expect(shellCommandKey(procTable(500, table))).toEqual({ status: "ok", sid: 500, start: "4242" });
  });

  it("parses a command name holding spaces and parentheses", () => {
    const table = { 9: "9 (a b) c)) S 1 9 9 0 0 0 0 0 0 0 0 0 0 0 20 0 1 0 77 0 0\n" };
    expect(shellCommandKey(procTable(9, table))).toEqual({ status: "ok", sid: 9, start: "77" });
  });

  it("no /proc: the guard cannot key the command and allows it, writing no record", () => {
    const { env, dir } = stateEnv();
    const noProc = () => { throw new Error("ENOENT"); };
    expect(claim(env, noProc)).toEqual({ allowed: true });
    expect(claim(env, noProc)).toEqual({ allowed: true });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("leader gone, a zombie leader, or its pid now held by a process that leads no session: refused as ended", () => {
    const { env } = stateEnv();
    const gone = { 601: statLine({ pid: 601, sid: 600, start: 10 }) };
    const zombie = { ...gone, 600: statLine({ pid: 600, sid: 600, start: 5 }).replace(" S ", " Z ") };
    const reused = { ...gone, 600: statLine({ pid: 600, sid: 1, start: 99 }) };
    for (const table of [gone, zombie, reused]) {
      expect(shellCommandKey(procTable(601, table))).toEqual({ status: "leader_gone" });
      expect(claim(env, procTable(601, table))).toEqual({ allowed: false, reason: "shell_command_ended" });
    }
  });

  it("one claim per key; a record left by an ended session whose leader pid is reused does not refuse the new session", () => {
    const { env, dir } = stateEnv();
    const first = procTable(700, { 700: statLine({ pid: 700, sid: 700, start: 1 }) });
    expect(claim(env, first)).toEqual({ allowed: true });
    expect(claim(env, first)).toEqual({ allowed: false, reason: "second_in_shell_command" });
    const reusedPid = procTable(700, { 700: statLine({ pid: 700, sid: 700, start: 2 }) });
    expect(claim(env, reusedPid)).toEqual({ allowed: true });
    expect(readdirSync(dir)).toEqual(["game-command.700.2"]);
    expect(claim(env, reusedPid)).toEqual({ allowed: false, reason: "second_in_shell_command" });
  });

  it("a live session's record refuses by its name alone, whatever its content, even while its creator has not finished with it", () => {
    const { env, dir } = stateEnv();
    const table = { 710: statLine({ pid: 710, sid: 710, start: 3 }) };
    writeFileSync(join(dir, "game-command.710.3"), ""); // made by the exclusive create, nothing written yet
    expect(claim(env, procTable(710, table))).toEqual({ allowed: false, reason: "second_in_shell_command" });
    writeFileSync(join(dir, "game-command.710.3"), "anything");
    expect(claim(env, procTable(710, table))).toEqual({ allowed: false, reason: "second_in_shell_command" });
    expect(readdirSync(dir)).toEqual(["game-command.710.3"]);
  });

  it("another session's claim never drops a live session's record, so that session's next game command is still refused", () => {
    const { env, dir } = stateEnv();
    const table = { 720: statLine({ pid: 720, sid: 720, start: 4 }), 721: statLine({ pid: 721, sid: 721, start: 5 }) };
    expect(claim(env, procTable(720, table))).toEqual({ allowed: true });
    expect(claim(env, procTable(721, table))).toEqual({ allowed: true });
    expect(readdirSync(dir).sort()).toEqual(["game-command.720.4", "game-command.721.5"]);
    expect(claim(env, procTable(720, table))).toEqual({ allowed: false, reason: "second_in_shell_command" });
  });

  it("a leader that exits after the key is read: the earlier claim is pruned, and the new claim is refused as ended", () => {
    const { env, dir } = stateEnv();
    const leader = statLine({ pid: 730, sid: 730, start: 8 });
    const first = procTable(731, { 730: leader, 731: statLine({ pid: 731, sid: 730, start: 9 }) });
    expect(claim(env, first)).toEqual({ allowed: true });
    expect(readdirSync(dir)).toEqual(["game-command.730.8"]);
    // The second process of the same shell command sees the leader live when it reads its key,
    // and gone on every later read (the prune and the check after its record is made).
    let leaderReads = 0;
    const second = (pid) => {
      if (pid === "self") return statLine({ pid: 732, sid: 730, start: 10 });
      if (pid === 730 && leaderReads++ === 0) return leader;
      throw new Error("no such process");
    };
    expect(claim(env, second)).toEqual({ allowed: false, reason: "shell_command_ended" });
    expect(leaderReads).toBe(3);
  });

  it("records of sessions whose leader has exited are dropped; a live session's record is kept", () => {
    const { env, dir } = stateEnv();
    writeFileSync(join(dir, "game-command.801.5"), ""); // leader gone
    writeFileSync(join(dir, "game-command.802.6"), ""); // pid reused by a later session
    writeFileSync(join(dir, "game-command.803.7"), ""); // still live
    writeFileSync(join(dir, "last-call"), "0");
    const table = { 802: statLine({ pid: 802, sid: 802, start: 60 }), 803: statLine({ pid: 803, sid: 803, start: 7 }),
      900: statLine({ pid: 900, sid: 900, start: 1 }) };
    expect(claim(env, procTable(900, table))).toEqual({ allowed: true });
    expect(readdirSync(dir).sort()).toEqual(["game-command.803.7", "game-command.900.1", "last-call"]);
  });

  it.each([
    { kind: "sleep", text: "sleep 1; antwars-seat observe", reason: "sleep_in_shell_command" },
    { kind: "wait", text: "read -t 1; antwars-seat observe", reason: "timed_wait_in_shell_command" },
    { kind: "loop", text: "while true; do antwars-seat rules; break; done", reason: "loop_in_shell_command" },
  ])("remembers only that it saw a $kind, and drops the marker on session id reuse", ({ kind, text, reason }) => {
    const { env, dir } = stateEnv();
    const session = (start) => procTable(741, { 741: statLine({ pid: 741, sid: 741, start }) });
    const live = session(6);
    rememberShellText(env, live, () => ["bash", "-c", text]);
    expect(readdirSync(dir)).toEqual([`shell-${kind}.741.6`]);
    expect(readFileSync(join(dir, `shell-${kind}.741.6`), "utf8")).toBe("");
    expect(claim(env, live)).toEqual({ allowed: false, reason });
    expect(claim(env, session(7))).toEqual({ allowed: true });
    expect(readdirSync(dir)).toEqual(["game-command.741.7"]);
  });

  it("a loop leaves no claim and a sleep in the same shell command still takes precedence", () => {
    const { env, dir } = stateEnv();
    const live = procTable(740, { 740: statLine({ pid: 740, sid: 740, start: 6 }) });
    const script = "for i in 1; do antwars-seat order; done";
    const check = (text) => claimGameCommand(env, live, () => ["bash", "-c", text, ""]);
    expect(check(script)).toEqual({ allowed: false, reason: "loop_in_shell_command" });
    expect(check(`${script}; sleep 1`)).toEqual({ allowed: false, reason: "sleep_in_shell_command" });
    expect(check(`${script}; read -t 1`)).toEqual({ allowed: false, reason: "timed_wait_in_shell_command" });
    expect(check(`${script}; read -t 1; sleep 1`)).toEqual({ allowed: false, reason: "sleep_in_shell_command" });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a shell command that runs a sleep is refused and leaves no record; an ended one is still refused as ended", () => {
    const { env, dir } = stateEnv();
    const live = procTable(740, { 740: statLine({ pid: 740, sid: 740, start: 6 }) });
    const command = () => ["bash", "-c", "sleep 5; antwars-seat order", ""];
    expect(claimGameCommand(env, live, command)).toEqual({ allowed: false, reason: "sleep_in_shell_command" });
    expect(readdirSync(dir)).toEqual([]);
    const gone = procTable(751, { 751: statLine({ pid: 751, sid: 750, start: 7 }) });
    expect(claimGameCommand(env, gone, command)).toEqual({ allowed: false, reason: "shell_command_ended" });
  });

  it("the refusal says what was refused and why", () => {
    expect(refusalMessage("order", "second_in_shell_command")).toBe("order refused, not sent: this shell command has already sent a game command. "
      + "The harness sends at most one game command (any match tool other than observe and rules) per shell command; send the next game command in its own shell command.");
    expect(refusalMessage("order", "sleep_in_shell_command")).toBe("order refused, not sent: the shell command that started it contains a sleep. "
      + "Send this game command on its own, in a shell command with no sleep.");
    expect(refusalMessage("order", "timed_wait_in_shell_command")).toBe("order refused, not sent: the shell command that started it contains a timed wait "
      + "(such as a timer in node -e or python3 -c, or read -t). A timed wait in any language beside a harness command counts as a sleep. "
      + "Send this game command on its own. To wait, use observe --wait S, or a sleep as its own shell command.");
  });
});
