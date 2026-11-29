import type { JsonValue } from "./protocol.js";
import type { CodexRateLimitObservation } from "./rate-limit-cache.js";
import type { CodexTurnRateLimitCheckpoint } from "./rate-limit-checkpoint.js";
import { readCodexAccountSnapshot, readOrdinaryUsageAllowed } from "./rate-limits.js";

export type CodexAccountBillingObservation = {
  state: "allowed" | "depleted";
  observedAt: number;
};

/** Direct credit evidence is independent of the window selected for quota settlement. */
export function readCodexBillingEvidence(
  reply: JsonValue | undefined,
  checkpoint: CodexTurnRateLimitCheckpoint,
  selected: CodexRateLimitObservation | undefined,
): CodexAccountBillingObservation | undefined {
  const observedAt = checkpoint.requestedAt;
  if (readOrdinaryUsageAllowed(reply) === true) {
    return { state: "allowed", observedAt };
  }
  const code = readCodexAccountSnapshot(reply)?.rateLimitReachedType;
  if (code !== "workspace_owner_credits_depleted" && code !== "workspace_member_credits_depleted") {
    return undefined;
  }
  // Newer meter timing alone does not attest to credit availability.
  return selected &&
    selected.order > checkpoint.order &&
    readOrdinaryUsageAllowed(selected.value) === true
    ? undefined
    : { state: "depleted", observedAt };
}
