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
// a shell or interpreter, or one typed into a long-lived shell. A loop in
// another language is not looked for.
//
// Bash replaces itself with the last command of its text when nothing, such as
// an exit trap, is left to run, and the text is gone. What an earlier
// invocation saw in it is remembered. With no earlier invocation, all that is
// left is how long the shell sat idle first: from IDLE_LIMIT_S it counts as a wait.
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

/** What refuses a game command when its shell command contains it, in the order reported. */
const BANNED = [
  { kind: "sleep", has: commandSleeps, reason: "sleep_in_shell_command" },
  { kind: "wait", has: commandWaits, reason: "timed_wait_in_shell_command" },
  { kind: "loop", has: commandLoops, reason: "loop_in_shell_command" },
];
/** Seconds a shell may sit idle before a final game command that replaced it: less than a wait worth making. */
const IDLE_LIMIT_S = 5;
const RECORD = /^(?:game-command|shell-(?:sleep|wait|loop|clear))\.(\d+)\.(\d+)$/;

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

/** The empty file recording that an invocation saw this kind of shell text, or none of the kinds ("clear"). */
function shellMarker(dir, key, kind) {
  return join(dir, `shell-${kind}.${key.sid}.${key.start}`);
}

/** Whether the shell has replaced itself with this process, or with the timeout running it. */
function shellReplaced(key, command) {
  return key.sid === process.pid || /(?:^|\/)timeout$/.test(command[0] ?? "");
}

/**
 * Seconds from the session leader's start to this process's, less the processor
 * time of the commands it ran: work uses it and a wait does not. A process keeps
 * both numbers when it replaces itself.
 */
function idleSeconds(key, readStat) {
  try {
    const [childUser, childSystem] = statFields(readStat(key.sid)).slice(13, 15).map(Number);
    // Linux reports these times to programs in hundredths of a second.
    return Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) - process.uptime() - (Number(key.start) + childUser + childSystem) / 100;
  } catch {
    return 0;
  }
}

/** Saves what this invocation sees in its shell's text, for a later one that may not see it. Only the kind is saved, never the text or a claim. */
export function rememberShellText(env, readStat = procStat, readCommand = procCommand) {
  const key = shellCommandKey(readStat);
  if (key.status !== "ok") return;
  const command = readCommand(key.sid);
  if (shellReplaced(key, command)) return;
  const dir = stateDir(env);
  const marker = shellMarker(dir, key, BANNED.find(({ has }) => has(command))?.kind ?? "clear");
  try {
    if (existsSync(marker)) return;
    writeFileSync(marker, "", { flag: "wx" });
    pruneEnded(dir, readStat);
  } catch {
    // Another caller may have marked it, or state may be unavailable. Never
    // block a read-only call; the claim still checks the shell text itself.
  }
}

/** Why this shell command may send no game command, or undefined. */
function bannedReason(dir, key, command, readStat) {
  const seen = BANNED.find(({ has }) => has(command)) ?? BANNED.find(({ kind }) => existsSync(shellMarker(dir, key, kind)));
  if (seen) return seen.reason;
  const unseen = shellReplaced(key, command) && !existsSync(shellMarker(dir, key, "clear"));
  return unseen && idleSeconds(key, readStat) >= IDLE_LIMIT_S ? "timed_wait_in_shell_command" : undefined;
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
  const dir = stateDir(env);
  const reason = bannedReason(dir, key, readCommand(key.sid), readStat);
  if (reason) return { allowed: false, reason };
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
  timed_wait_in_shell_command: "the shell command that started it contains a timed wait (such as a timer in node -e or python3 -c, or read -t) "
    + `or sat idle for ${IDLE_LIMIT_S} s or more first. `
    + "A timed wait in any language beside a harness command counts as a sleep. Send this game command on its own. "
    + "To wait, use observe --wait S, or a sleep as its own shell command.",
  loop_in_shell_command: "the shell command that started it contains a loop. "
    + "Send this game command on its own, in a shell command with no loop.",
};

/** The refusal printed to the seat. */
export function refusalMessage(tool, reason) {
  return `${tool} refused, not sent: ${WHY[reason]}`;
}
