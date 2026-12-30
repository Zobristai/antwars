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
    runs: /\b(?:exec|execFile|spawn)(?:Sync)?\s*\(/g,
    waits: nodeWaits,
  },
  python: {
    templates: PYTHON_FORMATS,
    tokens: new RegExp(String.raw`"""([^]*?)"""|'''([^]*?)'''|${STRING}|#[^\n]*`, "y"),
    runs: /\b(?:system|popen|Popen|run|call|check_call|check_output|getoutput)\s*\(/g,
    waits: pythonWaits,
  },
  perl: {
    templates: [],
    backticks: true,
    tokens: new RegExp([PERL_QUOTES, STRING, HASH_COMMENT, REGEX].join("|"), "y"),
    runs: /\b(?:system|exec)\b\s*\(?/g,
    waits: wordWaits,
  },
  ruby: {
    templates: [template(/"/y, /((?:\\[^]|#(?!\{)|[^\\#"])*)(?:"|(#\{))?/y)],
    backticks: true,
    tokens: new RegExp([STRING, HASH_COMMENT, REGEX].join("|"), "y"),
    runs: /\b(?:system|exec|spawn)\b\s*\(?/g,
    waits: wordWaits,
  },
};

/** Whether an argument is there and is not a zero delay. */
export function isDelay(argument) {
  return Boolean(argument) && !/^(?:0*\.?0*|undefined|null|None)$/.test(argument);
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

const escape = (name) => name.replace(/[$.]/g, "\\$&");

/** Each call the pattern (ending at its parenthesis) finds: its arguments' text, and where it starts and ends. */
function calls(bare, pattern) {
  return [...bare.matchAll(pattern)].map((match) => {
    const args = [""];
    let depth = 1;
    let end = match.index + match[0].length;
    for (; end < bare.length; end += 1) {
      const char = bare[end];
      if (/[([{]/.test(char)) depth += 1;
      else if (/[)\]}]/.test(char) && (depth -= 1) === 0) break;
      if (char === "," && depth === 1) args.push("");
      else args[args.length - 1] += char;
    }
    return { args: args.map((arg) => arg.trim()), start: match.index, end: end + 1 };
  });
}

/**
 * A timer the code unrefs, or clears somewhere other than in the timer's own
 * callback, is a time limit on other work.
 */
function isLimit(bare, { start, end }) {
  if (/^\s*\.unref\s*\(/.test(bare.slice(end))) return true;
  const name = /([\w$.]+)\s*=\s*(?:global(?:This)?\.)?$/.exec(bare.slice(0, start))?.[1];
  return name !== undefined
    && new RegExp(String.raw`\bclear(?:Timeout|Interval)\s*\(\s*${escape(name)}\s*\)|(?<![\w$.])${escape(name)}\??\.unref\s*\(`).test(bare.slice(0, start) + bare.slice(end));
}

const NODE_CLOCK = /\b(?:Date\.now|performance\.now|hrtime)\b|\bnew Date\b(?!\s*\(\s*[^\s)])/;

/** The names the code gives timers that return a promise, whose delay comes first: imported, or made with promisify. */
function promiseTimers(bare, strings) {
  const names = new Set();
  const imports = /\{([^{}]*)\}\s*(?:\bfrom|=[\s(]*(?:await\s*)?(?:require|import)\s*\()\s*"(\d+)"(\s*\)\s*\.promises\b)?/g;
  for (const [, items, at, promises] of bare.matchAll(imports)) {
    if (!(promises ? /^(?:node:)?timers$/ : /^(?:node:)?timers\/promises$/).test(strings[at])) continue;
    for (const [, timer, name = timer] of items.matchAll(/\b(set(?:Timeout|Interval))\b(?:\s*(?:\bas\b|:)\s*([\w$]+))?/g)) names.add(name);
  }
  for (const [, name] of bare.matchAll(/([\w$]+)\s*=\s*(?:[\w$."()]*\.)?promisify\s*\(\s*setTimeout\s*\)(?!\s*\()/g)) names.add(name);
  return names;
}

function nodeWaits(bare, strings) {
  const promised = promiseTimers(bare, strings);
  const promises = strings.some((text) => /^(?:node:)?timers\/promises$/.test(text)) || /\.promises\b/.test(bare);
  const timers = calls(bare, /\bset(?:Timeout|Interval)\s*\(/g).some((call) => {
    const owner = /([\w$]+|\))\s*\??\.\s*$/.exec(bare.slice(0, call.start))?.[1];
    const delayFirst = owner ? promises && !/^(?:global|globalThis|window)$/.test(owner) : promised.has(/^\w+/.exec(bare.slice(call.start))[0]);
    return isDelay(call.args[delayFirst ? 0 : 1]) && !isLimit(bare, call);
  });
  return timers
    || [...promised].some((name) => !/^set(?:Timeout|Interval)$/.test(name)
      && calls(bare, new RegExp(String.raw`(?<![\w$.])${escape(name)}\s*\(`, "g")).some(({ args }) => isDelay(args[0])))
    || calls(bare, /\bpromisify\s*\(\s*setTimeout\s*\)\s*\(/g).some(({ args }) => isDelay(args[0]))
    || calls(bare, /\b(?:scheduler\.wait|Bun\.sleep(?:Sync)?)\s*\(/g).some(({ args }) => isDelay(args[0]))
    // A loop whose condition reads the clock.
    || calls(bare, /\bwhile\s*\(/g).some(({ args }) => NODE_CLOCK.test(args.join()))
    || calls(bare, /\bfor\s*\(/g).some(({ args }) => NODE_CLOCK.test(args.join().split(";")[1] ?? ""))
    || calls(bare, /\bAtomics\.wait(?:Async)?\s*\(/g).some(({ args }) => args.length < 4 || isDelay(args[3]));
}

function pythonWaits(bare) {
  return calls(bare, /(?<!\bdef\s+)\bsleep\s*\(/g).some(({ args }) => isDelay(args[0]))
    || (/\bEvent\s*\(/.test(bare) && calls(bare, /\.wait\s*\(/g).some(({ args }) => isDelay(args[0])))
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
  const commands = [];
  if (language !== "node" || strings.some((text) => /^(?:node:)?child_process$/.test(text))) {
    for (const match of bare.matchAll(runs)) {
      const [given] = /^(?:"\d+"|[\s,[])*/.exec(bare.slice(match.index + match[0].length));
      const words = [...given.matchAll(/"(\d+)"/g)].map(([, at]) => strings[at]);
      // The $ stands for what the code may add, such as a duration.
      commands.push(/[[,]/.test(given) ? [...words, "$"] : ["sh", "-c", `${words[0] ?? ""}$`]);
    }
  }
  return { waits: waits(bare, strings), commands };
}
