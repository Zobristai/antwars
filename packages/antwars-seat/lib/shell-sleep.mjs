// Detects sleeps, loops and other timed waits in shell commands. Only command
// positions count: seats write free text beside their game commands (an
// order's intent, a line added to a notes file), so the word alone, in quoted
// text, a comment, an argument or a heredoc written to a file, does not count.
// A sleep, wait or loop in a branch (after if, || or &&) counts whether or not the branch is
// taken: the text does not say, and one after the game command is not yet
// decided.
//
// This reads the text far enough to find each simple command's words. It
// expands nothing, so a command name held in a variable is not seen, and
// neither is what a script file or text piped to a shell or interpreter runs.
// Inline code in another language (python -c, node -e) is read for timed waits
// only (see code-wait.mjs).
import { isDelay, readCode } from "./code-wait.mjs";

/** Words that may stand before a command's name. */
const KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "coproc", "{", "!"]);
/** Commands that run the command given as their arguments, each with its options whose value is the next word. */
const NO_VALUES = /^$/;
const RUNNERS = new Map([
  ["builtin", NO_VALUES],
  ["command", NO_VALUES],
  ["env", /^(?:-\w*[auC]|--argv0|--unset|--chdir)$/],
  ["exec", /^-\w*a$/],
  ["nice", /^(?:-n|--adjustment)$/],
  ["nohup", NO_VALUES],
  ["setsid", NO_VALUES],
  ["stdbuf", /^(?:-[ioe]|--input|--output|--error)$/],
  ["sudo", /^(?:-\w*[CDghpRTUu]|--(?:chdir|chroot|close-from|command-timeout|group|host|other-user|prompt|user))$/],
  ["time", /^(?:-\w*[fo]|--format|--output)$/],
  ["timeout", /^(?:-\w*[ks]|--kill-after|--signal)$/],
  ["xargs", /^(?:-\w*[adEILnPs]|--(?:arg-file|delimiter|max-args|max-chars|max-procs))$/],
]);
/** env's option whose value is itself split into options and a command. */
const SPLIT_STRING = /^(?:-[0iv]*S|--split-string(?:=|$))([^]*)$/;
const ESCAPES = { f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
const SPLIT_ESCAPES = { ...ESCAPES, _: " " };
const SHELL = /^(?:ba|da|k|z)?sh$/;
const SHELL_VALUES = /^(?:[-+]\w*[oO]|--rcfile|--init-file)$/;
/** Node's long options, other than those for code, whose value may be the next word. */
const NODE_VALUES = ["allow-fs-(?:read|write)", "conditions", "(?:experimental-)?config-file", "cpu-prof-(?:dir|interval|name)",
  "diagnostic-dir", "disable-(?:proto|warning)", "dns-result-order", "env-file(?:-if-exists)?", "(?:experimental-)?loader", "experimental-package-map",
  "heap-prof-(?:dir|interval|name)", "heapsnapshot-(?:near-heap-limit|signal)", "icu-data-dir", "import", "input-type",
  "(?:debug|inspect)-port", "inspect-publish-uid", "localstorage-file", "max-http-header-size", "max-old-space-size-percentage", "network-family-autoselection-attempt-timeout",
  "openssl-config", "redirect-warnings", "report-(?:dir|directory|filename|signal)", "require", "secure-heap(?:-min)?", "snapshot-blob",
  "(?:experimental-)?test-(?:concurrency|coverage-(?:branches|exclude|functions|include|lines)|global-setup|isolation|name-pattern|random-seed|reporter(?:-destination)?|rerun-failures|shard|skip-pattern|tag-filter|timeout)",
  "title", "tls-(?:cipher-list|keylog)", "trace-(?:event-categories|event-file-pattern|require-module)", "unhandled-rejections", "use-largepages",
  "v8-pool-size", "watch-kill-signal"].join("|");
/**
 * Interpreters: the options whose value (or the text after =) is code, all the options whose
 * value is the next word, and the options after which the rest are the program's own arguments.
 */
const INTERPRETERS = [
  { name: /^(?:node|nodejs|bun)$/, language: "node", code: /^(?:-p?e|-p|--eval|--print)(?:=([^]*))?$/,
    takesValue: new RegExp(`^(?:-p?e|-[prC]|--(?:eval|print|${NODE_VALUES}))$`), last: /^--?$/ },
  { name: /^python[\d.]*$/, language: "python", code: /^-[^-cmWX]*c([^]*)$/, module: /^-[^-cmWX]*m/,
    takesValue: /^(?:-[^-cmWX]*[cmWX]|--check-hash-based-pycs)$/, last: /^-(?:-?$|[^-cmWX]*[cm])/ },
  { name: /^perl[\d.]*$/, language: "perl", code: /^-(?![MmI])[^\WeE]*[eE]([^]*)$/, takesValue: /^-(?:(?![MmI])[^\WeE]*[eE]|I)$/, last: /^--?$/ },
  { name: /^ruby[\d.]*$/, language: "ruby", code: /^-(?![rI])[^\We]*e([^]*)$/, takesValue: /^-(?:(?![rI])[^\We]*e|[rIC])$/, last: /^--?$/ },
];
const READ_VALUES = /^-[ers]*[adinNptu]$/;
const TAIL_VALUES = /^(?:-\w*[cns]|--(?:bytes|lines|max-unchanged-stats|pid|sleep-interval))$/;
const ASSIGNMENT = /^\w+\+?=/;

/** How many words of args are options, or values of the options takesValue matches, up to one that last matches. */
function countOptions(args, takesValue, last = /^--$/) {
  let count = 0;
  while (/^[-+]/.test(args[count] ?? "")) {
    const option = args[count];
    count += takesValue.test(option) ? 2 : 1;
    if (last.test(option)) break;
  }
  return count;
}

/** The values given to the options that match, each attached to its option or the next word. */
function optionValues(args, takesValue, option, last) {
  const values = [];
  const count = Math.min(countOptions(args, takesValue, last), args.length);
  for (let at = 0; at < count; at += takesValue.test(args[at]) ? 2 : 1) {
    const match = option.exec(args[at]);
    if (match) values.push(match[1] || (args[at + 1] ?? ""));
  }
  return values;
}

/** Whether inline code given to an interpreter waits, itself or in a command it runs. */
function interpreterWaits({ language, code, module, takesValue, last }, args, heredoc) {
  const texts = optionValues(args, takesValue, code, last);
  // With no code option, module or script file, an interpreter runs what it reads.
  const operand = countOptions(args, takesValue, last);
  const options = args.slice(0, operand);
  if (texts.length === 0 && (operand >= args.length || options.includes("-")) && !options.some((arg) => module?.test(arg))) texts.push(heredoc);
  return texts.some((text) => {
    const { waits, commands } = readCode(text, language);
    return waits || commands.some((words) => commandSleeps(words) || commandWaits(words));
  });
}

/** tail following nothing but /dev/null never prints or ends: under timeout it only waits. */
function onlyWaits([name, ...args]) {
  if (!/(?:^|\/)tail$/.test(name) || !args.some((arg) => /^(?:-\w*[fF]|--follow(?:=.*)?)$/.test(arg))) return false;
  const files = [];
  // Its options may also follow a file.
  for (let at = countOptions(args, TAIL_VALUES); at < args.length; at += 1 + countOptions(args.slice(at + 1), TAIL_VALUES)) files.push(args[at]);
  return files.length > 0 && files.every((file) => file === "/dev/null");
}

/** The words env splits a string into: it has quotes, escapes and a comment, but no shell operators. */
function splitString(text) {
  const pieces = text.match(/\\_|#[^]*|(?:'(?:\\[^]|[^'\\])*'|"(?:\\[^]|[^"\\])*"|\\[^_]|[^\s'"\\])+/g) ?? [];
  const words = pieces.filter((piece) => !/^(?:\\_|#)/.test(piece)); // Not a separator or the comment.
  const unescape = (part) => part.replace(/\\([^])/g, (_, char) => SPLIT_ESCAPES[char] ?? char);
  return words.map((word) => word.replace(/'((?:\\[^]|[^'\\])*)'|"((?:\\[^]|[^"\\])*)"|\\[^]/g, (part, single, double) =>
    single?.replace(/\\(['\\])/g, "$1") ?? unescape(double ?? part)));
}

export function commandSleeps(words, heredoc = "") {
  return commandContains("sleep", words, heredoc);
}

export function textSleeps(text, options) {
  return textContains("sleep", text, options);
}

export function commandLoops(words) {
  return commandContains("loop", words);
}

/** A timed wait other than the shell's sleep: in inline code, read -t, or timeout around a command that only waits. */
export function commandWaits(words) {
  return commandContains("wait", words);
}

/** Follow shell text run by a simple command, including through wrappers. */
function commandContains(kind, words, heredoc = "") {
  if (words[0] === "function") return commandContains(kind, words.slice(2));
  const at = words.findIndex((word) => !KEYWORDS.has(word) && !ASSIGNMENT.test(word));
  if (at < 0) return false;
  const name = words[at].slice(words[at].lastIndexOf("/") + 1);
  const args = words.slice(at + 1);
  if (name === "sleep") return kind === "sleep" && args.length > 0;
  if (name === "eval" || name === "trap") return textContains(kind, args.slice(args[0] === "--" ? 1 : 0).join(" "));
  if (SHELL.test(name)) {
    const operand = countOptions(args, SHELL_VALUES);
    const has = (option) => args.slice(0, operand).some((arg) => option.test(arg));
    if (has(/^-\w*c/)) return textContains(kind, args[operand] ?? "");
    // With no script file named, or with -s, a shell runs what it reads.
    return (operand >= args.length || has(/^-\w*s/)) && textContains(kind, heredoc);
  }
  if (kind === "wait") {
    if (name === "read") return optionValues(args, READ_VALUES, /^-[ers]*t([^]*)$/).some(isDelay);
    const interpreter = INTERPRETERS.find((entry) => entry.name.test(name));
    if (interpreter) return interpreterWaits(interpreter, args, heredoc);
  }
  const takesValue = RUNNERS.get(name);
  if (!takesValue) return false;
  // Skip the runner's own options, and timeout's duration, to the command it runs.
  let run = countOptions(args, takesValue);
  if (name === "command" && args.slice(0, run).some((arg) => /^-\w*[vV]/.test(arg))) return false; // Only looks names up.
  const split = name === "env" ? args.slice(0, run).findIndex((arg) => SPLIT_STRING.test(arg)) : -1;
  if (split >= 0) {
    const [, joined] = SPLIT_STRING.exec(args[split]);
    const rest = args.slice(split + 1);
    return commandContains(kind, ["env", ...splitString(joined || (rest.shift() ?? "")), ...rest], heredoc);
  }
  if (name === "timeout") {
    run += 1;
    if (kind === "wait" && onlyWaits(args.slice(run))) return true;
  }
  // xargs adds the arguments it reads.
  return commandContains(kind, name === "xargs" ? [...args.slice(run), "-"] : args.slice(run), heredoc);
}

/**
 * Look for a sleep, wait or loop anywhere in shell text. With expandOnly the text is an unquoted
 * heredoc's, arithmetic, a ${...} or a [[ test ]]: only its $(...) and `...` run.
 */
function textContains(kind, text, { expandOnly = false } = {}) {
  let pos = 0;
  let found = false;
  const heredocs = []; // Opened on the current line; their bodies start on the next.

  /** Moves past a sticky pattern when it matches here. */
  const take = (pattern) => {
    pattern.lastIndex = pos;
    const match = pattern.exec(text);
    if (match) pos = pattern.lastIndex;
    return match;
  };

  /** Moves past text that is not commands, such as arithmetic, whose substitutions still run. */
  const expansion = (pattern) => {
    const match = take(pattern);
    if (match) found ||= textContains(kind, match[1], { expandOnly: true });
    return match;
  };

  /** One character of a word, or one escape, $(...) or `...`, which are read as commands. */
  const character = (quoted = false) => {
    let match = take(/\\([^])/y);
    if (match) {
      if (match[1] === "\n") return "";
      return quoted && !/["\\$`]/.test(match[1]) ? match[0] : match[1];
    }
    if (expansion(/\$\(\(([^]*?)\)\)/y) || expansion(/\$\{([^{}]*)\}/y)) return "$";
    if (take(/\$\(/y)) {
      commands(")");
      return "$";
    }
    match = take(/`((?:[^`\\]|\\[^])*)`?/y);
    if (match) {
      found ||= textContains(kind, match[1].replace(/\\([`\\$])/g, "$1"));
      return "$";
    }
    return text[pos++];
  };

  /** The next piece of a word, without its quotes. */
  const piece = () => {
    const single = take(/'([^']*)'?/y);
    if (single) return single[1];
    const escaped = take(/\$'((?:[^'\\]|\\[^])*)'?/y);
    if (escaped) return escaped[1].replace(/\\([^])/g, (whole, char) => ESCAPES[char] ?? (/['"\\?]/.test(char) ? char : whole));
    if (!take(/"/y)) return character();
    let quoted = "";
    while (pos < text.length && text[pos] !== '"') quoted += character(true);
    pos += 1;
    return quoted;
  };

  const readHeredocs = () => {
    for (const { words, end, tabs, literal } of heredocs.splice(0)) {
      const body = [];
      while (pos < text.length) {
        const line = take(/([^\n]*)\n?/y)[1];
        if ((tabs ? line.replace(/^\t+/, "") : line) === end) break;
        body.push(line);
      }
      const heredoc = body.join("\n");
      found ||= commandContains(kind, words, heredoc) || (!literal && textContains(kind, heredoc, { expandOnly: true }));
    }
  };

  /** Reads commands, or an array's items, up to an unquoted close or the end of the text. */
  const commands = (close, { items = false } = {}) => {
    let words = [];
    let word = null;
    let quoted = false;
    let commandStart = true;
    let loopHeader = false;
    // Each case has a subject, in, then patterns separated from bodies by ).
    // An unquoted esac can end the case at the start of an arm, not after |.
    const cases = [];
    const inPattern = () => cases.at(-1) === "arm" || cases.at(-1) === "pattern";
    const loopWord = () => {
      const last = cases.length - 1;
      if (cases[last] === "subject") cases[last] = "in";
      else if (cases[last] === "in") cases[last] = "arm";
      else if (cases[last] === "arm" && !quoted && word === "esac") cases.pop();
      else if (inPattern()) cases[last] = "pattern";
      else if (commandStart && !quoted) {
        if (word === "case") cases.push("subject");
        if (word === "esac") cases.pop();
        if (loopHeader && (word === "do" || word === "{")) found = true;
        if (word === "for" || word === "while" || word === "until") loopHeader = true;
      }
    };
    let input = ""; // A here-string.
    let redirect = null; // The redirection whose target is the next word, which is not one of the command's words.
    const endWord = () => {
      if (word === null) return;
      if (redirect === null) {
        if (kind === "loop" && !items) loopWord();
        // A function or coprocess name and time's -p may precede a compound command.
        const previous = words.at(-1);
        commandStart &&= !quoted && (KEYWORDS.has(word) || word === "time" || word === "function"
          || previous === "function" || previous === "coproc" || (previous === "time" && word === "-p"));
        words.push(word);
      } else if (redirect === "<<<") input = word;
      quoted = false;
      redirect = null;
      word = null;
    };
    const endCommand = () => {
      endWord();
      redirect = null;
      if (!items) found ||= commandContains(kind, words, input);
      words = [];
      commandStart = true;
      input = "";
    };
    while (pos < text.length) {
      if (text[pos] === close) {
        // Finish a possible esac before deciding whether this ) ends a
        // pattern inside the substitution or the substitution itself.
        endWord();
        if (!inPattern()) break;
      }
      let match;
      if (take(/\\\n/y)) continue;
      if (take(/[ \t]+/y)) endWord();
      else if (take(/\n/y)) {
        endCommand();
        readHeredocs();
      } else if (word === null && take(/#[^\n]*/y)) continue;
      else if (word === null && expansion(/\[\[\s([^]*?)\s\]\]/y)) continue;
      else if ((match = take(/<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|(\\?)([^\s;&|<>()'"]+))/y))) {
        endWord();
        heredocs.push({ words, end: match[2] ?? match[3] ?? match[5], tabs: match[1] !== "", literal: match[4] !== "" });
      } else if ((match = take(/&>>?|[<>]+[&|]?/y))) {
        if (/^\d+$/.test(word ?? "")) word = null; // The 2 of 2>file.
        endWord();
        redirect = match[0];
      } else if (expansion(/\(\(([^]*?)\)\)/y)) {
        endWord();
        // An arithmetic for can put do directly after the closing )).
        if (words.at(-1) === "for") commandStart = true;
      } else if (cases.at(-1) === "arm" && take(/\(/y)) {
        cases[cases.length - 1] = "pattern"; // Optional opening parenthesis.
      } else if (take(/\(/y)) {
        const items = /^\w+\+?=$/.test(word ?? "");
        endCommand();
        commands(")", { items });
      } else if (/[;&|)]/.test(text[pos])) {
        endCommand();
        if (inPattern() && text[pos] === ")") cases[cases.length - 1] = "body";
        if (cases.at(-1) === "body" && take(/;;?&|;;/y)) cases[cases.length - 1] = "arm";
        else pos += 1;
      } else {
        quoted ||= /['"\\]/.test(text[pos]);
        word = (word ?? "") + piece();
      }
    }
    endCommand();
    pos += 1;
  };

  if (expandOnly) while (pos < text.length) character(true);
  else commands(null);
  return found;
}
