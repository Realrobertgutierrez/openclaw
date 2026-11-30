import { asDateTimestampMs, asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isStringOption } from "../../utils/string-readers.js";
import { coerceAccountBilling } from "./account-billing.js";
import { boundedModelCooldowns, boundedModelEntries, modelCooldownKey } from "./model-cooldowns.js";
import type {
  AuthProfileBlockedReason,
  AuthProfileBlockedSource,
  AuthProfileCooldownClassification,
  ModelCooldown,
  ProfileUsageStats,
} from "./types.js";
import { AUTH_PROFILE_FAILURE_REASONS, isRetiredLocalCooldownReason } from "./usage-state.js";

const AUTH_COOLDOWN_CLASSIFICATIONS = new Set<AuthProfileCooldownClassification>([
  "wham_token_expired",
  "wham_account_dead",
]);
const AUTH_BLOCKED_REASONS = new Set<AuthProfileBlockedReason>(["subscription_limit"]);
const AUTH_BLOCKED_SOURCES = new Set<AuthProfileBlockedSource>(["codex_rate_limits", "wham"]);

function normalizeEnumValue<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
): T | undefined {
  return isStringOption(value, allowed) ? value : undefined;
}

function normalizeFailureCounts(raw: unknown): ProfileUsageStats["failureCounts"] {
  if (!isRecord(raw)) {
    return undefined;
  }
  const normalized: NonNullable<ProfileUsageStats["failureCounts"]> = {};
  for (const [rawReason, count] of Object.entries(raw)) {
    const reason = normalizeEnumValue(rawReason, AUTH_PROFILE_FAILURE_REASONS);
    if (reason === undefined || reason === "rate_limit" || isRetiredLocalCooldownReason(reason)) {
      continue;
    }
    if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) {
      continue;
    }
    normalized[reason] = Math.trunc(count);
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** Normalizes one credential owner's persisted cooldown and usage record. */
export function coerceProfileUsageStats(raw: unknown): ProfileUsageStats | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const cooldownReason = normalizeEnumValue(raw.cooldownReason, AUTH_PROFILE_FAILURE_REASONS);
  const cooldownClassification = normalizeEnumValue(
    raw.cooldownClassification,
    AUTH_COOLDOWN_CLASSIFICATIONS,
  );
  const stats: ProfileUsageStats = {};
  function setStat<K extends keyof ProfileUsageStats>(key: K, value: ProfileUsageStats[K]): void {
    if (value !== undefined) {
      stats[key] = value;
    }
  }
  setStat("lastUsed", asFiniteNumber(raw.lastUsed));
  setStat("blockedUntil", asFiniteNumber(raw.blockedUntil));
  setStat("lastAccountQuotaAt", asDateTimestampMs(raw.lastAccountQuotaAt));
  if (isRecord(raw.partialAccountQuota)) {
    const completeAt = asDateTimestampMs(raw.partialAccountQuota.completeAt);
    if (completeAt !== undefined && Array.isArray(raw.partialAccountQuota.floors)) {
      const floors = raw.partialAccountQuota.floors.flatMap((entry: unknown) => {
        if (!isRecord(entry)) {
          return [];
        }
        const observedAt = asDateTimestampMs(entry.observedAt);
        const until = asDateTimestampMs(entry.until);
        return observedAt !== undefined && until !== undefined ? [{ observedAt, until }] : [];
      });
      setStat("partialAccountQuota", {
        floors,
        completeAt,
        ...(raw.partialAccountQuota.supplementalOnly === true ? { supplementalOnly: true } : {}),
      });
    }
  }
  const billing = coerceAccountBilling(raw);
  setStat("accountBillingUntil", billing.accountBillingUntil);
  setStat("accountBillingConditions", billing.accountBillingConditions);
  setStat("blockedReason", normalizeEnumValue(raw.blockedReason, AUTH_BLOCKED_REASONS));
  setStat("blockedSource", normalizeEnumValue(raw.blockedSource, AUTH_BLOCKED_SOURCES));
  setStat("blockedModel", normalizeOptionalString(raw.blockedModel));
  setStat("blockedScope", raw.blockedScope === "model" ? "model" : undefined);
  setStat("cooldownUntil", asFiniteNumber(raw.cooldownUntil));
  setStat("cooldownReason", cooldownReason);
  setStat(
    "cooldownClassification",
    (cooldownClassification === "wham_token_expired" && cooldownReason === "auth") ||
      (cooldownClassification === "wham_account_dead" && cooldownReason === "auth_permanent")
      ? cooldownClassification
      : undefined,
  );
  if (cooldownReason === "rate_limit" && isRecord(raw.rateLimitReset)) {
    const at = asDateTimestampMs(raw.rateLimitReset.at);
    const model = normalizeOptionalString(raw.rateLimitReset.model);
    if (
      at !== undefined &&
      at > 0 &&
      at === stats.cooldownUntil &&
      (raw.rateLimitReset.model === undefined || model)
    ) {
      setStat("rateLimitReset", { at, model });
    }
  }
  setStat("disabledUntil", asFiniteNumber(raw.disabledUntil));
  setStat("disabledReason", normalizeEnumValue(raw.disabledReason, AUTH_PROFILE_FAILURE_REASONS));
  setStat("errorCount", asFiniteNumber(raw.errorCount));
  setStat("failureCounts", normalizeFailureCounts(raw.failureCounts));
  setStat("lastFailureAt", asFiniteNumber(raw.lastFailureAt));
  setStat("lastRateLimitAt", asFiniteNumber(raw.lastRateLimitAt));
  setStat("lastSuccessAt", asFiniteNumber(raw.lastSuccessAt));
  if (isRecord(raw.lastSuccessByModel)) {
    setStat(
      "lastSuccessByModel",
      boundedModelEntries(
        Object.entries(raw.lastSuccessByModel).flatMap(([model, value]) => {
          const at = asDateTimestampMs(value);
          return at !== undefined && model ? [[model, at] satisfies [string, number]] : [];
        }),
        (at) => at,
      ),
    );
  }
  setStat("lastProbeAt", asFiniteNumber(raw.lastProbeAt));
  releaseRetiredRateLimitBackoff(stats, raw.failureCounts);
  if (isRetiredLocalCooldownReason(cooldownReason)) {
    delete stats.cooldownUntil;
    delete stats.cooldownReason;
  }
  if (stats.errorCount !== undefined && isRecord(raw.failureCounts)) {
    const retiredCount = Object.entries(raw.failureCounts).reduce(
      (sum, [reason, count]) =>
        sum + (isRetiredLocalCooldownReason(reason) ? Math.max(0, asFiniteNumber(count) ?? 0) : 0),
      0,
    );
    stats.errorCount = Math.max(0, stats.errorCount - retiredCount);
  } else if (isRetiredLocalCooldownReason(cooldownReason) && !stats.failureCounts) {
    delete stats.errorCount;
  }
  setStat("modelCooldowns", coerceModelCooldowns(raw, stats));
  return Object.keys(stats).length > 0 ? stats : undefined;
}

function coerceModelCooldowns(raw: Record<string, unknown>, stats: ProfileUsageStats) {
  const entries = new Map<string, ModelCooldown>();
  for (const [rawId, value] of Object.entries(
    isRecord(raw.modelCooldowns) ? raw.modelCooldowns : {},
  )) {
    const id = modelCooldownKey(rawId);
    if (!id || !isRecord(value)) {
      continue;
    }
    const until = asDateTimestampMs(value.until);
    if (until === undefined || until <= (entries.get(id)?.until ?? 0)) {
      continue;
    }
    const observedAt = asDateTimestampMs(value.observedAt);
    const window = { until, ...(observedAt === undefined ? {} : { observedAt }) };
    if (value.reason === "rate_limit") {
      entries.set(id, {
        ...window,
        reason: value.reason,
        ...(value.providerReported === true ? { providerReported: true } : {}),
      });
    } else if (value.reason === "subscription_limit") {
      const source = normalizeEnumValue(value.source, AUTH_BLOCKED_SOURCES);
      const lastProbeAt = asDateTimestampMs(value.lastProbeAt);
      const throttle = isRecord(value.throttle) ? value.throttle : undefined;
      const throttleUntil = asDateTimestampMs(throttle?.until);
      const throttleObservedAt = asDateTimestampMs(throttle?.observedAt);
      entries.set(id, {
        ...window,
        reason: value.reason,
        ...(source ? { source } : {}),
        ...(lastProbeAt === undefined ? {} : { lastProbeAt }),
        ...(throttle?.reason === "rate_limit" && throttleUntil !== undefined
          ? {
              throttle: {
                reason: "rate_limit",
                until: throttleUntil,
                observedAt: throttleObservedAt,
                ...(throttle.providerReported === true ? { providerReported: true } : {}),
              },
            }
          : {}),
      });
    }
  }
  const cooldownModel =
    typeof raw.cooldownModel === "string" ? modelCooldownKey(raw.cooldownModel) : "";
  if (stats.cooldownReason === "rate_limit" && cooldownModel) {
    const until = asDateTimestampMs(stats.cooldownUntil);
    if (until !== undefined && until > 0 && !entries.has(cooldownModel)) {
      const providerReported =
        stats.rateLimitReset?.at === until &&
        (!stats.rateLimitReset.model ||
          modelCooldownKey(stats.rateLimitReset.model) === cooldownModel);
      entries.set(cooldownModel, {
        until,
        reason: "rate_limit",
        ...(providerReported ? { providerReported: true } : {}),
      });
    }
    delete stats.cooldownUntil;
    delete stats.cooldownReason;
    delete stats.rateLimitReset;
  }
  const blockedModel =
    stats.blockedScope === "model" && stats.blockedModel && modelCooldownKey(stats.blockedModel);
  if (stats.blockedReason === "subscription_limit" && blockedModel) {
    const until = asDateTimestampMs(stats.blockedUntil);
    const current = entries.get(blockedModel);
    // The stable writer could retain an expired quota next to a newly timed 429.
    const quotaExpiredBeforeThrottle = until !== undefined && until <= (stats.lastRateLimitAt ?? 0);
    if (
      until !== undefined &&
      until > 0 &&
      (!current || (current.reason === "rate_limit" && !quotaExpiredBeforeThrottle))
    ) {
      entries.set(blockedModel, {
        until,
        reason: "subscription_limit",
        ...(stats.blockedSource ? { source: stats.blockedSource } : {}),
        ...(stats.lastProbeAt === undefined ? {} : { lastProbeAt: stats.lastProbeAt }),
        ...(current?.reason === "rate_limit" ? { throttle: current } : {}),
      });
    }
    delete stats.blockedUntil;
    delete stats.lastAccountQuotaAt;
    delete stats.partialAccountQuota;
    delete stats.blockedReason;
    delete stats.blockedSource;
    delete stats.blockedModel;
    delete stats.blockedScope;
  }
  return boundedModelCooldowns([...entries]);
}

/**
 * Releases unproven windows written by the retired local rate-limit backoff.
 * A later provider response may have superseded that backoff without removing
 * its old counter. Otherwise only the session-recovery timestamp survives.
 */
function releaseRetiredRateLimitBackoff(stats: ProfileUsageStats, rawCounts: unknown): void {
  const legacyCount = isRecord(rawCounts) ? asFiniteNumber(rawCounts.rate_limit) : undefined;
  if (legacyCount === undefined || legacyCount <= 0) {
    return;
  }
  stats.lastRateLimitAt ??= stats.lastFailureAt ?? 0;
  if (stats.cooldownReason === "rate_limit" && !stats.rateLimitReset) {
    delete stats.cooldownUntil;
    delete stats.cooldownReason;
    delete stats.cooldownClassification;
    delete stats.cooldownModel;
    delete stats.errorCount;
  }
}
