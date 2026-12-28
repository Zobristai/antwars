// Which shell texts run a sleep. Only a sleep in a command position counts,
// never the word in free text a seat writes beside its game command.
import { describe, expect, it } from "vitest";
import { commandSleeps, textSleeps } from "../lib/shell-sleep.mjs";

const ORDER = `$S order --json '{"kind":"attack","tileX":10,"tileY":4}'`;

const RUNS = [
  ["before, &&", `sleep 4 && ${ORDER}`],
  ["after, ;", `${ORDER}; sleep 10`],
  ["before, ;, with a pipe", `sleep 6; $S found_queen --json '{"tileX":124,"tileY":50}' 2>&1 | head -c 500`],
  ["on its own line", `${ORDER}\nsleep 5\n`],
  ["after ||", `${ORDER} || sleep 5`],
  ["in a branch that may not be taken", `if [ -f x ]; then sleep 5; fi; ${ORDER}`],
  ["in the background", `sleep 5 & ${ORDER}`],
  ["no spaces", `${ORDER};sleep 5`],
  ["by path", `/bin/sleep 5; ${ORDER}`],
  ["quoted name", `"sleep" 5; ${ORDER}`],
  ["escaped name", `\\sleep 5; ${ORDER}`],
  ["a variable duration", `n=5; sleep "$n"; ${ORDER}`],
  ["after an assignment", `A=1 sleep 5; ${ORDER}`],
  ["after a redirection", `2>/dev/null sleep 5; ${ORDER}`],
  ["across a line continuation", `${ORDER} && \\\n  sleep 5`],
  ["a for loop", `for i in 1 2; do ${ORDER}; sleep 1; done`],
  ["a while condition", `while sleep 1; do ${ORDER}; done`],
  ["a negated condition", `if ! sleep 1; then :; fi; ${ORDER}`],
  ["a subshell", `(sleep 5; ${ORDER})`],
  ["a group", `{ sleep 5; ${ORDER}; }`],
  ["a function", `f() { sleep 5; }; f; ${ORDER}`],
  ["a function named with the keyword", `function f { sleep 5; }; f; ${ORDER}`],
  ["a coprocess", `coproc sleep 5; ${ORDER}`],
  ["a trap", `trap 'sleep 5' EXIT; ${ORDER}`],
  ["a trap after --", `trap -- 'sleep 5' EXIT; ${ORDER}`],
  ["a case arm", `case $x in a) sleep 5;; esac; ${ORDER}`],
  ["a substitution", `x=$(sleep 5); ${ORDER}`],
  ["a substitution in double quotes", `echo "$(sleep 5; date)"; ${ORDER}`],
  ["backticks", `echo \`sleep 5\`; ${ORDER}`],
  ["timeout", `timeout 9 sleep 5; ${ORDER}`],
  ["timeout with a signal", `timeout -s TERM 5 sleep 0.1; ${ORDER}`],
  ["timeout with long options and a variable", `timeout --kill-after 1 --signal=TERM "$t" sleep 5; ${ORDER}`],
  ["xargs", `echo 5 | xargs -n 1 sleep; ${ORDER}`],
  ["nohup, env and nice", `nohup env A=1 nice -n 5 sleep 5; ${ORDER}`],
  ["env with a split string", `env -S 'sleep 5'; ${ORDER}`],
  ["env with a joined split string of options", `env -iS'-u X A=1 sleep' 5; ${ORDER}`],
  ["env with a split string that has quotes", `env -S 'bash -c "sleep 5"'; ${ORDER}`],
  ["env with a split string that has escapes", `env -S 'bash\\_-c "date\\nsleep\\_5"'; ${ORDER}`],
  ["env with a split string and a separate argument", `env -S 'bash -c' 'sleep 5'; ${ORDER}`],
  ["env with a long split string", `env --split-string='sleep 5'; ${ORDER}`],
  ["time", `time sleep 5; ${ORDER}`],
  ["bash -c", `bash -c "sleep 5; $S order"`],
  ["bash -c with an option after it", `bash -c -o pipefail 'sleep 5'; ${ORDER}`],
  ["sh -lc, nested quotes", `sh -lc 'bash -c "sleep 5"'; ${ORDER}`],
  ["eval", `eval 'sleep 5'; ${ORDER}`],
  ["a heredoc fed to a shell", `bash <<'E'\nsleep 5\nE\n${ORDER}`],
  ["a here-string fed to a shell", `bash <<< 'sleep 5'; ${ORDER}`],
  ["a here-string fed to a shell with -s and an argument", `bash -s x <<< 'sleep 5'; ${ORDER}`],
  ["a substitution in an unquoted heredoc", `cat <<E\n$(sleep 5)\nE\n${ORDER}`],
  ["backticks in an unquoted heredoc", `cat >> notes.md <<-E\n\tit's \`sleep 5\`\n\tE\n${ORDER}`],
  ["after a comment with an apostrophe", `# don't wait\nsleep 5; ${ORDER}`],
  ["after a notes heredoc with an apostrophe", `cat >> notes.md <<'E'\ndon't attack\nE\nsleep 5; ${ORDER}`],
  ["a substitution in arithmetic", `n=$(( $(sleep 5; echo 2) + 1 )); ${ORDER}`],
  ["a substitution in a default value", `x=\${n:-$(sleep 5)}; ${ORDER}`],
  ["a substitution in a test", `[[ -n $x && -n $(sleep 5) ]]; ${ORDER}`],
  ["after a test, and a braced duration", `if [[ -n $n ]]; then sleep \${n}; fi; ${ORDER}`],
  ["after arithmetic", `n=$((1<<2)); sleep $n; ${ORDER}`],
];

const DOES_NOT_RUN = [
  ["a game command alone", ORDER],
  ["the word in an order's intent", `$S order --json '{"kind":"go_to","intent":"hold; sleep 5 then attack"}'`],
  ["the word as an argument", `$S order --intent sleep 5`],
  ["the word in an echo to a notes file", `${ORDER}; echo "sent; sleep 5 was refused $(date -u +%FT%TZ)" >> notes.md`],
  ["the word in an unquoted echo", `${ORDER}; echo no sleep 5`],
  ["the word in a notes heredoc", `${ORDER}; cat >> notes.md <<'E'\nsleep 5 is refused\nE\n`],
  ["the word in a tab-stripped heredoc", `cat >> notes.md <<-E\n\tsleep 5\n\tE\n${ORDER}`],
  ["a substitution in a quoted heredoc", `cat >> notes.md <<'E'\n$(sleep 5)\nE\n${ORDER}`],
  ["a substitution in a heredoc with an escaped end word", `cat >> notes.md <<\\E\n$(sleep 5)\nE\n${ORDER}`],
  ["an escaped substitution in an unquoted heredoc", `cat >> notes.md <<E\nsleep 5; \\$(sleep 5)\nE\n${ORDER}`],
  ["a here-string beside a script file", `bash x.sh <<< 'sleep 5'; ${ORDER}`],
  ["a here-string that is only data", `cat <<< 'sleep 5' >> notes.md; ${ORDER}`],
  ["code in another language, which is not read", `python3 -c 'print("sleep(5)")'; node -e 'console.log(/sleep(5)/)'; ${ORDER}`],
  ["a lookup of the command", `command -v sleep; ${ORDER}`],
  ["a lookup of several commands", `command -v sleep bash; command -pV sleep bash; ${ORDER}`],
  ["a test", `[[ $x =~ (sleep 5) || sleep ]]; ${ORDER}`],
  ["a default value", `echo \${x:-;sleep 5}; ${ORDER}`],
  ["an array's items", `steps=(sleep 5); ${ORDER}`],
  ["a case pattern", `case $x in wait) :;; sleep) :;; esac; ${ORDER}`],
  ["a comment", `${ORDER} # then sleep 5`],
  ["a comment line", `# wait; sleep 5\n${ORDER}`],
  ["a search for the word", `grep sleep notes.md; ${ORDER}`],
  ["a file named sleep", `cat < sleep; ${ORDER} > sleep`],
  ["other names that hold the word", `sleepy 5; nosleep 5; sleep.sh; ${ORDER}`],
  ["env with a split string on a game command", `env -S 'A=1 $S' order --intent sleep; ${ORDER}`],
  ["env with a split string whose operator is only a word", `env -S 'echo ; sleep 5'; ${ORDER}`],
  ["timeout on a game command", `timeout 20 ${ORDER}`],
  ["timeout on a game command whose intent is the word", `timeout 20 $S order --intent sleep`],
  ["wait", `$S observe & wait; ${ORDER}`],
  ["observe with its own wait", `$S observe --wait 10; ${ORDER}`],
  ["bash -c without a sleep", `bash -c "$S order --intent 'sleep 5'"`],
  ["unfinished quotes", `${ORDER} "sleep 5`],
  ["nothing", ""],
];

describe("textSleeps", () => {
  it.each(RUNS)("runs a sleep: %s", (_name, text) => expect(textSleeps(text)).toBe(true));
  it.each(DOES_NOT_RUN)("runs no sleep: %s", (_name, text) => expect(textSleeps(text)).toBe(false));
});

describe("commandSleeps on a process's own words", () => {
  it("reads the text of a shell started with -c", () => {
    expect(commandSleeps(["/bin/bash", "-c", `sleep 5; ${ORDER}`, ""])).toBe(true);
    expect(commandSleeps(["/bin/bash", "-c", ORDER, ""])).toBe(false);
  });

  it("finds none in the harness's own words, an interactive shell's, or no words", () => {
    expect(commandSleeps(["node", "bin/antwars-seat", "order", "--json", '{"intent":"sleep(5); sleep 5"}', ""])).toBe(false);
    expect(commandSleeps(["bash", "-s", ""])).toBe(false);
    expect(commandSleeps([])).toBe(false);
  });
});
