// Detects a deliberate timed wait in inline interpreter code (node -e,
// python3 -c and similar), for shell-sleep.mjs. Strings, comments and regular
// expressions are taken out first, so a wait's name in text does not count.
//
// This matches the usual ways to wait; it does not run or fully parse the
// code. A wait given another name is not seen, except Node's promise timers. A
// zero delay is no wait, and neither is a library call's own time limit (a timeout option).

const STRING = String.raw`"((?:\\[^]|[^"\\])*)"|'((?:\\[^]|[^'\\])*)'`;
/** A regular expression: a slash where a value may start. */
const REGEX = String.raw`\/(?<=(?:^|[(,=:[!&|?{;~+\n]|=>|\b(?:return|typeof|and|or|if|unless|split))\s*\/)(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/`;
const HASH_COMMENT = String.raw`(?<!\$)#[^\n]*`;
/** Perl's q{}, qq() and qw(), and its s///, tr/// and m//. */
const PERL_QUOTES = String.raw`(?<![$@%&\w])(?:q[qw]?\s*(?:\{([^}]*)\}|\(([^)]*)\))|(?:(?:s|tr|y)\/(?:\\.|[^/\\\n])*|m)\/(?:\\.|[^/\\\n])*\/)`;

/** A string that holds code: how it opens, then its text up to its end or the opening of some code, which a } closes. */
const template = (open, text) => ({ open, text });
const PYTHON_FORMATS = ['"""', "'''", '"', "'"].map((quote) => template(
  new RegExp(String.raw`\b(?:[rR]?[fF]|[fF][rR])${quote}`, "y"),
  new RegExp(String.raw`((?:\\[^]|\{\{|(?!${quote})[^\\{])*)(?:${quote}|(\{))?`, "y"),
));

/** Per language: its strings (captured), comments and regular expressions; calls that run a command; and what counts as a wait. */
const LANGUAGES = {
  node: {
    templates: [template(/`/y, /((?:\\[^]|\$(?!\{)|[^\\$`])*)(?:`|(\$\{))?/y)],
    tokens: new RegExp(String.raw`${STRING}|\/\/[^\n]*|\/\*[^]*?\*\/|${REGEX}`, "y"),
    runs: (bare, strings) => moduleCalls(bare, strings, /^(?:node:)?child_process$/, "(?:exec|execFile|spawn)(?:Sync)?"),
    waits: nodeWaits,
  },
  python: {
    templates: PYTHON_FORMATS,
    tokens: new RegExp(String.raw`"""([^]*?)"""|'''([^]*?)'''|${STRING}|#[^\n]*`, "y"),
    runs: (bare) => ({ text: bare, pattern: /\b(?:system|popen|Popen|run|call|check_call|check_output|getoutput)\s*\(/g }),
    waits: pythonWaits,
  },
  perl: {
    templates: [],
    backticks: true,
    tokens: new RegExp([PERL_QUOTES, STRING, HASH_COMMENT, REGEX].join("|"), "y"),
    runs: (bare) => ({ text: bare, pattern: /\b(?:system|exec)\b\s*\(?/g }),
    waits: wordWaits,
  },
  ruby: {
    templates: [template(/"/y, /((?:\\[^]|#(?!\{)|[^\\#"])*)(?:"|(#\{))?/y)],
    backticks: true,
    tokens: new RegExp([STRING, HASH_COMMENT, REGEX].join("|"), "y"),
    runs: (bare) => ({ text: bare, pattern: /\b(?:system|exec|spawn)\b\s*\(?/g }),
    waits: wordWaits,
  },
};

/** Whether an argument, given by place or by keyword, is there and is not a zero delay. */
export function isDelay(argument = "") {
  const value = argument.replace(/^\w+\s*=\s*/, "");
  return !/^(?:undefined|null|None)$/.test(value) && !(Number(value) <= 0);
}

/** The code without its text: a string leaves its index in strings, in quotes. Code inside a string stays code. */
function separate(code, { tokens, templates, backticks }) {
  const strings = [];
  const braces = []; // For each open brace, the template it returns to, if any.
  let bare = "";
  let pos = 0;
  const take = (pattern) => {
    pattern.lastIndex = pos;
    const match = pattern.exec(code);
    if (match) pos = pattern.lastIndex;
    return match;
  };
  const keep = (text) => { bare += `"${strings.push(text) - 1}"`; };
  const readTemplate = (opened) => {
    const [, text, hole] = take(opened.text);
    keep(text);
    if (!hole) return;
    braces.push(opened);
    bare += "+(";
  };
  while (pos < code.length) {
    const opened = templates.find(({ open }) => take(open));
    if (opened) {
      readTemplate(opened);
      continue;
    }
    const command = backticks && take(/`((?:\\[^]|[^`\\])*)`/y);
    if (command) {
      bare += "system(";
      keep(command[1]);
      bare += ")";
      continue;
    }
    const token = take(tokens);
    if (token) {
      const text = token.slice(1).find((group) => group !== undefined);
      if (text === undefined) bare += " ";
      else keep(text);
      continue;
    }
    const char = code[pos++];
    if (char === "{") braces.push(null);
    const returnTo = char === "}" ? braces.pop() : null;
    if (returnTo) {
      bare += ")";
      readTemplate(returnTo);
    } else bare += char;
  }
  return { bare, strings };
}

/** Text as a pattern that matches only itself. */
export const escapePattern = (text) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** The comma-separated items from start, which follows an opening bracket, up to that bracket's end. */
function readItems(bare, start) {
  const items = [""];
  let depth = 1;
  let end = start;
  for (; end < bare.length; end += 1) {
    const char = bare[end];
    if (/[([{]/.test(char)) depth += 1;
    else if (/[)\]}]/.test(char) && (depth -= 1) === 0) break;
    if (char === "," && depth === 1) items.push("");
    else items[items.length - 1] += char;
  }
  return { items: items.map((item) => item.trim()), end: end + 1 };
}

/** Each call the pattern (ending at its parenthesis) finds: its arguments' text, and where it starts and ends. */
function calls(bare, pattern) {
  return [...bare.matchAll(pattern)].map((match) => {
    const { items, end } = readItems(bare, match.index + match[0].length);
    return { args: items, start: match.index, end };
  });
}

/** What a timer function is reached through: names, or the module itself, each with its dot. */
const THROUGH = String.raw`(?:(?:require\s*\(\s*"\d+"\s*\)|\(\s*await\s+import\s*\(\s*"\d+"\s*\)\s*\)|[\w$]+)\s*\.\s*(?:[\w$]+\s*\.\s*)*)?`;
const ASSIGNED = new RegExp(String.raw`(?<![\w$.])([\w$.]+)\s*=\s*${THROUGH}$`);

/**
 * A timer the code unrefs, or clears somewhere other than in the timer's own
 * callback, is a time limit on other work.
 */
function isLimit(bare, { start, end }) {
  if (/^\s*\.unref\s*\(/.test(bare.slice(end))) return true;
  const name = ASSIGNED.exec(bare.slice(0, start))?.[1];
  return name !== undefined
    && new RegExp(String.raw`\bclear(?:Timeout|Interval)\s*\(\s*${escapePattern(name)}\s*\)|(?<![\w$.])${escapePattern(name)}\??\.unref\s*\(`).test(bare.slice(0, start) + bare.slice(end));
}

/** An object's item: its name, undefined when the text does not show it (a spread, or a computed or escaped name), and what follows the name. */
function readItem(item, strings) {
  const [, computed, quoted, plain, rest] = /^(?:\[\s*"(\d+)"\s*\]|"(\d+)"|([\w$]+))\s*((?:[:(][^]*)?)$/.exec(item) ?? [];
  const name = plain ?? strings[computed ?? quoted];
  return { name: name?.includes("\\") ? undefined : name, rest };
}

/**
 * Whether a promise timer's options, its argument at this place, are written
 * out with ref: false, and no later item is, or could be, another ref.
 */
function isUnreffed(args, place, strings) {
  const options = args[place] ?? "";
  if (!options.startsWith("{") || args.slice(0, place).some((arg) => arg.startsWith("..."))) return false;
  const last = readItems(options, 1).items.filter(Boolean).map((item) => readItem(item, strings))
    .findLast(({ name }) => name === undefined || name === "ref");
  return last?.name === "ref" && /^:\s*false$/.test(last.rest);
}

/**
 * How to find the calls of a module's functions: a pattern, and the code to
 * match it on, in which every expression that is the module reads @. A call
 * counts through the module or under the name the code gives the function.
 */
function moduleCalls(bare, strings, module, functions) {
  const text = bare
    .replace(/\b(?:require|import)\s*\(\s*"(\d+)"\s*\)(\s*\.\s*promises\b)?/g, (whole, at, promises) => (module.test(strings[at] + (promises ? ".promises" : "")) ? "@" : whole))
    .replace(/\bfrom\s*"(\d+)"/g, (whole, at) => (module.test(strings[at]) ? "from @" : whole))
    .replace(/\(\s*await\s+@\s*\)|\bawait\s+@/g, "@");
  const names = [...text.matchAll(new RegExp(String.raw`(?<![\w$])([\w$]+)\s*=\s*@\s*\.\s*${functions}\b(?!\s*\()`, "g"))].map(([, name]) => name);
  for (const [, items, thenItems] of text.matchAll(/\{([^{}]*)\}\s*(?:=|\bfrom)\s*@(?!\s*\.)|@\s*\.\s*then\s*\((?:\s*async\b)?[\s(]*\{([^{}]*)\}/g)) {
    for (const item of (items ?? thenItems).split(",")) {
      const match = new RegExp(String.raw`^\s*(${functions})\s*(?:(?:\bas\b|:)\s*([\w$]+)\s*)?$`).exec(item);
      if (match) names.push(match[2] ?? match[1]);
    }
  }
  const modules = [...text.matchAll(/(?<![\w$])([\w$]+)\s*=\s*@(?!\s*\.)|\bimport\s+(?:\*\s*as\s+)?([\w$]+)\s*(?:,\s*\{[^{}]*\}\s*)?from\s*@|@\s*\.\s*then\s*\((?:\s*async\b)?[\s(]*([\w$]+)/g)]
    .map((match) => match[1] ?? match[2] ?? match[3]);
  const through = String.raw`(?:@|(?<![\w$.])(?:${modules.map(escapePattern).join("|") || "@"}))\s*\.\s*${functions}`;
  const named = names.map((name) => String.raw`(?<![\w$.])${escapePattern(name)}`);
  return { text, pattern: new RegExp(String.raw`(?:${[through, ...named].join("|")})\s*\(`, "g") };
}

const NODE_CLOCK = /\b(?:Date\.now|performance\.now|hrtime)\b|\bnew Date\b(?!\s*\(\s*[^\s)])/;

function nodeWaits(bare, strings) {
  const { text, pattern } = moduleCalls(bare, strings, /^(?:node:)?timers[/.]promises$/, "set(?:Timeout|Interval)");
  const promised = calls(text, pattern);
  const ends = new Set(promised.map(({ end }) => end));
  const promisified = [...text.matchAll(/(?<![\w$])([\w$]+)\s*=\s*(?:[\w$."()]*\.)?promisify\s*\(\s*setTimeout\s*\)(?!\s*\()/g)]
    .map(([, name]) => String.raw`(?<![\w$.])${escapePattern(name)}`);
  const promisedToo = calls(text, new RegExp(String.raw`(?:${[String.raw`\bpromisify\s*\(\s*setTimeout\s*\)`, ...promisified].join("|")})\s*\(`, "g"));
  return [...promised, ...promisedToo].some(({ args }) => isDelay(args[0]) && !isUnreffed(args, 2, strings))
    || calls(text, /\bscheduler\.wait\s*\(/g).some(({ args }) => isDelay(args[0]) && !isUnreffed(args, 1, strings))
    || calls(text, /\bBun\.sleep(?:Sync)?\s*\(/g).some(({ args }) => isDelay(args[0]))
    || calls(text, /\bset(?:Timeout|Interval)\s*\(/g).some((call) => !ends.has(call.end) && isDelay(call.args[1]) && !isLimit(text, call))
    // A loop whose condition reads the clock.
    || calls(text, /\bwhile\s*\(/g).some(({ args }) => NODE_CLOCK.test(args.join()))
    || calls(text, /\bfor\s*\(/g).some(({ args }) => NODE_CLOCK.test(args.join().split(";")[1] ?? ""))
    || calls(text, /\bAtomics\.wait(?:Async)?\s*\(/g).some(({ args }) => args.length < 4 || isDelay(args[3]));
}

function pythonWaits(bare) {
  // Another object's wait, such as a process's, has a time limit and not a delay.
  const events = [...bare.matchAll(/(?<![\w.])([\w.]+)\s*=\s*(?:\w+\.)*Event\s*\(/g)].map(([, name]) => String.raw`(?<![\w.])${escapePattern(name)}`);
  const eventWaits = new RegExp(String.raw`(?:${[String.raw`\bEvent\s*\(\s*\)`, ...events].join("|")})\s*\.\s*wait\s*\(`, "g");
  return calls(bare, /(?<!\bdef\s+)\bsleep\s*\(/g).some(({ args }) => isDelay(args[0]))
    || calls(bare, eventWaits).some(({ args }) => isDelay(args[0]))
    || /\bwhile\b[^:\n]*\b(?:time|monotonic|perf_counter|now)(?:_ns)?\s*\(/.test(bare)
    // select on nothing only waits; on real files its delay is a time limit.
    || calls(bare, /\bselect\s*\(/g).some(({ args }) => args.slice(0, 3).join() === "[],[],[]" && isDelay(args[3]));
}

/** Perl and Ruby, whose calls need no parentheses. */
function wordWaits(bare) {
  const sleeps = bare.matchAll(/(?<![$@%\w]|(?<!:):|\b(?:sub|def)\s+)u?sleep\b[ \t]*\(?[ \t]*([\d.]+|[$@]?[A-Za-z_]\w*)/g);
  const selects = bare.matchAll(/\bselect\s*\(?\s*(?:undef\s*,\s*){3}([^\s,;)]+)/g);
  return [...sleeps, ...selects].some(([, delay]) => isDelay(delay))
    || /\b(?:while|until)\b[^;{\n]*(?:(?<![$@%\w])time\b|\bTime\.now\b|\bclock_gettime\b)/.test(bare);
}

/**
 * What inline code does that can wait: { waits } when it waits itself, and
 * commands, the words of each command it runs, as far as its text shows them.
 */
export function readCode(code, language) {
  const { runs, waits } = LANGUAGES[language];
  const { bare, strings } = separate(code, LANGUAGES[language]);
  const { text, pattern } = runs(bare, strings);
  const commands = [...text.matchAll(pattern)].map((match) => {
    const [given] = /^(?:"\d+"|[\s,[])*/.exec(text.slice(match.index + match[0].length));
    const words = [...given.matchAll(/"(\d+)"/g)].map(([, at]) => strings[at].replace(/\\(["'`\\])/g, "$1"));
    // One string alone is shell text; a list, or a program and its list, is words.
    // The $ stands for what the code may add, such as a duration.
    return given.includes("[") || words.length > 1 ? [...words, "$"] : ["sh", "-c", `${words[0] ?? ""}$`];
  });
  return { waits: waits(bare, strings), commands };
}
