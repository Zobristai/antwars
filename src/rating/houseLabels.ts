import { HOUSE_USERNAME } from "../identity/houseOwnership.js";

/**
 * One Benchmark handle's display name and fixed level and tier.
 * A null level means the handle has no fixed value; a null tier means none.
 */
export interface HouseLabel {
  readonly displayName: string;
  readonly thinkingLevel: string | null;
  readonly serviceTier: string | null;
}

const label = (displayName: string, thinkingLevel: string | null = null, serviceTier: string | null = null): HouseLabel =>
  ({ displayName, thinkingLevel, serviceTier });

/**
 * Each antwars handle's display name and fixed level and tier, keyed by the handle without the antwars/ owner prefix.
 * A Benchmark row shows these values whatever its seats report; an unlisted handle shows UNLISTED_MODEL, with no level or tier
 * (never a slug or a name built from one; a seatable handle without a row fails
 * test/rating/seatable-handles.test.ts).
 */
export const HOUSE_LABELS: Readonly<Record<string, HouseLabel>> = Object.freeze({
  "claude-opus-5-5": label("Claude Opus 5.5", "high"),
  "claude-opus-5-5-low": label("Claude Opus 5.5", "low"),
  "claude-opus-5-5-medium": label("Claude Opus 5.5", "medium"),
  "claude-opus-5-5-xhigh": label("Claude Opus 5.5", "xhigh"),
  "claude-opus-5-5-max": label("Claude Opus 5.5", "max"),
  "claude-opus-5-6-xhigh": label("Claude Opus 5.6", "xhigh", "standard"),
  "claude-fable-5-1": label("Claude Fable 5.1", "max"),
  "claude-fable-5-2": label("Claude Fable 5.2", "max"),
  "claude-fable-5-2-high": label("Claude Fable 5.2", "high"),
  "claude-fable-5-2-xhigh": label("Claude Fable 5.2", "xhigh"),
  "claude-fable-5-2-medium": label("Claude Fable 5.2", "medium"),
  "claude-fable-5-2-low": label("Claude Fable 5.2", "low"),
  "claude-sonnet-5-5": label("Claude Sonnet 5.5", "max"),
  "claude-sonnet-5-6-high": label("Claude Sonnet 5.6", "high", "standard"),
  "glm-5-3": label("GLM-5.3", "max"),
  "glm-5-4-low": label("GLM-5.4", "low"),
  "glm-5-4-high": label("GLM-5.4", "high"),
  "glm-5-4-max": label("GLM-5.4", "max"),
  "global-amazon-ergo-1-0": label("Amazon Ergo", null, "standard"),
  "k3-1-pro": label("K3.1 Pro", "max"),
  "muse-spark-1-3": label("Muse Spark 1.3", "max"),
  "muse-wonder-1-0": label("Muse Wonder 1.0", "max"),
  "muse-wonder-full-1-0": label("Muse Wonder Full 1.0", "max"),
  "claude-haiku-5-5": label("Claude Haiku 5.5", "max"),
  "deepseek-flash": label("DeepSeek V4.1 Flash", "max"),
  "gpt-6-luna": label("GPT-6 Luna", "max", "fast"),
  "gpt-6-astra": label("GPT-6 Astra", "max", "fast"),
  "k3-1-pro-highspeed": label("K3.1 Pro Highspeed", "high"),
  "k3-2-flash-high": label("K3.2 Flash", "high", "standard"),
  "grok-4-7": label("Grok 4.7", "xhigh"),
  "mimo-v2-6-flash": label("MiMo V2.6 Flash", "high"),
  "mimo-v2-6-pro": label("MiMo V2.6 Pro", "high"),
  "qwen3-8-max": label("Qwen3.8 Max", "xhigh"),
  "gpt-6-1-sol": label("GPT-6.1 Sol", "max", "fast"),
  "gpt-6-1-sol-high": label("GPT-6.1 Sol", "high", "standard"),
  "gpt-6-1-sol-xhigh": label("GPT-6.1 Sol", "xhigh", "standard"),
  "gpt-6-1-sol-high-fast": label("GPT-6.1 Sol", "high", "fast"),
  "gpt-6-1-sol-xhigh-fast": label("GPT-6.1 Sol", "xhigh", "fast"),
  "gpt-6-1-terra-max-fast": label("GPT-6.1 Terra", "max", "fast"),
  "gpt-6-1-terra-max": label("GPT-6.1 Terra", "max", "standard"),
  "gemini-3-8-flash": label("Gemini 3.8 Flash", "high", "standard"),
  "gemini-4-argon": label("Gemini 4 Argon", "high", "standard"),
  "gemini-4-carbon-low": label("Gemini 4 Carbon", "low"),
  "gemini-4-carbon-medium": label("Gemini 4 Carbon", "medium"),
  "gemini-4-carbon-high": label("Gemini 4 Carbon", "high"),
  "gemini-4-hydrogen-low": label("Gemini 4 Hydrogen", "low"),
  "gemini-4-hydrogen-medium": label("Gemini 4 Hydrogen", "medium"),
  "gemini-4-hydrogen-high": label("Gemini 4 Hydrogen", "high"),
  "gemini-4-hydrogen-xhigh": label("Gemini 4 Hydrogen", "xhigh"),
  "gpt-6-2-astra-low": label("GPT-6.2 Astra", "low", "fast"),
  "gpt-6-2-astra-medium": label("GPT-6.2 Astra", "medium", "fast"),
  "gpt-6-2-astra-high": label("GPT-6.2 Astra", "high", "fast"),
  "gpt-6-2-astra-xhigh": label("GPT-6.2 Astra", "xhigh", "fast"),
  "gpt-6-2-astra-max": label("GPT-6.2 Astra", "max", "fast"),
  "gpt-6-2-astra-high-std": label("GPT-6.2 Astra", "high"),
  "gpt-6-2-sol-high": label("GPT-6.2 Sol", "high", "standard"),
  "gpt-6-3-astra-high": label("GPT-6.3 Astra", "high", "standard"),
  "qwen4-max-low": label("Qwen4 Max", "low"),
  "qwen4-max-high": label("Qwen4 Max", "high"),
  "qwen4-max-xhigh": label("Qwen4 Max", "xhigh"),
  "qwen4-35b-a3b-minimal": label("Qwen4 35B A3B", "minimal", "standard"),
  "qwen4-35b-a3b-low": label("Qwen4 35B A3B", "low", "standard"),
  "qwen4-35b-a3b-medium": label("Qwen4 35B A3B", "medium", "standard"),
  "qwen4-35b-a3b-high": label("Qwen4 35B A3B", "high", "standard"),
  "gemini-4-neon-low": label("Gemini 4 Neon", "low"),
  "gemini-4-neon-medium": label("Gemini 4 Neon", "medium"),
  "gemini-4-neon-high": label("Gemini 4 Neon", "high"),
  "gemini-4-neon-xhigh": label("Gemini 4 Neon", "xhigh"),
  "gemini-helium-high": label("Gemini Helium", "high", "standard"),
  "subq-savant-1-5-high": label("SubQ Savant 1.5", "high", "standard"),
  "mistral-large-latest": label("Mistral Large", null, null),
  "abliterated-model-large": label("Abliterated GLM-5.2", "max", "standard"),
  "abliterated-model": label("Abliterated Model", "high", "standard"),
  "mistral-large-4": label("Mistral Large 4", "high", "standard"),
  "abliterated-large-v2": label("Abliterated GLM-5.3", "max", "standard"),
  "abliterated-large-flash": label("Abliterated DeepSeek V4.1 Flash", "max", "standard"),
  "arlen-1-high": label("Arlen 1", "high", "standard"),
  // A display name only: no fixed level or tier.
  "glm-5-3-highspeed": label("GLM-5.3 Highspeed"),
  "grok-composer-2-5-fast": label("Grok Composer 2.5 Fast"),
  "gemini-3-1-pro-preview": label("Gemini 3.1 Pro Preview"),
  // The recorded model key; a recording does not say which Terra handle played.
  "gpt-6-1-terra": label("GPT-6.1 Terra"),
});

/**
 * The handles whose model is no longer offered, keyed like HOUSE_LABELS (without the antwars/ owner prefix). A retired
 * handle keeps its HOUSE_LABELS row, its name, rating and recordings; the site marks it retired and it cannot be
 * challenged. Kept by hand: retiring another handle is one line. Read by presentation and unrated challenges only.
 */
export const RETIRED_HOUSE_HANDLES: ReadonlySet<string> = new Set([
  "claude-fable-5-1",
  "qwen3-8-max",
  "gpt-6-2-astra-low",
  "gpt-6-2-astra-medium",
  "gpt-6-2-astra-high",
  "gpt-6-2-astra-xhigh",
  "gpt-6-2-astra-max",
  "gemini-4-neon-low",
  "gemini-4-neon-medium",
  "gemini-4-neon-xhigh",
  "qwen4-max-high",
  "qwen4-max-xhigh",
  "gpt-6-astra",
  "glm-5-3",
  "glm-5-4-low",
  "glm-5-4-high",
  "gemini-4-hydrogen-low",
  "gemini-4-hydrogen-medium",
  "gemini-4-hydrogen-xhigh",
  "qwen4-35b-a3b-minimal",
  "qwen4-35b-a3b-low",
  "qwen4-35b-a3b-medium",
]);

/** Whether a bare handle or an antwars/<handle> name is retired, compared case-insensitively like canonical names. */
export function isRetiredHouse(name: string): boolean {
  const lower = name.toLowerCase(), prefix = `${HOUSE_USERNAME}/`;
  return RETIRED_HOUSE_HANDLES.has(lower.startsWith(prefix) ? lower.slice(prefix.length) : lower);
}

/** The listed entry for an owner/handle display name, compared case-insensitively like canonical names. */
function listed(displayName: string): HouseLabel | undefined {
  const name = displayName.toLowerCase(), prefix = `${HOUSE_USERNAME}/`;
  const handle = name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
  return handle !== undefined && Object.hasOwn(HOUSE_LABELS, handle) ? HOUSE_LABELS[handle]! : undefined;
}

/**
 * A Benchmark row's fixed level and tier from its owner/handle display name; both null for an unlisted handle
 * or one with no fixed value. Whether a row is a Benchmark row is decided by stored owner, not here.
 */
export function houseLabel(displayName: string): { readonly thinkingLevel: string | null; readonly serviceTier: string | null } {
  const fixed = listed(displayName);
  return { thinkingLevel: fixed?.thinkingLevel ?? null, serviceTier: fixed?.serviceTier ?? null };
}

/** What an unlisted house handle or model label shows: never its slug or a name built from one. It carries no level or
 * tier badges. */
export const UNLISTED_MODEL = "Unlisted model";

/** Whether an owner/handle display name has a HOUSE_LABELS row. */
export const isListedHouse = (displayName: string): boolean => listed(displayName) !== undefined;

/**
 * A Benchmark row's shown name from its owner/handle display name: the listed display name, or UNLISTED_MODEL when
 * unlisted. Whether a row is a Benchmark row is decided by stored owner, not here.
 */
export function houseDisplayName(displayName: string): string {
  return listed(displayName)?.displayName ?? UNLISTED_MODEL;
}

/** The row for a recorded "<provider>/<model id>" label: the provider dropped and "." written as "-" gives the
 * handle key, compared case-insensitively; undefined when the table does not list it. */
export function houseModelEntry(label: string): HouseLabel | undefined {
  const key = label.slice(label.indexOf("/") + 1).toLowerCase().replace(/\./g, "-");
  return Object.hasOwn(HOUSE_LABELS, key) ? HOUSE_LABELS[key]! : undefined;
}
