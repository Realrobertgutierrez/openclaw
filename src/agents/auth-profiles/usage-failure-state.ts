import { resolveExpiresAtMsFromDurationMs } from "@openclaw/normalization-core/number-coercion";
import { writeModelCooldown } from "./model-cooldowns.js";
import type { AuthProfileFailureReason, ProfileUsageStats } from "./types.js";
import {
  isActiveUnusableWindow,
  isBlockedWindowActiveForModel,
  resolveProfileUnusableUntil,
} from "./usage-state.js";

export function resolveUsageWindowUntil(now: number, durationMs: number): number {
  if (durationMs <= 0) {
    return now;
  }
  return (
    resolveExpiresAtMsFromDurationMs(Math.max(1, Math.floor(durationMs)), { nowMs: now }) ?? now
  );
}
/** Returns the regular transient-failure cooldown duration for an error count. */
function calculateAuthProfileCooldownMs(errorCount: number): number {
  const normalized = Math.max(1, errorCount);
  if (normalized <= 1) {
    return 30_000; // 30 seconds
  }
  if (normalized <= 2) {
    return 60_000; // 1 minute
  }
  return 5 * 60_000; // 5 minutes max
}

type BackoffFailureReason = Extract<AuthProfileFailureReason, "billing" | "auth_permanent">;

const FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;
// Keep the initial billing disable short so inline API keys can retry soon
// after recharge, even though they cannot probe during an active window.
export const AUTH_PROFILE_BILLING_BACKOFF_MS = 10 * 60 * 1000;
const FAILURE_BACKOFF_POLICIES = {
  billing: {
    baseMs: AUTH_PROFILE_BILLING_BACKOFF_MS,
    maxMs: 24 * 60 * 60 * 1000,
  },
  auth_permanent: {
    // Recover quickly because some providers surface auth-looking payloads
    // transiently during incidents.
    baseMs: 10 * 60 * 1000,
    maxMs: 60 * 60 * 1000,
  },
} satisfies Record<BackoffFailureReason, { baseMs: number; maxMs: number }>;

function calculateCappedExponentialBackoffMs(params: {
  errorCount: number;
  baseMs: number;
  maxMs: number;
}): number {
  const normalized = Math.max(1, params.errorCount);
  const baseMs = Math.max(1, params.baseMs);
  const maxMs = Math.max(baseMs, params.maxMs);
  const maxExponent = Math.max(0, Math.ceil(Math.log2(maxMs / baseMs)));
  const exponent = Math.min(normalized - 1, maxExponent);
  const raw = baseMs * 2 ** exponent;
  return Math.min(maxMs, raw);
}

/** A rate limit records the provider's deadline, not a local backoff. */
function computeRateLimitUsageStats(params: {
  existing: ProfileUsageStats;
  now: number;
  observedAt?: number;
  modelId?: string;
  retryAfterMs?: number;
}): ProfileUsageStats {
  const { existing, now, modelId } = params;
  const observedAt = params.observedAt ?? now;
  const providerUntil = resolveUsageWindowUntil(observedAt, params.retryAfterMs ?? 0);
  if (modelId && providerUntil > now) {
    return {
      ...existing,
      modelCooldowns: writeModelCooldown(
        existing,
        modelId,
        { until: providerUntil, reason: "rate_limit", observedAt, providerReported: true },
        now,
      ),
    };
  }
  const next = {
    ...existing,
    lastRateLimitAt: Math.max(existing.lastRateLimitAt ?? 0, observedAt),
  };
  if (providerUntil <= now) {
    return next;
  }
  // A signal without a model may be profile-wide, but cannot replace an active
  // auth failure or inherit timing from any model window.
  const active = isActiveUnusableWindow(existing.cooldownUntil, now);
  if (active && existing.cooldownReason !== "rate_limit") {
    return next;
  }
  const activeUntil = active ? (existing.cooldownUntil ?? 0) : 0;
  return {
    ...next,
    cooldownUntil: Math.max(activeUntil, providerUntil),
    cooldownReason: "rate_limit",
    // An existing backoff can outlast this response, and the enforced scope can span models.
    rateLimitReset: activeUntil > providerUntil ? existing.rateLimitReset : { at: providerUntil },
    cooldownClassification: undefined,
    cooldownModel: undefined,
  };
}

export function computeNextProfileUsageStats(params: {
  existing: ProfileUsageStats;
  now: number;
  reason: AuthProfileFailureReason;
  observedAt?: number;
  modelId?: string;
  retryAfterMs?: number;
}): ProfileUsageStats {
  if (params.reason === "rate_limit") {
    // An account hold cannot erase a separate Retry-After from an in-flight model.
    return !params.modelId && isBlockedWindowActiveForModel(params.existing, params.now, null)
      ? params.existing
      : computeRateLimitUsageStats(params);
  }
  const windowExpired =
    typeof params.existing.lastFailureAt === "number" &&
    params.existing.lastFailureAt > 0 &&
    params.now - params.existing.lastFailureAt > FAILURE_WINDOW_MS;

  // If the previous cooldown has already expired, reset error counters so the
  // profile gets a fresh backoff window. clearExpiredCooldowns() does this
  // in-memory during profile ordering, but the on-disk state may still carry
  // the old counters when the lock-based updater reads a fresh store. Without
  // this check, stale error counts from an expired cooldown cause the next
  // failure to escalate to a much longer cooldown (e.g. 1 min → 25 min).
  // A native billing window cannot defer recovery of the generic failure counters.
  const unusableUntil = resolveProfileUnusableUntil(
    params.existing.accountBillingUntil === undefined
      ? params.existing
      : { ...params.existing, accountBillingUntil: undefined },
    null,
  );
  const previousCooldownExpired = typeof unusableUntil === "number" && params.now >= unusableUntil;

  const shouldResetCounters = windowExpired || previousCooldownExpired;
  const baseErrorCount = shouldResetCounters ? 0 : (params.existing.errorCount ?? 0);
  const nextErrorCount = baseErrorCount + 1;
  const failureCounts = shouldResetCounters ? {} : { ...params.existing.failureCounts };
  failureCounts[params.reason] = (failureCounts[params.reason] ?? 0) + 1;

  const updatedStats: ProfileUsageStats = {
    ...params.existing,
    errorCount: nextErrorCount,
    failureCounts,
    lastFailureAt: params.now,
  };

  const disabledFailureReason =
    params.reason === "billing" || params.reason === "auth_permanent" ? params.reason : null;
  const backoffMs = disabledFailureReason
    ? calculateCappedExponentialBackoffMs({
        errorCount: failureCounts[disabledFailureReason] ?? 1,
        ...FAILURE_BACKOFF_POLICIES[disabledFailureReason],
      })
    : calculateAuthProfileCooldownMs(nextErrorCount);
  const window = disabledFailureReason ? "disabledUntil" : "cooldownUntil";
  // Retries within either active window cannot push recovery further out.
  const existingUntil = params.existing[window];
  const recomputedUntil = resolveUsageWindowUntil(params.now, backoffMs);
  updatedStats[window] =
    typeof existingUntil === "number" && existingUntil > params.now
      ? existingUntil
      : recomputedUntil;
  if (disabledFailureReason) {
    updatedStats.disabledReason = disabledFailureReason;
  } else {
    if (updatedStats.cooldownUntil !== existingUntil) {
      updatedStats.rateLimitReset = undefined;
    }
    updatedStats.cooldownReason = params.reason;
    updatedStats.cooldownClassification = undefined;
    updatedStats.cooldownModel = undefined;
  }

  return updatedStats;
}
