// Says whether a shell command runs a sleep. Only a sleep that would run
// counts: seats write free text beside their game commands (an order's intent,
// a line added to a notes file), so the word alone, in quoted text, a comment,
// an argument or a heredoc written to a file, is not a sleep.
//
// This reads the text far enough to find each simple command's words. It
// expands nothing, so a command name held in a variable is not seen, and
// neither is what a script file, or text piped to a shell, runs.

/** Words that may stand before a command's name. */
const KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "coproc", "{", "!"]);
/** Commands that run the command given as their arguments, each with its options whose value is the next word. */
const NO_VALUES = /^$/;
const RUNNERS = new Map([
  ["builtin", NO_VALUES],
  ["command", NO_VALUES],
  ["env", /^(?:-\w*[uC]|--unset|--chdir)$/],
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
const SHELL = /^(?:ba|da|k|z)?sh$/;
const SCRIPTING = /^(?:node|perl|python[\d.]*|ruby)$/;
const ASSIGNMENT = /^\w+\+?=/;
/** The strings and comments of scripting code, which only hold text. Node comments start with //, the others' with #. */
const STRING = /"""[^]*?"""|'''[^]*?'''|"(?:[^"\\]|\\[^])*"|'(?:[^'\\]|\\[^])*'/.source;
const NODE_TEXT = new RegExp(`${STRING}|\`(?:[^\`\\\\]|\\\\[^])*\`|//[^\\n]*|/\\*[^]*?\\*/`, "g");
const OTHER_TEXT = new RegExp(`${STRING}|#[^\\n]*`, "g");

/** Whether one simple command, given as its words and any heredoc or here-string it reads, runs a sleep. */
export function commandSleeps(words, heredoc = "") {
  if (words[0] === "function") return commandSleeps(words.slice(2));
  const at = words.findIndex((word) => !KEYWORDS.has(word) && !ASSIGNMENT.test(word));
  if (at < 0) return false;
  const name = words[at].slice(words[at].lastIndexOf("/") + 1);
  const args = words.slice(at + 1);
  /** The code given after a flag such as -c, or on standard input when no file is named. */
  const code = (flag) => {
    const i = args.findIndex((arg) => flag.test(arg));
    if (i >= 0) return args[i + 1] ?? "";
    return args.every((arg) => arg.startsWith("-")) ? heredoc : "";
  };
  if (name === "sleep") return args.length > 0;
  if (name === "eval" || name === "trap") return textSleeps(args.join(" "));
  if (SHELL.test(name)) return textSleeps(code(/^-\w*c$/));
  if (SCRIPTING.test(name)) return /\bsleep\s*\(/.test(code(/^-\w*[ce]$/).replace(name === "node" ? NODE_TEXT : OTHER_TEXT, '""'));
  const takesValue = RUNNERS.get(name);
  if (!takesValue) return false;
  // Skip the runner's own options, and timeout's duration, to the command it runs.
  let run = 0;
  while (args[run]?.startsWith("-")) run += takesValue.test(args[run]) ? 2 : 1;
  if (name === "timeout") run += 1;
  // xargs adds the arguments it reads.
  return commandSleeps(name === "xargs" ? [...args.slice(run), "-"] : args.slice(run), heredoc);
}

/**
 * Whether shell text runs a sleep, anywhere in it. With expandOnly the text is an unquoted
 * heredoc's: only its $(...) and `...` run.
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

  /** One character of a word, or one escape, $(...) or `...`, which are read as commands. */
  const character = (quoted = false) => {
    let match = take(/\\([^])/y);
    if (match) {
      if (match[1] === "\n") return "";
      return quoted && !/["\\$`]/.test(match[1]) ? match[0] : match[1];
    }
    if (take(/\$\(\([^]*?\)\)/y)) return "0"; // Arithmetic.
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

  /** Reads commands up to an unquoted close, or to the end of the text. */
  const commands = (close) => {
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
      found ||= commandSleeps(words, input);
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
      else if ((match = take(/<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|(\\?)([^\s;&|<>()'"]+))/y))) {
        endWord();
        heredocs.push({ words, end: match[2] ?? match[3] ?? match[5], tabs: match[1] !== "", literal: match[4] !== "" });
      } else if ((match = take(/&>>?|[<>]+[&|]?/y))) {
        if (/^\d+$/.test(word ?? "")) word = null; // The 2 of 2>file.
        endWord();
        redirect = match[0];
      } else if (take(/\(\([^]*?\)\)/y)) endWord(); // Arithmetic.
      else if (take(/\(/y)) {
        endCommand();
        commands(")");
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
