import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import type { JsonValue } from "./protocol.js";
import type { CodexTurnRateLimitCheckpoint } from "./rate-limit-checkpoint.js";
import {
  collectCodexRateLimitRows,
  readOrdinaryUsageAllowed,
  resolveCodexRateLimitId,
} from "./rate-limits.js";

export type CodexAccountBillingObservation = {
  state: "allowed" | "depleted";
  depletedScopes: readonly string[];
  clearedScopes: readonly string[];
  observedAt: number;
  order: { epoch: number; sequence: number };
};

const latestBilling = defineCodexBuildState(
  "openclaw.codexAppServerBillingObservation",
  () => new WeakMap<CodexAppServerClient, number>(),
)();

function isCodexCreditDepletion(
  code: unknown,
): code is "workspace_owner_credits_depleted" | "workspace_member_credits_depleted" {
  return (
    code === "workspace_owner_credits_depleted" || code === "workspace_member_credits_depleted"
  );
}

type BillingRefusal = { order: number; code: string };
export type CodexNamedBillingRefusals = ReadonlyMap<string, BillingRefusal>;
const MAX_NAMED_BILLING_REFUSALS = 16;

/** Named notices carry credit refusal codes, never ordinary quota measurements. */
export function updateCodexNamedBillingRefusals(
  current: CodexNamedBillingRefusals | undefined,
  limitId: string,
  code: JsonValue | undefined,
  order: number,
): CodexNamedBillingRefusals | undefined {
  if (limitId === "codex") {
    return current;
  }
  const depleted = isCodexCreditDepletion(code);
  if (!depleted && (!current?.has(limitId) || (code !== null && typeof code !== "string"))) {
    return current;
  }
  const next = new Map(current);
  next.delete(limitId);
  if (depleted) {
    next.set(limitId, { order, code });
    if (next.size > MAX_NAMED_BILLING_REFUSALS) {
      const oldest = next.keys().next();
      if (!oldest.done) {
        next.delete(oldest.value);
      }
    }
  }
  return next.size > 0 ? next : undefined;
}

export function readLatestCodexNamedBillingRefusal(current: CodexNamedBillingRefusals | undefined) {
  // Notices are appended in order, with refreshed buckets moved to the end.
  let latest: BillingRefusal | undefined;
  for (const refusal of current?.values() ?? []) {
    latest = refusal;
  }
  return latest;
}

/** Direct credit evidence is independent of the window selected for quota settlement. */
export function acceptCodexBillingEvidence(
  client: CodexAppServerClient,
  reply: JsonValue | undefined,
  checkpoint: CodexTurnRateLimitCheckpoint,
): CodexAccountBillingObservation | undefined {
  const cleared = new Set<string>();
  const depleted = new Set<string>();
  if (readOrdinaryUsageAllowed(reply) === true) {
    cleared.add("codex");
  }
  for (const row of collectCodexRateLimitRows(reply)) {
    const id = resolveCodexRateLimitId(row);
    if (id !== "codex" && row.rateLimitReachedType === null) {
      cleared.add(id);
    } else if (
      isCodexCreditDepletion(row.rateLimitReachedType) &&
      (id !== "codex" || !cleared.has(id))
    ) {
      depleted.add(id);
    }
  }
  const prior = latestBilling.get(client);
  if ((!cleared.size && !depleted.size) || checkpoint.order <= (prior ?? 0)) {
    return undefined;
  }
  latestBilling.set(client, checkpoint.order);
  return {
    state: depleted.size ? "depleted" : "allowed",
    depletedScopes: [...depleted],
    clearedScopes: [...cleared],
    observedAt: checkpoint.requestedAt,
    order: { epoch: performance.timeOrigin, sequence: checkpoint.order },
  };
}
