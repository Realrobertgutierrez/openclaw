import { defineCodexBuildState } from "../build-state.js";

export type CodexTurnRateLimitCheckpoint = { order: number; requestedAt: number };

const observationOrder = defineCodexBuildState("openclaw.codexAppServerQuotaOrder", () => ({
  value: 0,
}))();

/** Order dispatch and receipt even when multiple frames arrive in the same millisecond. */
export function captureCodexRateLimitCheckpoint(): CodexTurnRateLimitCheckpoint {
  return { order: ++observationOrder.value, requestedAt: Date.now() };
}
