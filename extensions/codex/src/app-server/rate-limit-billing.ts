import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import type { JsonValue } from "./protocol.js";
import { mergeCodexAccountDisplayMetadata } from "./rate-limit-cache-display.js";
import type { CodexTurnRateLimitCheckpoint } from "./rate-limit-checkpoint.js";
import {
  collectCodexRateLimitSnapshots,
  readCodexAccountSnapshot,
  readOrdinaryUsageAllowed,
  snapshotHasDisplayableData,
} from "./rate-limits.js";

export function retainDisplayOnMeterlessCodexAllowance(
  current: JsonValue | undefined,
  value: JsonValue | undefined,
): JsonValue | undefined {
  return current !== undefined &&
    value !== undefined &&
    readOrdinaryUsageAllowed(value) === true &&
    collectCodexRateLimitSnapshots(value).every(
      (snapshot) =>
        !snapshotHasDisplayableData(snapshot) && snapshot.spendControlReached === undefined,
    )
    ? mergeCodexAccountDisplayMetadata(current, value)
    : undefined;
}

export type CodexAccountBillingObservation = {
  state: "allowed" | "depleted";
  observedAt: number;
  sameTickRecovery?: true;
};

const latestBilling = defineCodexBuildState(
  "openclaw.codexAppServerBillingObservation",
  () => new WeakMap<CodexAppServerClient, CodexAccountBillingObservation & { order: number }>(),
)();

/** Direct credit evidence is independent of the window selected for quota settlement. */
export function acceptCodexBillingEvidence(
  client: CodexAppServerClient,
  reply: JsonValue | undefined,
  checkpoint: CodexTurnRateLimitCheckpoint,
): CodexAccountBillingObservation | undefined {
  const allowed = readOrdinaryUsageAllowed(reply) === true;
  const code = readCodexAccountSnapshot(reply)?.rateLimitReachedType;
  const prior = latestBilling.get(client);
  if (
    (!allowed &&
      code !== "workspace_owner_credits_depleted" &&
      code !== "workspace_member_credits_depleted") ||
    checkpoint.order <= (prior?.order ?? 0)
  ) {
    return undefined;
  }
  const observedAt = checkpoint.requestedAt;
  const observation: CodexAccountBillingObservation = {
    state: allowed ? "allowed" : "depleted",
    observedAt,
    ...(allowed && prior?.state === "depleted" && prior.observedAt === observedAt
      ? { sameTickRecovery: true }
      : {}),
  };
  latestBilling.set(client, { ...observation, order: checkpoint.order });
  return observation;
}
