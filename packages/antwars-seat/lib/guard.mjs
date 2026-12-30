// One game command per shell command. A game command is any match tool call
// other than observe and rules. Every process one shell command starts (a
// chain, a loop, a background job, a wrapper shell, a script and its children)
// shares that shell command's process session, so the harness keys each game
// command on the session id plus its leader's start time (safe against pid
// reuse) and sends at most one game command per key. The record is an empty
// file in the seat's state dir named by the key (state/game-command.<session
// id>.<leader start time>), made by one exclusive create, so two processes of
// one shell command can never both send. A record is dropped once its session
// leader has exited, so after making its record a claim checks that the leader
// is still the same live process; if it has ended meanwhile, the claim is
// refused like any game command whose shell command has ended.
//
// The unit is the process session: a shell that starts each command in a new
// session gives each command its own game command. Commands typed one after
// another into one long-lived shell share that shell's session, so after its
// first game command that shell's further game commands are refused until it
// exits.
//
// A shell command containing a sleep, another timed wait or a loop gets no game
// command: it is refused before any game command is claimed. The text comes from
// the session leader's own command line (see shell-sleep.mjs for what counts).
// One outside that text is not seen: one inside a script file or text piped to
// a shell or interpreter, one typed into a long-lived shell, or one in a shell
// that has since replaced itself with the last command of its text. An earlier
// invocation can remember a loop before that replacement, but never a sleep or
// another wait. A loop in another language is not looked for.
//
// Where the key cannot be read:
// - no /proc (not Linux): the harness cannot tell shell commands apart and
//   sends the command;
// - the session leader is gone (the shell command that started this process
//   has already ended): the command is refused.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commandLoops, commandSleeps, commandWaits } from "./shell-sleep.mjs";
import { stateDir } from "./state.mjs";

const RECORD = /^(?:game-command|shell-loop)\.(\d+)\.(\d+)$/;

/** Match tools that are never counted and never refused by this guard. */
export const UNCOUNTED_TOOLS = Object.freeze(new Set(["observe", "rules"]));

export function isGameCommand(tool) {
  return !UNCOUNTED_TOOLS.has(tool);
}

/** Reads /proc/<pid>/stat ("self" for this process). Throws when it cannot. */
export function procStat(pid) {
  return readFileSync(`/proc/${pid}/stat`, "utf8");
}

/** The words process pid was started with; none when they cannot be read. */
export function procCommand(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
  } catch {
    return [];
  }
}

/** The fields after the command name: index 0 is field 3 (state), 3 is field 6 (session), 19 is field 22 (starttime). */
function statFields(text) {
  return text.slice(text.lastIndexOf(")") + 2).trim().split(/\s+/);
}

/** Start time of session sid's leader, or null when no live process is that session's leader. */
function leaderStart(sid, readStat) {
  let fields;
  try {
    fields = statFields(readStat(sid));
  } catch {
    return null;
  }
  // A zombie leader has exited: its shell command has ended.
  return fields[0] !== "Z" && Number(fields[3]) === sid && fields[19] ? fields[19] : null;
}

/**
 * The shell command this process belongs to:
 * { status: "ok", sid, start } | { status: "no_proc" } | { status: "leader_gone" }.
 */
export function shellCommandKey(readStat = procStat) {
  let fields;
  try {
    fields = statFields(readStat("self"));
  } catch {
    return { status: "no_proc" };
  }
  const sid = Number(fields[3]);
  if (!Number.isSafeInteger(sid) || sid <= 0) return { status: "no_proc" };
  const start = leaderStart(sid, readStat);
  return start === null ? { status: "leader_gone" } : { status: "ok", sid, start };
}

/** Drop records whose session leader is no longer the live process they were made for. A live session's record always matches, so it is never dropped. */
function pruneEnded(dir, readStat) {
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const match = RECORD.exec(name);
    if (match && leaderStart(Number(match[1]), readStat) !== match[2]) rmSync(join(dir, name), { force: true });
  }
}

function loopMarker(dir, key) {
  return join(dir, `shell-loop.${key.sid}.${key.start}`);
}

/** Bash can replace itself with the final command. Earlier calls (e.g. observe)
 * can still see the loop. Save only that fact, never the shell text or a claim. */
export function rememberShellLoop(env, readStat = procStat, readCommand = procCommand) {
  const key = shellCommandKey(readStat);
  if (key.status !== "ok") return;
  const dir = stateDir(env);
  const marker = loopMarker(dir, key);
  try {
    if (existsSync(marker) || !commandLoops(readCommand(key.sid))) return;
    writeFileSync(marker, "", { flag: "wx" });
    pruneEnded(dir, readStat);
  } catch {
    // Another caller may have marked it, or state may be unavailable. Never
    // block a read-only call; the claim still checks the shell text itself.
  }
}

/**
 * Claims this shell command's one game command. Returns { allowed: true } or
 * { allowed: false, reason: "second_in_shell_command" | "shell_command_ended" |
 * "sleep_in_shell_command" | "timed_wait_in_shell_command" | "loop_in_shell_command" }.
 * The whole key is the record's name and the record is made by one exclusive create,
 * so exactly one process of a shell command can make it, and no other process ever
 * reads, rewrites or replaces a record of a live session. A claim whose session leader
 * is no longer the same live process once its record exists is refused as ended.
 */
export function claimGameCommand(env, readStat = procStat, readCommand = procCommand) {
  const key = shellCommandKey(readStat);
  if (key.status === "no_proc") return { allowed: true };
  if (key.status === "leader_gone") return { allowed: false, reason: "shell_command_ended" };
  const command = readCommand(key.sid);
  if (commandSleeps(command)) return { allowed: false, reason: "sleep_in_shell_command" };
  if (commandWaits(command)) return { allowed: false, reason: "timed_wait_in_shell_command" };
  const dir = stateDir(env);
  if (existsSync(loopMarker(dir, key)) || commandLoops(command)) return { allowed: false, reason: "loop_in_shell_command" };
  mkdirSync(dir, { recursive: true });
  pruneEnded(dir, readStat);
  try {
    writeFileSync(join(dir, `game-command.${key.sid}.${key.start}`), "", { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return { allowed: false, reason: "second_in_shell_command" };
  }
  // The leader may have exited after the key was read, letting the prune above drop an
  // earlier claim of this shell command. A record only counts while its leader is the
  // same live process, so re-check it now that the record exists.
  if (leaderStart(key.sid, readStat) !== key.start) return { allowed: false, reason: "shell_command_ended" };
  return { allowed: true };
}

const ONE_PER_SHELL_COMMAND = "The harness sends at most one game command (any match tool other than observe and rules) "
  + "per shell command; send the next game command in its own shell command.";

const WHY = {
  second_in_shell_command: `this shell command has already sent a game command. ${ONE_PER_SHELL_COMMAND}`,
  shell_command_ended: `the shell command that started it has already ended. ${ONE_PER_SHELL_COMMAND}`,
  sleep_in_shell_command: "the shell command that started it contains a sleep. "
    + "Send this game command on its own, in a shell command with no sleep.",
  timed_wait_in_shell_command: "the shell command that started it contains a timed wait, such as a timer in node -e or python3 -c, or read -t. "
    + "A timed wait in any language beside a harness command counts as a sleep. Send this game command on its own. "
    + "To wait, use observe --wait S, or a sleep as its own shell command.",
  loop_in_shell_command: "the shell command that started it contains a loop. "
    + "Send this game command on its own, in a shell command with no loop.",
};

/** The refusal printed to the seat. */
export function refusalMessage(tool, reason) {
  return `${tool} refused, not sent: ${WHY[reason]}`;
}
