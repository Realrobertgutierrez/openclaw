import {
  asDateTimestampMs,
  asPositiveSafeInteger,
} from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AuthProfileBillingCondition, ProfileUsageStats } from "./types.js";
import { AUTH_PROFILE_BILLING_BACKOFF_MS, resolveUsageWindowUntil } from "./usage-failure-state.js";

const ORDINARY = "codex";
const MAX_CONDITIONS = 16;

export type NativeAccountBillingEvidence = {
  state: "depleted" | "allowed";
  order?: AuthProfileBillingCondition["order"];
  depletedScopes?: readonly string[];
  clearedScopes?: readonly string[];
};

function projectBilling(
  entries: Iterable<[string, AuthProfileBillingCondition]>,
): Pick<ProfileUsageStats, "accountBillingConditions" | "accountBillingUntil"> {
  // Prefer held conditions to watermarks when a provider reports too many IDs.
  const kept = [...entries]
    .toSorted(([, a], [, b]) => (b.until ?? 0) - (a.until ?? 0) || b.observedAt - a.observedAt)
    .slice(0, MAX_CONDITIONS);
  return {
    accountBillingConditions: kept.length ? Object.fromEntries(kept) : undefined,
    accountBillingUntil: kept[0]?.[1].until,
  };
}

function isBillingScope(scope: string): boolean {
  return scope.length > 0 && scope.length <= 128;
}

export function coerceAccountBilling(
  raw: Record<string, unknown>,
): Pick<ProfileUsageStats, "accountBillingConditions" | "accountBillingUntil"> {
  if (!isRecord(raw.accountBillingConditions)) {
    return { accountBillingUntil: asDateTimestampMs(raw.accountBillingUntil) };
  }
  const entries: [string, AuthProfileBillingCondition][] = [];
  for (const [scope, value] of Object.entries(raw.accountBillingConditions)) {
    if (!isBillingScope(scope) || !isRecord(value)) {
      continue;
    }
    const observedAt = asDateTimestampMs(value.observedAt);
    if (observedAt === undefined) {
      continue;
    }
    const order = isRecord(value.order) ? value.order : undefined;
    const epoch = asDateTimestampMs(order?.epoch);
    const sequence = asPositiveSafeInteger(order?.sequence);
    entries.push([
      scope,
      {
        observedAt,
        order: epoch !== undefined && sequence !== undefined ? { epoch, sequence } : undefined,
        until: asDateTimestampMs(value.until),
      },
    ]);
  }
  return projectBilling(entries);
}

export function reduceNativeAccountBilling(
  existing: ProfileUsageStats,
  evidence: NativeAccountBillingEvidence,
  observedAt: number,
  now: number,
): ProfileUsageStats | undefined {
  const { state, order } = evidence;
  const cleared = evidence.clearedScopes ?? (state === "allowed" ? [ORDINARY] : []);
  const depleted = evidence.depletedScopes ?? (state === "depleted" ? [ORDINARY] : []);
  const changes = new Map([
    ...cleared.map((scope) => [scope, false] as const),
    ...depleted.map((scope) => [scope, true] as const),
  ]);
  const current = new Map(Object.entries(existing.accountBillingConditions ?? {}));
  if (!current.size && existing.accountBillingUntil !== undefined) {
    current.set(ORDINARY, { observedAt: 0, until: existing.accountBillingUntil });
  }
  let changed = false;
  for (const [scope, denied] of changes) {
    if (!isBillingScope(scope)) {
      continue;
    }
    const prior = current.get(scope);
    if (
      prior &&
      (prior.observedAt > observedAt ||
        (prior.observedAt === observedAt &&
          (order && prior.order?.epoch === order.epoch
            ? order.sequence <= prior.order.sequence
            : !denied || prior.until !== undefined)))
    ) {
      continue;
    }
    const until = denied
      ? (prior?.until ?? 0) > now
        ? prior?.until
        : resolveUsageWindowUntil(now, AUTH_PROFILE_BILLING_BACKOFF_MS)
      : undefined;
    current.set(scope, { observedAt, order, until });
    changed = true;
  }
  return changed ? { ...existing, ...projectBilling(current) } : undefined;
}
