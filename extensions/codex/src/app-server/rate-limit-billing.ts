import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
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
  () => new WeakMap<CodexAppServerClient, Map<string, number>>(),
)();

export function isCodexCreditDepletion(
  code: unknown,
): code is "workspace_owner_credits_depleted" | "workspace_member_credits_depleted" {
  return (
    code === "workspace_owner_credits_depleted" || code === "workspace_member_credits_depleted"
  );
}

export function readCodexBillingRefusalScope(
  reply: JsonValue | undefined,
  code: string | undefined,
) {
  if (!isCodexCreditDepletion(code)) {
    return undefined;
  }
  const row = collectCodexRateLimitRows(reply).find((entry) => entry.rateLimitReachedType === code);
  return row ? resolveCodexRateLimitId(row) : undefined;
}

type BillingRefusal = { order: number; code: string; scope: string };
export type CodexNamedBillingRefusals = ReadonlyMap<string, BillingRefusal>;
const MAX_NAMED_BILLING_REFUSALS = 16;

function hasNamedBillingRecovery(row: JsonObject): boolean {
  // Stock Codex emits a null reason and null credits on additional meter rows.
  // Only an explicit credit decision on this bucket can retire its refusal.
  return (
    row.rateLimitReachedType === null &&
    isJsonObject(row.credits) &&
    row.credits.hasCredits === true
  );
}

/** Named notices carry credit refusal codes, never ordinary quota measurements. */
export function updateCodexNamedBillingRefusals(
  current: CodexNamedBillingRefusals | undefined,
  limitId: string,
  row: JsonObject,
  order: number,
): CodexNamedBillingRefusals | undefined {
  if (limitId === "codex") {
    return current;
  }
  const code = row.rateLimitReachedType;
  const depleted = isCodexCreditDepletion(code);
  if (!depleted && (!current?.has(limitId) || !hasNamedBillingRecovery(row))) {
    return current;
  }
  const next = new Map(current);
  next.delete(limitId);
  if (depleted) {
    next.set(limitId, { order, code, scope: limitId });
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
):
  | { billing?: CodexAccountBillingObservation; supersededBillingScopes?: readonly string[] }
  | undefined {
  const cleared = new Set<string>();
  const depleted = new Set<string>();
  if (readOrdinaryUsageAllowed(reply) === true) {
    cleared.add("codex");
  }
  for (const row of collectCodexRateLimitRows(reply)) {
    const id = resolveCodexRateLimitId(row);
    if (id !== "codex" && hasNamedBillingRecovery(row)) {
      cleared.add(id);
    } else if (
      isCodexCreditDepletion(row.rateLimitReachedType) &&
      (id !== "codex" || !cleared.has(id))
    ) {
      depleted.add(id);
    }
  }
  const prior = latestBilling.get(client) ?? new Map<string, number>();
  for (const scope of depleted) {
    cleared.delete(scope);
  }
  const superseded: string[] = [];
  for (const scopes of [cleared, depleted]) {
    for (const scope of scopes) {
      if (checkpoint.order <= (prior.get(scope) ?? 0)) {
        scopes.delete(scope);
        superseded.push(scope);
      } else {
        prior.delete(scope);
        prior.set(scope, checkpoint.order);
      }
    }
  }
  if (!cleared.size && !depleted.size) {
    return superseded.length ? { supersededBillingScopes: superseded } : undefined;
  }
  while (prior.size > MAX_NAMED_BILLING_REFUSALS + 1) {
    const oldest = prior.keys().next();
    if (oldest.done) {
      break;
    }
    prior.delete(oldest.value);
  }
  latestBilling.set(client, prior);
  return {
    billing: {
      state: depleted.size ? "depleted" : "allowed",
      depletedScopes: [...depleted],
      clearedScopes: [...cleared],
      observedAt: checkpoint.requestedAt,
      order: { epoch: performance.timeOrigin, sequence: checkpoint.order },
    },
    supersededBillingScopes: superseded.length ? superseded : undefined,
  };
}
