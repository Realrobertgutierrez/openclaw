import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import type { JsonValue } from "./protocol.js";
import type { CodexTurnRateLimitCheckpoint } from "./rate-limit-checkpoint.js";
import { readCodexAccountSnapshot, readOrdinaryUsageAllowed } from "./rate-limits.js";

export type CodexAccountBillingObservation = {
  state: "allowed" | "depleted";
  observedAt: number;
  order: { epoch: number; sequence: number };
};

const latestBilling = defineCodexBuildState(
  "openclaw.codexAppServerBillingObservation",
  () => new WeakMap<CodexAppServerClient, number>(),
)();

export function isCodexCreditDepletion(
  code: unknown,
): code is "workspace_owner_credits_depleted" | "workspace_member_credits_depleted" {
  return (
    code === "workspace_owner_credits_depleted" || code === "workspace_member_credits_depleted"
  );
}

/** Direct credit evidence is independent of the window selected for quota settlement. */
export function acceptCodexBillingEvidence(
  client: CodexAppServerClient,
  reply: JsonValue | undefined,
  checkpoint: CodexTurnRateLimitCheckpoint,
): CodexAccountBillingObservation | undefined {
  const allowed = readOrdinaryUsageAllowed(reply) === true;
  const code = readCodexAccountSnapshot(reply)?.rateLimitReachedType;
  const prior = latestBilling.get(client);
  if ((!allowed && !isCodexCreditDepletion(code)) || checkpoint.order <= (prior ?? 0)) {
    return undefined;
  }
  latestBilling.set(client, checkpoint.order);
  return {
    state: allowed ? "allowed" : "depleted",
    observedAt: checkpoint.requestedAt,
    order: { epoch: performance.timeOrigin, sequence: checkpoint.order },
  };
}
