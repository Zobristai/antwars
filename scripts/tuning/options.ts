// The harness command-line options, shared with the tests.
import type { ParseArgsOptionsConfig } from "node:util";

export const HARNESS_OPTIONS = {
  store: { type: "string" }, commit: { type: "string" }, patch: { type: "string" }, "patch-sha256": { type: "string" },
  reference: { type: "string" }, "reference-sha256": { type: "string" }, candidate: { type: "string" }, "candidate-dir": { type: "string" },
  "held-out": { type: "boolean" }, scenarios: { type: "string" }, paths: { type: "string" }, rounds: { type: "string" }, jobs: { type: "string" },
  matches: { type: "string" }, "held-out-matches": { type: "string" }, spec: { type: "string" }, "noise-bar": { type: "string" },
  base: { type: "string" }, session: { type: "string" }, participant: { type: "string" }, expect: { type: "string" }, wait: { type: "string" },
  "finish-wait": { type: "string" }, local: { type: "string" }, scenario: { type: "string" }, at: { type: "string" }, ticks: { type: "string" }, top: { type: "string" },
} as const satisfies ParseArgsOptionsConfig;
