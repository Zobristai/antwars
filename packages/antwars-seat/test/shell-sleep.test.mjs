// Sleeps, timed waits and loops count in command positions, not in free text
// a seat writes beside its game command.
import { describe, expect, it } from "vitest";
import { escapePattern } from "../lib/code-wait.mjs";
import { commandLoops, commandSleeps, commandWaits, textSleeps } from "../lib/shell-sleep.mjs";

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

describe("escapePattern", () => {
  it("makes a pattern that matches only the text itself", () => {
    const text = String.raw`$a.b\d*+?^(c)[e]{2}|/-`;
    expect(new RegExp(`^${escapePattern(text)}$`).test(text)).toBe(true);
    for (const char of String.raw`\^$.*+?()[]{}|`) expect(`x${char}`.replace(new RegExp(escapePattern(char), "g"), "-")).toBe("x-");
  });
});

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

describe("commandLoops", () => {
  const loops = (text) => commandLoops(["/bin/bash", "-lc", text, ""]);

  it.each([
    ["an observe loop before a game command", `for i in 1 2; do $S observe --wait 10; done; ${ORDER}`],
    ["a multiline loop after the command", `${ORDER}\nwhile read -r line\ndo\n echo "$line"\ndone < notes`],
    ["an until loop around the command", `until false; do ${ORDER}; break; done`],
    ["an implicit list", `for x; do :; done`],
    ["an arithmetic for", `for ((i=0;i<2;i++)) do :; done`],
    ["a braced for body", `for i in a; { echo "$i"; }`],
    ["a line continuation", `whi\\\nle false; do :; done`],
    ["a branch", `if true; then for i in a; do :; done; fi`],
    ["a pipeline", `cat notes | while read x; do :; done`],
    ["a function", `f() { until [[ -e x ]]; do :; done; }; f`],
    ["a named function", `function f { for x in a; do :; done; }; f`],
    ["a named coprocess", `coproc worker while true; do break; done`],
    ["a timed loop", `time -p until false; do break; done`],
    ["a subshell", `(while ((i++ < 1)); do :; done)`],
    ["a substitution", `echo "$(for i in a; do echo "$i"; done)"`],
    ["esac as a pattern alternative", `echo "$(case x in x|esac) :;; esac; for i in 1 2; do :; done)"`],
    ["nested case arms", `echo "$(case x in x) case y in y) :;; esac; while false; do :; done;; esac)"`],
    ["an expanded heredoc", `cat <<E\n$(while false; do :; done)\nE`],
    ["a shell heredoc", `sh <<'E'\nuntil true; do :; done\nE`],
    ["a nested shell", `env bash -c 'for i in a; do :; done'`],
    ["eval", `eval 'while false; do :; done'`],
  ])("finds %s", (_name, text) => expect(loops(text)).toBe(true));

  it.each([
    ["arguments", `echo for while until do done`],
    ["a comment", `: # until false; do :; done`],
    ["an intent", `$S order --json '{"intent":"for i in 1; do :; done"}'`],
    ["a note", `cat <<'END'\nwhile true; do :; done\nEND`],
    ["an unquoted heredoc", `cat <<END\nfor i in a; do :; done\nEND`],
    ["escaped or quoted words", `\\for i; 'while' true; "until" false; { :; }`],
    ["a printed script", `printf '%s' 'while true; do :; done'`],
    ["an array", `words=(for while until do done)`],
    ["a test", `[[ $x == for || $x == while ]]`],
    ["a case pattern", `case $x in a) :;; for|while|until) :;; do) :;; esac`],
    ["patterns with spaces before the close", `case x in for ) :;; do ) :;; esac`],
    ["quoted text after an empty case", `echo "$(case x in esac) :;; esac; for i in 1 2; do :; done)"`],
    ["text after a substitution", `echo "$(case x in x) :;; esac); for i in a; do :; done"`],
    ["a filename", `echo test > for; cat < while; { :; }`],
    ["a lookup", `command -v for while until`],
    ["another language", `node -e 'for (;;) { break; }'`],
  ])("ignores loop words in %s", (_name, text) => expect(loops(`${text}\n${ORDER}`)).toBe(false));
});

describe("commandWaits", () => {
  const waits = (text) => commandWaits(["/bin/bash", "-c", text, ""]);

  it.each([
    ["a Node timer", `node -e 'setTimeout(()=>{}, 10500)'`],
    ["a Node timer in double quotes with a variable delay", `node -e "setTimeout(()=>{}, $MS)"`],
    ["a Node timer after other options", `node --no-warnings --input-type=module -r fs --eval='await new Promise(r => setTimeout(r, 5000))'`],
    ["a printed Node timer", `node -pe 'setTimeout(()=>{}, 5e3)'`],
    ["a Node timer that ends the process", `node -e 'setTimeout(()=>process.exit(0), 10500)'`],
    ["a Node timer beside useful work", `node -e 'const v=JSON.parse(require("fs").readFileSync("o.json","utf8")); console.log(v.tick); setTimeout(()=>{}, 4000)'`],
    ["a Node timer that sends a command", `node -e 'setTimeout(() => require("child_process").execSync("$S order"), 5000)'`],
    ["a Node timer cleared only in its own callback", `node -e 'const t = setTimeout(() => { clearTimeout(t); }, 5000)'`],
    ["a Node interval cleared only in its own callback", `node -e 'let n=0; const t=setInterval(()=>{ if (++n>5) clearInterval(t); }, 1000)'`],
    ["a Node timer when another timer is cleared", `node -e 'const a=setTimeout(f,9); clearTimeout(a); const b=setTimeout(()=>{}, 5000)'`],
    ["a Node timer in a template", "node -e 'console.log(`${await new Promise(r => setTimeout(r, 5000))}`)'"],
    ["a Node timer after a template with nested braces", "node -e 'console.log(`${JSON.stringify({a:{b:{c:1}}})} \"`); setTimeout(()=>{}, 5000)'"],
    ["a Node timer after a quote in a regular expression", `node -e 's.replace(/"/g, ""); setTimeout(()=>{}, 5000)'`],
    ["a Node timer after a comment with an apostrophe", `node -e "// don't\nsetTimeout(()=>{}, 5000)"`],
    ["a Node promise timer", `node -e 'require("timers/promises").setTimeout(5000)'`],
    ["a Node timer after an option whose value is the next word", `node --input-type module -e 'setTimeout(()=>{},10500)'`],
    ["a Node timer after other options with separate values", `node --title seat --env-file .env --disable-warning DEP0040 -e 'setTimeout(()=>{},10500)'`],
    ["a Python sleep after options with separate values", `python3 -W ignore --check-hash-based-pycs default -uc 'import time; time.sleep(5)' -c 'pass'`],
    ["a renamed Node promise timer", `node --input-type=module -e 'import { setTimeout as sleep } from "node:timers/promises"; await sleep(10500)'`],
    ["a Node promise timer renamed by require", `node -e 'const {setTimeout: s} = require("timers/promises"); s(5000)'`],
    ["a Node promise timer renamed from timers", `node -e 'const {setTimeout: s} = require("timers").promises; s(5000)'`],
    ["a Node promise timer under its own name", `node --input-type=module -e 'import { setTimeout } from "timers/promises"; await setTimeout(5000)'`],
    ["a Node promise interval", `node --input-type=module -e 'import { setInterval as every } from "timers/promises"; for await (const _ of every(1000)) break'`],
    ["a Node timer beside an unused promise timer", `node -e 'const {setTimeout: s} = require("timers/promises"); setTimeout(()=>{}, 5000)'`],
    ["a Node promise timer through its module", `node -e 'const t = require("node:timers/promises"); t.setTimeout(5000)'`],
    ["a Node promise timer through an awaited import", `node --input-type=module -e 'const t = await import("timers/promises"); await t.setTimeout(5000); (await import("fs")).x'`],
    ["a Node promise timer called on an awaited import", `node --input-type=module -e 'await (await import("timers/promises")).setTimeout(5000)'`],
    ["a Node promise timer through an import of everything", `node --input-type=module -e 'import * as t from "timers/promises"; await t.setTimeout(5000)'`],
    ["a Node promise timer through then", `node -e 'import("timers/promises").then(t => t.setTimeout(5000))'`],
    ["a renamed Node promise timer through then", `node -e 'import("timers/promises").then(({setTimeout: s}) => s(5000))'`],
    ["a sleep run by Node with options", `node -e 'require("child_process").execSync("sleep 5", {stdio: "inherit"})'`],
    ["a wait in Node run by Node, with escaped quotes", `node -e 'require("child_process").execSync("node -e \\"setTimeout(()=>{}, 5000)\\"")'`],
    ["a Node timer assigned from its module", `node -e 'const t=require("node:timers").setTimeout(()=>{},5000)'`],
    ["a Node timer assigned from its module when another is cleared", `node -e 'const t=require("node:timers").setTimeout(()=>{},5000); clearTimeout(u)'`],
    ["a Node timer assigned from its module and cleared only in its own callback", `node -e 'const t=require("node:timers").setTimeout(()=>clearTimeout(t),5000)'`],
    ["a Node promise timer with options and no ref", `node -e 'require("node:timers/promises").setTimeout(5000,null,{signal})'`],
    ["a referenced Node promise timer", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:true})'`],
    ["a Node promise timer whose value, not options, says ref: false", `node -e 'require("node:timers/promises").setTimeout(5000,{ref:false})'`],
    ["a Node promise timer whose ref: false is overridden", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false,ref:true})'`],
    ["a Node promise timer whose ref: false may be overridden", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false,...more})'`],
    ["a Node promise timer whose ref: false is overridden by a computed name", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false,["ref"]:true})'`],
    ["a Node promise timer whose ref: false is overridden by a joined name", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false,["r"+"ef"]:true})'`],
    ["a Node promise timer whose ref: false is overridden by a quoted name", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false,"ref":true})'`],
    ["a Node promise timer whose ref: false is overridden by an escaped quoted name", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false,"r\\x65f":true})'`],
    ["a Node promise timer whose ref: false is overridden by an escaped name", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false,r\\u0065f:true})'`],
    ["a Node promise timer with ref: false only inside another option's name", `node -e 'require("node:timers/promises").setTimeout(5000,null,{"ref:false,x":1})'`],
    ["a Node promise timer whose ref: false is only in a nested value", `node -e 'require("node:timers/promises").setTimeout(5000,null,{signal:pick({ref:false})})'`],
    ["a Node promise timer whose ref: false is not the whole value", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:x?true:false})'`],
    ["a Node promise timer whose ref: false is overridden by a getter", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false,get ref(){return true}})'`],
    ["a Node promise timer whose options are moved by a spread", `node -e 'require("node:timers/promises").setTimeout(...[5000,null],undefined,{ref:false})'`],
    ["a referenced Node timer beside an unreffed promise timer", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false}); setTimeout(()=>{},5000)'`],
    ["a Node scheduler wait", `node -e 'require("timers/promises").scheduler.wait(5000)'`],
    ["a Node promise timer held in a name", `node -e 'const nap = require("timers/promises").setTimeout; nap(5000)'`],
    ["a callback timer through its module", `node -e 'const t = require("node:timers"); t.setTimeout(() => {}, 5000)'`],
    ["a sleep run through a renamed child_process function", `node -e 'const {execSync: run} = require("child_process"); run("sleep 5")'`],
    ["a sleep run through an imported child_process", `node --input-type=module -e 'import cp from "node:child_process"; cp.execFileSync("sleep", ["5"])'`],
    ["a promisified Node timer", `node -e 'require("util").promisify(setTimeout)(5000)'`],
    ["a named promisified Node timer", `node -e 'const $nap = require("util").promisify(setTimeout); $nap(5000)'`],
    ["Atomics.wait", `node -e 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000)'`],
    ["a Node loop on the clock", `node -e 'const end=Date.now()+5000; while (Date.now() < end);'`],
    ["a Node for loop on the clock", `node -e 'for (const s=Date.now(); Date.now()-s < 5000;);'`],
    ["a sleep run by Node", `node -e 'require("child_process").execSync("sleep 5")'`],
    ["a sleep run by Node with arguments", `node -e 'const {spawnSync}=require("node:child_process"); spawnSync("sleep", ["5"])'`],
    ["a sleep run by Node from a template", "node -e 'require(\"child_process\").execSync(`sleep ${n}`)'"],
    ["a Node heredoc", `node <<'E'\nsetTimeout(()=>{}, 5000)\nE`],
    ["a Node heredoc named -", `node - x <<'E'\nsetTimeout(()=>{}, 5000)\nE`],
    ["a Node here-string", `node <<< 'setTimeout(()=>{}, 5000)'`],
    ["Node by path, behind env", `env A=1 /usr/bin/node -e 'setTimeout(()=>{}, 5000)'`],
    ["Bun", `bun -e 'await Bun.sleep(5000)'`],
    ["Python", `python3 -c 'import time; time.sleep(5)'`],
    ["Python with joined options", `python3.12 -uc "from time import sleep; sleep(0.5)"`],
    ["Python with ANSI-C quotes", `python3 -c $'import time\\ntime.sleep(5)'`],
    ["a Python heredoc", `python3 - <<'E'\nimport time\n# don't stop\ntime.sleep(5)\nE`],
    ["Python after a docstring", `python3 - <<'E'\n"""it's a note"""\nimport asyncio\nasyncio.run(asyncio.sleep(5))\nE`],
    ["a wait in a Python f-string", `python3 -c 'import time; print(f"{time.sleep(1)}")'`],
    ["a wait in a Python f-string after other text and values", `python3 -c 'import time; print(rf"{{x}} {v["a"]:>{w}} it\\"s {time.sleep(1)!r}")'`],
    ["a wait in a triple-quoted Python f-string", `python3 - <<'E'\nimport time\nprint(f"""a "b" {time.sleep(1)}""")\nE`],
    ["a wait after a Python f-string", `python3 -c 'import time; print(f"{{ {1}"); time.sleep(1)'`],
    ["a sleep run by Python from an f-string", `python3 -c 'import os; os.system(f"sleep {n}")'`],
    ["Python delays given by keyword", `python3 -c 'import asyncio; asyncio.run(asyncio.sleep(delay=n))'`],
    ["a named Python event", `python3 -c 'from threading import Event; stop = Event(); stop.wait(timeout=5)'`],
    ["a Python event", `python3 -c 'import threading; threading.Event().wait(5)'`],
    ["a Python select on nothing", `python3 -c 'import select; select.select([], [], [], 5)'`],
    ["a Python loop on the clock", `python3 -c $'import time\\ne=time.time()+5\\nwhile time.time() < e: pass'`],
    ["a sleep run by Python", `python3 -c 'import os; os.system("sleep 5")'`],
    ["a sleep run by Python with options", `python3 -c 'import subprocess; subprocess.run("sleep 5", shell=True)'`],
    ["a sleep run by Python with arguments", `python3 -c 'import subprocess; subprocess.run(["sleep", str(5)])'`],
    ["a wait in Node run by Python", `python3 -c 'import subprocess; subprocess.run(["node", "-e", "setTimeout(()=>{}, 5000)"])'`],
    ["Perl", `perl -e 'sleep 5'`],
    ["Perl code joined to its option", `perl -le'sleep 5'`],
    ["Ruby code joined to its option", `ruby -e'sleep 5'`],
    ["a Perl select", `perl -e 'select(undef, undef, undef, 0.5)'`],
    ["Perl after a substitution with a quote", `perl -e '$_="a"; s/"//g; Time::HiRes::sleep(2.5);'`],
    ["Ruby", `ruby -rdate -e 'sleep(5)'`],
    ["a wait in a Ruby string", `ruby -e 'puts "a #{sleep 5}"'`],
    ["a sleep run in Perl backticks", "perl -e '`sleep 5`'"],
    ["a sleep run in Ruby backticks", "ruby -e 'x = `sleep 5`'"],
    ["read -t", `read -t 10`],
    ["read -t with a joined value and other options", `read -r -p 'go? ' -st5 x || true`],
    ["read -t with redirected input", `read -t 10 _ < /dev/null`],
    ["read -t on its own pipe", `read -t 10 <> <(:)`],
    ["read -t in a bash -c", `bash -c 'read -t "$n"'`],
    ["timeout on tail -f /dev/null", `timeout 10 tail -f /dev/null`],
    ["timeout on tail with other options and /dev/null twice", `timeout 10 tail /dev/null -n 5 --follow -- /dev/null`],
    ["timeout on a wait", `timeout -k 1 10 node -e 'setInterval(()=>{}, 1000)'`],
    ["a wait in a substitution", `x="$(python3 -c 'import time; time.sleep(5)')"`],
    ["a wait in the background", `node -e 'setTimeout(()=>{}, 5000)' & wait`],
  ])("finds %s", (_name, text) => {
    expect(waits(`${text}\n${ORDER}`)).toBe(true);
    expect(waits(`${ORDER}\n${text}`)).toBe(true);
  });

  it.each([
    ["nothing else", `:`],
    ["a shell sleep, which is reported as one", `sleep 5`],
    ["parsing a saved reply in Node", `node -e '
const fs=require("fs");
const lines=fs.readFileSync(".antwars-seat/obs.json","utf8").trim().split("\\n");
const v=JSON.parse(lines[0]).view;
const held=(x,y)=>{const i=y*128+x; return (buf[i>>3]>>(i&7))&1;};
for (const [x,y] of [[44,76],[46,78]]) { console.log(x,y,"held?",held(x,y)/2,Math.hypot(x-16,y-64).toFixed(2)); }
console.log(lines.slice(0,4).join("\\n"), \`tick \${v.tick} at \${Date.now()}\`);
'`],
    ["parsing a saved reply in Python", `python3 -c 'import json,time; v=json.load(open("o.json")); print(v["tick"], time.time())'`],
    ["parsing a piped reply", `cat o.json | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).tick))'`],
    ["a printed wait", `node -e 'console.log("setTimeout(()=>{}, 5000)")'; python3 -c 'print("time.sleep(5)")'`],
    ["waits in Node comments, templates and regular expressions", "node -e '// setTimeout(f, 5)\n/* setTimeout(f, 5) */ x=/setTimeout(f, 5)/; y=`setTimeout(f, 5)`; z=/[/]setTimeout(f, 5)/'"],
    ["waits in Python comments and docstrings", `python3 - <<'E'\n# time.sleep(5)\n"""it's time.sleep(5)"""\nprint(1)\nE`],
    ["a wait in text after a Perl substitution with a quote", `perl -ne 's/"//g; print "sleep 5"; print q{sleep 5}; # sleep 5' o.txt`],
    ["a renamed Node promise timer that is not called", `node -e 'const {setTimeout: delay} = require("timers/promises"); console.log("ready")'`],
    ["a named promisified Node timer that is not called", `node -e 'const nap = require("util").promisify(setTimeout); console.log("ready")'`],
    ["a zero callback delay beside a promise timer import", `node -e 'const {setTimeout: delay} = require("timers/promises"); setTimeout(() => {}, 0); delay(0)'`],
    ["a zero global delay beside a promise timer module", `node -e 'const t = require("timers/promises"); setTimeout(() => {}, 0); globalThis.setTimeout(f, 0); t.setTimeout(0)'`],
    ["a zero callback delay beside the promise module's name in text", `node -e 'const t=require("node:timers"); t.setTimeout(()=>{},0); console.log("timers/promises")'`],
    ["a zero callback delay beside an unused promise module", `node -e 'const p=require("timers/promises"); const t=require("timers"); t.setTimeout(()=>{},0)'`],
    ["a regular expression run beside child_process", `node -e 'const cp=require("child_process"); re.exec("sleep 5"); /a/.exec("sleep 5"); console.log("child_process")'`],
    ["zero delays given by keyword or in other spellings", `python3 -c 'import asyncio; from threading import Event; e=Event(); print(e.wait(timeout=0), e.wait(timeout = 0.0), Event().wait(0)); asyncio.run(asyncio.sleep(delay=0))'; node -e 'setTimeout(f, 0x0); setTimeout(f, -1)'; perl -e 'select(undef, undef, undef, 0); sleep 0'; read -t 0.0`],
    ["a Python process's time limit beside an event", `python3 -c 'import threading; e = threading.Event(); p.wait(5); e.set()'`],
    ["wait words in a Python f-string's text", `python3 -c 'print(f"time.sleep(5) {{time.sleep(5)}} {v} time.sleep(5)")'; python3 -c 'print("{time.sleep(5)}")'`],
    ["wait words in Ruby string text", `ruby -e 'puts "sleep 5 #{x} sleep 5"'`],
    ["zero delays", `node -e 'setTimeout(f, 0); setTimeout(f); setImmediate(f)'; python3 -c 'import time; time.sleep(0)'; read -t 0`],
    ["a Node timer that is cleared", `node -e 'const t = setTimeout(() => process.exit(1), 5000); work().then(() => clearTimeout(t))'`],
    ["a Node timer through its module that is cleared", `node -e 'const t = require("timers"); const u = t.setTimeout(f, 5000); work().then(() => clearTimeout(u))'`],
    ["a Node timer assigned from its module and cleared", `node -e 'const t=require("node:timers").setTimeout(()=>{},5000); clearTimeout(t)'`],
    ["a Node timer assigned from an awaited import and cleared", `node --input-type=module -e 'const t = (await import("node:timers")).setTimeout(f, 5000); await work(); clearTimeout(t)'`],
    ["a Node timer assigned from its module and unreffed", `node -e 'const t=require("node:timers").setTimeout(()=>{},5000); t.unref()'`],
    ["an unreffed Node promise timer", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false})'`],
    ["an unreffed Node promise timer with more options", `node -e 'const {setTimeout: s} = require("timers/promises"); s(5000, undefined, { signal, "ref": false })'`],
    ["an unreffed Node promise timer with an indexed signal", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false,signal:signals[0]})'`],
    ["an unreffed Node promise timer with an indexed signal by name", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false,signal:all["ref"].signal})'`],
    ["an unreffed Node promise timer with a nested value", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false,signal:AbortSignal.any([a,{ref:true}.b]),})'`],
    ["an unreffed Node promise timer with another computed name", `node -e 'require("node:timers/promises").setTimeout(5000,null,{ref:false,["signal"]:s})'`],
    ["a Node promise timer whose last ref is false", `node -e 'require("node:timers/promises").setTimeout(5000,null,{...more,["ref"]:true,ref:false})'`],
    ["an unreffed promisified Node timer", `node -e 'require("util").promisify(setTimeout)(5000, null, {ref: false})'`],
    ["an unreffed Node scheduler wait", `node -e 'require("timers/promises").scheduler.wait(5000, {ref: false})'`],
    ["a Node timer that is unreffed", `node -e 'setTimeout(() => process.exit(1), 5000).unref(); const u=setTimeout(f, 9); u.unref(); work()'`],
    ["library time limits", `node -e 'fetch(u, { signal: AbortSignal.timeout(5000) })'; python3 -c 'import subprocess; subprocess.run(["ls"], timeout=5)'`],
    ["a Python select on files", `python3 -c 'import select,sys; select.select([sys.stdin], [], [], 5)'`],
    ["a Node loop over dates", `node -e 'while (d < new Date("2026-01-01")) d.setDate(d.getDate()+1)'`],
    ["harmless commands with options", `python3 -c 'import subprocess; subprocess.run(["echo", "sleep 5"], timeout=9); subprocess.run("echo sleep 5", shell=True)'`],
    ["a harmless command run by Node", `node -e 'require("child_process").execSync("date; echo sleep 5")'`],
    ["a script file with a code-like argument", `node x.mjs -e 'setTimeout(f, 5000)'; python3 x.py -c 'time.sleep(5)'`],
    ["a heredoc that is a script's input", `node x.mjs <<'E'\nsetTimeout(f, 5000)\nE`],
    ["code written to a file", `cat > notes.md <<'E'\nnode -e 'setTimeout(()=>{}, 5000)'; read -t 5\nE`],
    ["wait words in an echo", `echo "node -e setTimeout(f, 5000); read -t 5" >> notes.md; echo read -t 5`],
    ["wait words in an intent", `$S observe; : '{"intent":"setTimeout(f, 5000); time.sleep(5); read -t 5"}'`],
    ["wait words in a comment", `: # node -e 'setTimeout(()=>{}, 5000)'; read -t 5`],
    ["read without a time", `read -r line < notes.md; read -p '-t 5' x`],
    ["a code option among a Python program's arguments", `python3 -c 'import sys; print(sys.argv)' -c 'time.sleep(5)'`],
    ["a code option among a Python module's arguments", `python3 -m json.tool -c 'time.sleep(5)'; python3 -m json.tool <<'E'\ntime.sleep(5)\nE`],
    ["a code option after the end of the options", `python3 - -c 'time.sleep(5)' <<'E'\nprint(1)\nE\nperl -e 'print "@ARGV"' -- -e 'sleep 5'; node -e 'console.log(1)' -- -e 'setTimeout(f, 5000)'`],
    ["timeout on tail following a real file beside /dev/null", `timeout 5 tail -f play.log /dev/null; timeout 5 tail -f /dev/null play.log; timeout 5 tail -n 5 -f play.log -- /dev/null`],
    ["timeout on other commands", `timeout 5 tail -f play.log; timeout 5 cat o.json; timeout 9 $S observe --wait 5`],
    ["tail -f with no timeout", `tail -f /dev/null & kill $!`],
  ])("accepts %s", (_name, text) => {
    expect(waits(`${text}\n${ORDER}`)).toBe(false);
    expect(waits(`${ORDER}\n${text}`)).toBe(false);
  });

  it("accepts timeout on a game command, and wait words in its arguments", () => {
    expect(waits(`timeout 20 ${ORDER}`)).toBe(false);
    expect(waits(`timeout 20 $S order --json '{"intent":"setTimeout(f, 5000)"}'`)).toBe(false);
    expect(commandWaits(["node", "bin/antwars-seat", "order", "-e", "setTimeout(f, 5000)", ""])).toBe(false);
  });
});
