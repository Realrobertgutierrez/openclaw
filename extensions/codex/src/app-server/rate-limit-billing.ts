import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import type { JsonValue } from "./protocol.js";
import type { CodexTurnRateLimitCheckpoint } from "./rate-limit-checkpoint.js";
import {
  collectCodexRateLimitSnapshots,
  readCodexAccountSnapshot,
  readOrdinaryUsageAllowed,
  snapshotHasDisplayableData,
} from "./rate-limits.js";

export function isCodexBillingOnlyAllowance(value: JsonValue | undefined): boolean {
  return (
    readOrdinaryUsageAllowed(value) === true &&
    collectCodexRateLimitSnapshots(value).every(
      (snapshot) =>
        !snapshotHasDisplayableData(snapshot) &&
        snapshot.spendControlReached === undefined &&
        !snapshot.planType &&
        !snapshot.credits,
    )
  );
}

export type CodexAccountBillingObservation = {
  state: "allowed" | "depleted";
  observedAt: number;
};

const latestBillingOrder = defineCodexBuildState(
  "openclaw.codexAppServerBillingOrder",
  () => new WeakMap<CodexAppServerClient, number>(),
)();

/** Direct credit evidence is independent of the window selected for quota settlement. */
export function acceptCodexBillingEvidence(
  client: CodexAppServerClient,
  reply: JsonValue | undefined,
  checkpoint: CodexTurnRateLimitCheckpoint,
): CodexAccountBillingObservation | undefined {
  const allowed = readOrdinaryUsageAllowed(reply) === true;
  const code = readCodexAccountSnapshot(reply)?.rateLimitReachedType;
  if (
    (!allowed &&
      code !== "workspace_owner_credits_depleted" &&
      code !== "workspace_member_credits_depleted") ||
    checkpoint.order <= (latestBillingOrder.get(client) ?? 0)
  ) {
    return undefined;
  }
  latestBillingOrder.set(client, checkpoint.order);
  return { state: allowed ? "allowed" : "depleted", observedAt: checkpoint.requestedAt };
}
