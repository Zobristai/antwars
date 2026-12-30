// Detects a deliberate timed wait in inline interpreter code (node -e,
// python3 -c and similar), for shell-sleep.mjs. Strings, comments and regular
// expressions are taken out first, so a wait's name in text does not count.
//
// This matches the usual ways to wait; it does not run or fully parse the
// code. A wait held under another name is not seen. A zero delay is no wait,
// and neither is a library call's own time limit (a timeout option).

const STRING = String.raw`"((?:\\[^]|[^"\\])*)"|'((?:\\[^]|[^'\\])*)'`;
/** A regular expression: a slash where a value may start. */
const REGEX = String.raw`\/(?<=(?:^|[(,=:[!&|?{;~+\n]|=>|\b(?:return|typeof|and|or|if|unless|split))\s*\/)(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/`;
const BACKTICKS = "`((?:\\\\[^]|[^`\\\\])*)`";
const HASH_COMMENT = String.raw`(?<!\$)#[^\n]*`;
/** Perl's q{}, qq() and qw(), and its s///, tr/// and m//. */
const PERL_QUOTES = String.raw`(?<![$@%&\w])(?:q[qw]?\s*(?:\{([^}]*)\}|\(([^)]*)\))|(?:(?:s|tr|y)\/(?:\\.|[^/\\\n])*|m)\/(?:\\.|[^/\\\n])*\/)`;

/** Per language: its strings (captured), comments and regular expressions; calls that run a command; and what counts as a wait. */
const LANGUAGES = {
  node: {
    tokens: new RegExp(String.raw`${STRING}|\/\/[^\n]*|\/\*[^]*?\*\/|${REGEX}`, "y"),
    runs: /\b(?:exec|execFile|spawn)(?:Sync)?\s*\(/g,
    waits: nodeWaits,
  },
  python: {
    tokens: new RegExp(String.raw`"""([^]*?)"""|'''([^]*?)'''|${STRING}|#[^\n]*`, "y"),
    runs: /\b(?:system|popen|Popen|run|call|check_call|check_output|getoutput)\s*\(/g,
    waits: pythonWaits,
  },
  perl: {
    tokens: new RegExp([PERL_QUOTES, STRING, BACKTICKS, HASH_COMMENT, REGEX].join("|"), "y"),
    runs: /\b(?:system|exec)\b\s*\(?/g,
    waits: wordWaits,
  },
  ruby: {
    tokens: new RegExp([STRING, BACKTICKS, HASH_COMMENT, REGEX].join("|"), "y"),
    runs: /\b(?:system|exec|spawn)\b\s*\(?/g,
    waits: wordWaits,
  },
};

/** Whether an argument is there and is not a zero delay. */
export function isDelay(argument) {
  return Boolean(argument) && !/^(?:0*\.?0*|undefined|null|None)$/.test(argument);
}

/** The code without its text: a string leaves its index in strings, in quotes. A template's ${...} stays code. */
function separate(code, tokens, templates) {
  const strings = [];
  const braces = []; // For each open brace, whether it is a template's.
  let bare = "";
  let pos = 0;
  const take = (pattern) => {
    pattern.lastIndex = pos;
    const match = pattern.exec(code);
    if (match) pos = pattern.lastIndex;
    return match;
  };
  const keep = (text) => { bare += `"${strings.push(text) - 1}"`; };
  const template = () => {
    const [, text, end] = take(/((?:\\[^]|\$(?!\{)|[^\\$`])*)(`|\$\{)?/y);
    keep(text);
    if (end !== "${") return;
    braces.push(true);
    bare += "+(";
  };
  while (pos < code.length) {
    const token = take(tokens);
    if (token) {
      const text = token.slice(1).find((group) => group !== undefined);
      if (text === undefined) bare += " ";
      else keep(text);
    } else if (templates && take(/`/y)) template();
    else {
      const char = code[pos++];
      if (char === "{") braces.push(false);
      if (char === "}" && braces.pop()) {
        bare += ")";
        template();
      } else bare += char;
    }
  }
  return { bare, strings };
}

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
  const name = /([\w$.]+)\s*=\s*(?:global(?:This)?\.)?$/.exec(bare.slice(0, start))?.[1].replace(/[$.]/g, "\\$&");
  return name !== undefined
    && new RegExp(String.raw`\bclear(?:Timeout|Interval)\s*\(\s*${name}\s*\)|(?<![\w$.])${name}\??\.unref\s*\(`).test(bare.slice(0, start) + bare.slice(end));
}

const NODE_CLOCK = /\b(?:Date\.now|performance\.now|hrtime)\b|\bnew Date\b(?!\s*\(\s*[^\s)])/;

function nodeWaits(bare, strings) {
  const promised = [...bare.matchAll(/\b(?:from|import|require)\s*\(?\s*"(\d+)"/g)].some(([, at]) => /^(?:node:)?timers\/promises$/.test(strings[at]));
  // The promise timers are often given another name, such as sleep.
  if (promised && /\bset(?:Timeout|Interval)\s*(?:\bas\b|:)/.test(bare)) return true;
  if (/\bpromisify\s*\(\s*setTimeout\s*\)/.test(bare)) return true;
  return calls(bare, /\bset(?:Timeout|Interval)\s*\(/g).some((call) => isDelay(call.args[promised ? 0 : 1]) && !isLimit(bare, call))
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
  const { tokens, runs, waits } = LANGUAGES[language];
  const { bare, strings } = separate(code, tokens, language === "node");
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
