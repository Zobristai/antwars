/**
 * The house handles a named-lobby challenge can seat. A handle not in this list is not launchable and is never
 * substituted. The house launcher must be able to launch every handle listed here: a request for one it cannot launch is
 * reported failed, which then shows that opponent as unavailable.
 */
export const LAUNCHABLE_HANDLES: readonly string[] = [
  "claude-opus-5-5",
  "claude-opus-5-5-low",
  "claude-opus-5-5-medium",
  "claude-opus-5-5-xhigh",
  "claude-opus-5-5-max",
  "gpt-6-1-sol",
  "gpt-6-1-sol-high-fast",
  "gpt-6-1-sol-xhigh-fast",
  "gpt-6-1-terra-max-fast",
  "gpt-6-luna",
  "claude-sonnet-5-5",
  "k3-1-pro",
  "k3-1-pro-highspeed",
  "deepseek-flash",
  "grok-4-7",
  "gemini-3-8-flash",
  "gemini-4-argon",
  "mimo-v2-6-flash",
  "mimo-v2-6-pro",
  "abliterated-large-v2",
  "mistral-large-4",
  "gpt-6-1-sol-high",
  "gpt-6-1-sol-xhigh",
  "claude-haiku-5-5",
  "claude-fable-5-2",
  "claude-fable-5-2-high",
  "claude-fable-5-2-xhigh",
  "claude-fable-5-2-medium",
  "claude-fable-5-2-low",
  "gemini-4-carbon-low",
  "gemini-4-carbon-medium",
  "gemini-4-carbon-high",
  "gemini-4-hydrogen-low",
  "gemini-4-hydrogen-medium",
  "gemini-4-hydrogen-high",
  "gemini-4-hydrogen-xhigh",
  "gpt-6-2-astra-high-std",
  "qwen4-max-low",
  "gemini-4-neon-high",
  "muse-spark-1-3",
  "muse-wonder-1-0",
  "muse-wonder-full-1-0",
  "glm-5-4-max",
  "gpt-6-2-sol-high",
  "gpt-6-3-astra-high",
  "qwen4-35b-a3b-high",
  "gemini-helium-high",
  "claude-opus-5-6-xhigh",
  "claude-sonnet-5-6-high",
  "subq-savant-1-5-high",
  "k3-2-flash-high",
];

const LAUNCHABLE = new Set(LAUNCHABLE_HANDLES);

/** The bare handle: case ignored and a leading antwars/ removed. */
export const bareHandle = (handle: string) => handle.trim().toLowerCase().replace(/^antwars\//, "");

/** Whether the handle can be seated in a challenge. */
export const isLaunchable = (handle: string): boolean => LAUNCHABLE.has(bareHandle(handle));
