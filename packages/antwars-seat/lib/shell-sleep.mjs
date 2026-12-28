// Says whether a shell command runs a sleep. Only a sleep that would run
// counts: seats write free text beside their game commands (an order's intent,
// a line added to a notes file), so the word alone, in quoted text, a comment,
// an argument or a heredoc written to a file, is not a sleep.
//
// This reads the text far enough to find each simple command's words. It
// expands nothing, so a command name held in a variable is not seen, and
// neither is what a script file runs.

/** Words that may stand before a command's name. */
const KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "{", "!"]);
/** Commands that run the command given as their arguments. */
const RUNNERS = new Set(["builtin", "command", "env", "exec", "nice", "nohup", "setsid", "stdbuf", "sudo", "time", "timeout", "xargs"]);
const SHELL = /^(?:ba|da|k|z)?sh$/;
const SCRIPTING = /^(?:node|perl|python[\d.]*|ruby)$/;
const ASSIGNMENT = /^\w+\+?=/;

/** Whether one simple command, given as its words and any heredoc it reads, runs a sleep. */
export function commandSleeps(words, heredoc = "") {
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
  if (name === "sleep") return true;
  if (name === "eval") return textSleeps(args.join(" "));
  if (SHELL.test(name)) return textSleeps(code(/^-\w*c$/));
  if (SCRIPTING.test(name)) return /\bsleep\s*\(/.test(code(/^-\w*[ce]$/));
  if (!RUNNERS.has(name)) return false;
  // Skip the runner's own options and numbers (timeout 5, nice -n 5) to the command it runs.
  const run = args.findIndex((arg) => !/^[-\d]/.test(arg));
  return run >= 0 && commandSleeps(args.slice(run), heredoc);
}

/** Whether shell text runs a sleep, anywhere in it. */
export function textSleeps(text) {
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
  const character = () => {
    let match = take(/\\([^])/y);
    if (match) return match[1] === "\n" ? "" : match[1];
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
    while (pos < text.length && text[pos] !== '"') quoted += character();
    pos += 1;
    return quoted;
  };

  const readHeredocs = () => {
    for (const { words, end, tabs } of heredocs.splice(0)) {
      const body = [];
      while (pos < text.length) {
        const line = take(/([^\n]*)\n?/y)[1];
        if ((tabs ? line.replace(/^\t+/, "") : line) === end) break;
        body.push(line);
      }
      found ||= commandSleeps(words, body.join("\n"));
    }
  };

  /** Reads commands up to an unquoted close, or to the end of the text. */
  const commands = (close) => {
    let words = [];
    let word = null;
    let redirect = false; // The next word is a redirection's target, not one of the command's words.
    const endWord = () => {
      if (word === null) return;
      if (!redirect) words.push(word);
      redirect = false;
      word = null;
    };
    const endCommand = () => {
      endWord();
      redirect = false;
      found ||= commandSleeps(words);
      words = [];
    };
    while (pos < text.length && text[pos] !== close) {
      let match;
      if (take(/\\\n/y)) continue;
      if (take(/[ \t]+/y)) endWord();
      else if (take(/\n/y)) {
        endCommand();
        readHeredocs();
      } else if (word === null && take(/#[^\n]*/y)) continue;
      else if ((match = take(/<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()'"]+))/y))) {
        endWord();
        heredocs.push({ words, end: match[2] ?? match[3] ?? match[4], tabs: match[1] !== "" });
      } else if (take(/&>>?|[<>]+[&|]?/y)) {
        if (/^\d+$/.test(word ?? "")) word = null; // The 2 of 2>file.
        endWord();
        redirect = true;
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

  commands(null);
  return found;
}
