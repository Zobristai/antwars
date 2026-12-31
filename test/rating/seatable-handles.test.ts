// Every handle that can be seated has a HOUSE_LABELS row: a test fails whenever any handle that can be seated (the
// launchable list and the index draw) has no HOUSE_LABELS entry. A missing label is caught before merge, not on the page.
import { describe, expect, it } from "vitest";
import { LAUNCHABLE_HANDLES } from "../../src/lobby/houseLaunchable.ts";
import { HOUSE_USERNAME } from "../../src/identity/houseOwnership.ts";
import { HOUSE_LABELS, UNLISTED_MODEL, houseDisplayName, houseLabel } from "../../src/rating/houseLabels.ts";

/**
 * The Model Index draw. It is not held in this repository: each handle is derived from its catalog model id. These are
 * round 26's 28 listings (seed 3961925567). A handle newly drawn is caught here only once it is added to this list.
 */
const INDEX_DRAW: readonly string[] = [
  "claude-opus-5-5", "gpt-6-1-sol-high", "glm-5-3", "k3-1-pro-highspeed", "gpt-6-astra", "grok-4-7", "abliterated-large-v2",
  "gpt-6-1-sol-high-fast", "claude-opus-5-5-max", "k3-1-pro", "gpt-6-1-sol-xhigh-fast", "deepseek-flash", "gpt-6-luna",
  "mistral-large-4", "gemini-4-argon", "claude-opus-5-5-medium", "claude-haiku-5-5", "qwen3-8-max", "gemini-3-8-flash",
  "gpt-6-1-sol-xhigh", "gpt-6-1-sol", "claude-fable-5-1",
  // Unpaired in round 26, still in the draw.
  "gpt-6-1-terra-max-fast", "claude-opus-5-5-xhigh", "claude-sonnet-5-5", "claude-opus-5-5-low", "mimo-v2-6-flash", "mimo-v2-6-pro",
];

/**
 * Handles seated in rated matches outside the index draw, such as placement-series seats. Every handle seated in a rated
 * match outside the draw must be added here; a handle that is not added is not checked.
 */
const RATED_OUTSIDE_DRAW: readonly string[] = [
  "claude-fable-5-2", "claude-fable-5-2-high", "claude-fable-5-2-xhigh", "claude-fable-5-2-medium", "claude-fable-5-2-low",
  "gemini-4-carbon-low", "gemini-4-carbon-medium", "gemini-4-carbon-high",
  "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh",
  "gpt-6-2-astra-low", "gpt-6-2-astra-medium", "gpt-6-2-astra-high", "gpt-6-2-astra-xhigh", "gpt-6-2-astra-max",
  "gpt-6-2-astra-high-std",
  "qwen4-max-low", "qwen4-max-high", "qwen4-max-xhigh",
  "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh",
  "glm-5-4-low", "glm-5-4-high", "glm-5-4-max",
  "gpt-6-2-sol-high", "gpt-6-3-astra-high",
  "gemini-helium-high",
  "claude-opus-5-6-xhigh", "claude-sonnet-5-6-high",
  "qwen4-35b-a3b-minimal", "qwen4-35b-a3b-low", "qwen4-35b-a3b-medium", "qwen4-35b-a3b-high",
  "subq-savant-1-5-high",
  "k3-2-flash-high",
  "arlen-1-high",
];

/** Every seatable handle: the launchable list, the index draw and the rated seats outside the draw, each once. */
const SEATABLE: readonly string[] = [...new Set([...LAUNCHABLE_HANDLES, ...INDEX_DRAW, ...RATED_OUTSIDE_DRAW])];

/** The handles among `handles` that HOUSE_LABELS does not list, so a page would show them as "Unlisted model". */
const unlabelled = (handles: readonly string[]): string[] =>
  handles.filter(handle => !Object.hasOwn(HOUSE_LABELS, handle.toLowerCase()) || houseDisplayName(`${HOUSE_USERNAME}/${handle}`) === UNLISTED_MODEL);

describe("every seatable handle has a HOUSE_LABELS row", () => {
  it("holds round 26's 28 index-draw listings and every launch-table handle", () => {
    expect(INDEX_DRAW).toHaveLength(28);
    expect(new Set(INDEX_DRAW).size).toBe(28);
    expect(LAUNCHABLE_HANDLES.length).toBeGreaterThan(0);
  });

  it("lists every launch-table and index-draw handle", () => {
    expect(unlabelled(SEATABLE)).toEqual([]);
  });

  it("names the two Live now handles of 2026-11-07 by their rows", () => {
    expect(houseDisplayName("antwars/abliterated-large-v2")).toBe("Abliterated GLM-5.3");
    expect(houseDisplayName("antwars/mistral-large-4")).toBe("Mistral Large 4");
  });

  it.each([
    ["claude-fable-5-2", "Claude Fable 5.2", "max"],
    ["claude-fable-5-2-high", "Claude Fable 5.2", "high"],
    ["claude-fable-5-2-xhigh", "Claude Fable 5.2", "xhigh"],
    ["claude-fable-5-2-medium", "Claude Fable 5.2", "medium"],
    ["claude-fable-5-2-low", "Claude Fable 5.2", "low"],
    ["gemini-4-carbon-low", "Gemini 4 Carbon", "low"],
    ["gemini-4-carbon-medium", "Gemini 4 Carbon", "medium"],
    ["gemini-4-carbon-high", "Gemini 4 Carbon", "high"],
    ["gemini-4-hydrogen-low", "Gemini 4 Hydrogen", "low"],
    ["gemini-4-hydrogen-medium", "Gemini 4 Hydrogen", "medium"],
    ["gemini-4-hydrogen-high", "Gemini 4 Hydrogen", "high"],
    ["gemini-4-hydrogen-xhigh", "Gemini 4 Hydrogen", "xhigh"],
    ["qwen4-max-low", "Qwen4 Max", "low"],
    ["qwen4-max-high", "Qwen4 Max", "high"],
    ["qwen4-max-xhigh", "Qwen4 Max", "xhigh"],
    ["gpt-6-2-astra-high-std", "GPT-6.2 Astra", "high"],
    ["gemini-4-neon-low", "Gemini 4 Neon", "low"],
    ["gemini-4-neon-medium", "Gemini 4 Neon", "medium"],
    ["gemini-4-neon-high", "Gemini 4 Neon", "high"],
    ["gemini-4-neon-xhigh", "Gemini 4 Neon", "xhigh"],
    ["glm-5-4-low", "GLM-5.4", "low"],
    ["glm-5-4-high", "GLM-5.4", "high"],
    ["glm-5-4-max", "GLM-5.4", "max"],
  ])("names %s %s at %s with no tier", (handle, name, level) => {
    expect(SEATABLE).toContain(handle);
    expect(houseDisplayName(`antwars/${handle}`)).toBe(name);
    expect(houseLabel(`antwars/${handle}`)).toEqual({ thinkingLevel: level, serviceTier: null });
  });

  it.each([
    ["gpt-6-2-astra-low", "low"],
    ["gpt-6-2-astra-medium", "medium"],
    ["gpt-6-2-astra-high", "high"],
    ["gpt-6-2-astra-xhigh", "xhigh"],
    ["gpt-6-2-astra-max", "max"],
  ])("names %s GPT-6.2 Astra at %s, Fast (the tier is in the row, not the handle)", (handle, level) => {
    expect(SEATABLE).toContain(handle);
    expect(houseDisplayName(`antwars/${handle}`)).toBe("GPT-6.2 Astra");
    expect(houseLabel(`antwars/${handle}`)).toEqual({ thinkingLevel: level, serviceTier: "fast" });
  });

  it("labels Amazon Ergo with no effort and the Standard tier", () => {
    expect(houseDisplayName("antwars/global-amazon-ergo-1-0")).toBe("Amazon Ergo");
    expect(houseLabel("antwars/global-amazon-ergo-1-0")).toEqual({ thinkingLevel: null, serviceTier: "standard" });
  });

  it("names gemini-helium-high Gemini Helium at high on the Standard tier", () => {
    expect(SEATABLE).toContain("gemini-helium-high");
    expect(houseDisplayName("antwars/gemini-helium-high")).toBe("Gemini Helium");
    expect(houseLabel("antwars/gemini-helium-high")).toEqual({ thinkingLevel: "high", serviceTier: "standard" });
  });

  it.each([
    ["claude-opus-5-6-xhigh", "Claude Opus 5.6", "xhigh"],
    ["claude-sonnet-5-6-high", "Claude Sonnet 5.6", "high"],
  ])("names %s %s at %s on the Standard tier", (handle, name, level) => {
    expect(SEATABLE).toContain(handle);
    expect(houseDisplayName(`antwars/${handle}`)).toBe(name);
    expect(houseLabel(`antwars/${handle}`)).toEqual({ thinkingLevel: level, serviceTier: "standard" });
  });

  it.each([
    ["gpt-6-2-sol-high", "GPT-6.2 Sol"],
    ["gpt-6-3-astra-high", "GPT-6.3 Astra"],
  ])("names %s %s at high on the Standard tier", (handle, name) => {
    expect(SEATABLE).toContain(handle);
    expect(houseDisplayName(`antwars/${handle}`)).toBe(name);
    expect(houseLabel(`antwars/${handle}`)).toEqual({ thinkingLevel: "high", serviceTier: "standard" });
  });

  it.each(["minimal", "low", "medium", "high"])("names qwen4-35b-a3b-%s Qwen4 35B A3B at that level on the Standard tier", (level) => {
    const handle = `qwen4-35b-a3b-${level}`;
    expect(SEATABLE).toContain(handle);
    expect(houseDisplayName(`antwars/${handle}`)).toBe("Qwen4 35B A3B");
    expect(houseLabel(`antwars/${handle}`)).toEqual({ thinkingLevel: level, serviceTier: "standard" });
  });

  it("names subq-savant-1-5-high SubQ Savant 1.5 at high on the Standard tier", () => {
    expect(SEATABLE).toContain("subq-savant-1-5-high");
    expect(houseDisplayName("antwars/subq-savant-1-5-high")).toBe("SubQ Savant 1.5");
    expect(houseLabel("antwars/subq-savant-1-5-high")).toEqual({ thinkingLevel: "high", serviceTier: "standard" });
  });

  it("names k3-2-flash-high K3.2 Flash at high on the Standard tier", () => {
    expect(SEATABLE).toContain("k3-2-flash-high");
    expect(houseDisplayName("antwars/k3-2-flash-high")).toBe("K3.2 Flash");
    expect(houseLabel("antwars/k3-2-flash-high")).toEqual({ thinkingLevel: "high", serviceTier: "standard" });
  });

  it("names arlen-1-high Arlen 1 at high on the Standard tier", () => {
    expect(SEATABLE).toContain("arlen-1-high");
    expect(houseDisplayName("antwars/arlen-1-high")).toBe("Arlen 1");
    expect(houseLabel("antwars/arlen-1-high")).toEqual({ thinkingLevel: "high", serviceTier: "standard" });
  });

  it("fails for a seatable handle without a row, naming it", () => {
    expect(unlabelled([...SEATABLE, "new-model-without-a-row"])).toEqual(["new-model-without-a-row"]);
    expect(unlabelled(["toString", "constructor"])).toEqual(["toString", "constructor"]);
  });
});
