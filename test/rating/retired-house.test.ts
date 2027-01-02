import { describe, expect, it } from "vitest";
import { HOUSE_LABELS, RETIRED_HOUSE_HANDLES, isRetiredHouse } from "../../src/rating/houseLabels.ts";

describe("retired house handles", () => {
  it("lists exactly the retired handles and keeps every retired House table row", () => {
    expect([...RETIRED_HOUSE_HANDLES]).toEqual(["claude-fable-5-1", "qwen3-8-max", "gpt-6-2-astra-low", "gpt-6-2-astra-medium", "gpt-6-2-astra-high", "gpt-6-2-astra-xhigh", "gpt-6-2-astra-max",
      "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-xhigh", "qwen4-max-high", "qwen4-max-xhigh", "gpt-6-astra",
      "glm-5-3", "glm-5-4-low", "glm-5-4-high",
      "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-xhigh", "qwen4-35b-a3b-minimal", "qwen4-35b-a3b-low", "qwen4-35b-a3b-medium"]);
    for (const handle of RETIRED_HOUSE_HANDLES) expect(Object.hasOwn(HOUSE_LABELS, handle), handle).toBe(true);
  });

  it("reads a bare handle or an antwars/ name, case-insensitively, and nothing else", () => {
    for (const name of ["claude-fable-5-1", "antwars/claude-fable-5-1", "ANTWARS/Claude-Fable-5-1", "Claude-Fable-5-1", "antwars/qwen3-8-max", "ANTWARS/Qwen3-8-Max",
      "antwars/gpt-6-2-astra-high", "GPT-6-2-Astra-Max", "antwars/gemini-4-neon-low", "Gemini-4-Neon-XHigh",
      "antwars/qwen4-max-high", "Qwen4-Max-XHigh", "antwars/gpt-6-astra", "GPT-6-Astra"]) {
      expect(isRetiredHouse(name), name).toBe(true);
    }
    for (const name of ["claude-fable-5-2", "antwars/claude-fable-5-2", "kite/claude-fable-5-1", "antwars/claude-fable-5-1-max", "antwars/qwen4-max-low",
      "antwars/gpt-6-2-astra-high-std", "antwars/gpt-6-luna", "antwars/gemini-4-neon-high", "antwars", ""]) {
      expect(isRetiredHouse(name), name).toBe(false);
    }
  });

  it("marks no other House table handle retired", () => {
    const retired = Object.keys(HOUSE_LABELS).filter(handle => isRetiredHouse(`antwars/${handle}`));
    expect(retired).toEqual(["claude-fable-5-1", "glm-5-3", "glm-5-4-low", "glm-5-4-high", "gpt-6-astra", "qwen3-8-max",
      "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-xhigh",
      "gpt-6-2-astra-low", "gpt-6-2-astra-medium", "gpt-6-2-astra-high", "gpt-6-2-astra-xhigh", "gpt-6-2-astra-max",
      "qwen4-max-high", "qwen4-max-xhigh", "qwen4-35b-a3b-minimal", "qwen4-35b-a3b-low", "qwen4-35b-a3b-medium",
      "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-xhigh"]);
  });
});
