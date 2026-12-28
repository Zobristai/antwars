// Says whether a shell command runs a sleep. Only a sleep in a command
// position counts: seats write free text beside their game commands (an
// order's intent, a line added to a notes file), so the word alone, in quoted
// text, a comment, an argument or a heredoc written to a file, is not a sleep.
// A sleep in a branch (after if, || or &&) counts whether or not the branch is
// taken: the text does not say, and one after the game command is not yet
// decided.
//
// This reads the text far enough to find each simple command's words. It
// expands nothing, so a command name held in a variable is not seen, and
// neither is what a script file, text piped to a shell, or code in another
// language (python -c, node -e) runs.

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
const SPLIT_ESCAPES = { _: " ", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
const SHELL = /^(?:ba|da|k|z)?sh$/;
const SHELL_VALUES = /^(?:[-+]\w*[oO]|--rcfile|--init-file)$/;
const ASSIGNMENT = /^\w+\+?=/;

/** How many words of args are options, or values of the options takesValue matches. */
function countOptions(args, takesValue) {
  let count = 0;
  while (/^[-+]/.test(args[count] ?? "")) count += takesValue.test(args[count]) ? 2 : 1;
  return count;
}

/** The words env splits a string into: it has quotes, escapes and a comment, but no shell operators. */
function splitString(text) {
  const pieces = text.match(/\\_|#[^]*|(?:'(?:\\[^]|[^'\\])*'|"(?:\\[^]|[^"\\])*"|\\[^_]|[^\s'"\\])+/g) ?? [];
  const words = pieces.filter((piece) => !/^(?:\\_|#)/.test(piece)); // Not a separator or the comment.
  const unescape = (part) => part.replace(/\\([^])/g, (_, char) => SPLIT_ESCAPES[char] ?? char);
  return words.map((word) => word.replace(/'((?:\\[^]|[^'\\])*)'|"((?:\\[^]|[^"\\])*)"|\\[^]/g, (part, single, double) =>
    single?.replace(/\\(['\\])/g, "$1") ?? unescape(double ?? part)));
}

/** Whether one simple command, given as its words and any heredoc or here-string it reads, runs a sleep. */
export function commandSleeps(words, heredoc = "") {
  if (words[0] === "function") return commandSleeps(words.slice(2));
  const at = words.findIndex((word) => !KEYWORDS.has(word) && !ASSIGNMENT.test(word));
  if (at < 0) return false;
  const name = words[at].slice(words[at].lastIndexOf("/") + 1);
  const args = words.slice(at + 1);
  if (name === "sleep") return args.length > 0;
  if (name === "eval" || name === "trap") return textSleeps(args.slice(args[0] === "--" ? 1 : 0).join(" "));
  if (SHELL.test(name)) {
    const operand = countOptions(args, SHELL_VALUES);
    const has = (option) => args.slice(0, operand).some((arg) => option.test(arg));
    if (has(/^-\w*c/)) return textSleeps(args[operand] ?? "");
    // With no script file named, or with -s, a shell runs what it reads.
    return (operand >= args.length || has(/^-\w*s/)) && textSleeps(heredoc);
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
    return commandSleeps(["env", ...splitString(joined || (rest.shift() ?? "")), ...rest], heredoc);
  }
  if (name === "timeout") run += 1;
  // xargs adds the arguments it reads.
  return commandSleeps(name === "xargs" ? [...args.slice(run), "-"] : args.slice(run), heredoc);
}

/**
 * Whether shell text runs a sleep, anywhere in it. With expandOnly the text is an unquoted
 * heredoc's, arithmetic, a ${...} or a [[ test ]]: only its $(...) and `...` run.
 */
export function textSleeps(text, { expandOnly = false } = {}) {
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
    if (match) found ||= textSleeps(match[1], { expandOnly: true });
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
      found ||= textSleeps(match[1].replace(/\\([`\\$])/g, "$1"));
      return "$";
    }
    return text[pos++];
  };

  /** The next piece of a word, without its quotes. */
  const piece = () => {
    const single = take(/'([^']*)'?/y) ?? take(/\$'((?:[^'\\]|\\[^])*)'?/y);
    if (single) return single[1];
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
      found ||= commandSleeps(words, heredoc) || (!literal && textSleeps(heredoc, { expandOnly: true }));
    }
  };

  /** Reads commands, or an array's items, up to an unquoted close or the end of the text. */
  const commands = (close, { items = false } = {}) => {
    let words = [];
    let word = null;
    let input = ""; // A here-string.
    let redirect = null; // The redirection whose target is the next word, which is not one of the command's words.
    const endWord = () => {
      if (word === null) return;
      if (redirect === null) words.push(word);
      else if (redirect === "<<<") input = word;
      redirect = null;
      word = null;
    };
    const endCommand = () => {
      endWord();
      redirect = null;
      if (!items) found ||= commandSleeps(words, input);
      words = [];
      input = "";
    };
    while (pos < text.length && text[pos] !== close) {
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
      } else if (expansion(/\(\(([^]*?)\)\)/y)) endWord();
      else if (take(/\(/y)) {
        const items = /^\w+\+?=$/.test(word ?? "");
        endCommand();
        commands(")", { items });
      } else if (take(/[;&|)]/y)) endCommand();
      else word = (word ?? "") + piece();
    }
    pos += 1;
    endCommand();
  };

  if (expandOnly) while (pos < text.length) character(true);
  else commands(null);
  return found;
}
