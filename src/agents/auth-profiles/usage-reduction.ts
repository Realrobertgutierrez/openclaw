import { isDeepStrictEqual } from "node:util";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  asDateTimestampMs,
  isFutureDateTimestampMs,
} from "@openclaw/normalization-core/number-coercion";
import { modelCooldownKey, readModelCooldown, writeModelCooldown } from "./model-cooldowns.js";
import type {
  AuthProfileBlockedSource,
  AuthProfileCooldownClassification,
  AuthProfileCredential,
  AuthProfileFailureReason,
  ProfileUsageStats,
} from "./types.js";
import { computeNextProfileUsageStats, resolveUsageWindowUntil } from "./usage-failure-state.js";
import {
  isActiveUnusableWindow,
  isBlockedWindowActiveForModel,
  isCooldownScopedToDifferentModel,
  isRetiredLocalCooldownReason,
  readModelSuccessAt,
  withoutProviderManagedCooldowns,
} from "./usage-state.js";

export type WhamCooldownProbeResult = {
  available?: true;
  cooldownMs: number;
  cooldownClassification?: AuthProfileCooldownClassification;
  blockedUntil?: number;
  additionalOnly?: true;
};

function hasWhamAccountBlock(stats: ProfileUsageStats, now: number) {
  return (
    stats.blockedReason === "subscription_limit" && isBlockedWindowActiveForModel(stats, now, null)
  );
}

function readWhamModelBlock(stats: ProfileUsageStats, model: string, now: number) {
  const window = readModelCooldown(stats, model);
  // Older scoped rows had no observation timestamp; keep their recheck without
  // applying an account probe to newly recorded, model-specific quota.
  return window?.reason === "subscription_limit" &&
    (window.source === "wham" || window.observedAt === undefined) &&
    window.until > now
    ? window
    : undefined;
}

// Recheck existing account evidence first; a model probe owns only the model
// requested and never changes account or other models' quota state.
export function resolveWhamReprobeTarget(stats: ProfileUsageStats, now: number, forModel?: string) {
  if (hasWhamAccountBlock(stats, now)) {
    return null;
  }
  return forModel && readWhamModelBlock(stats, forModel, now)
    ? modelCooldownKey(forModel)
    : undefined;
}

export function isWhamReprobeTargetDue(
  stats: ProfileUsageStats,
  now: number,
  target: string | null,
  forModel?: string,
): boolean {
  if (
    resolveWhamReprobeTarget(stats, now, forModel) !== target ||
    isActiveUnusableWindow(stats.disabledUntil, now) ||
    (isActiveUnusableWindow(stats.cooldownUntil, now) &&
      !isCooldownScopedToDifferentModel(stats, forModel) &&
      !(
        stats.cooldownReason === "rate_limit" &&
        isBlockedWindowActiveForModel(stats, now, stats.cooldownModel ?? null)
      ))
  ) {
    return false;
  }
  const window = target === null ? undefined : readWhamModelBlock(stats, target, now);
  const lastProbeAt = target === null ? stats.lastProbeAt : window?.lastProbeAt;
  return now - (lastProbeAt ?? 0) >= 5 * 60_000;
}

export function reduceWhamReprobe(
  stats: ProfileUsageStats,
  target: string | null,
  result: WhamCooldownProbeResult,
  startedAt: number,
  observedAt: number,
  now: number,
): ProfileUsageStats | undefined {
  if (target === null) {
    return !isWhamObservationSuperseded(stats, observedAt, result, now) &&
      isWhamAccountResultApplicable(result, stats, now) &&
      hasWhamAccountBlock(stats, startedAt)
      ? reconcileAccountQuota(stats, result, now, observedAt)
      : undefined;
  }
  // The supplemental meter does not identify the model whose hold we claimed.
  const window = readWhamModelBlock(stats, target, startedAt);
  if (
    result.additionalOnly ||
    !window ||
    Math.max(window.observedAt ?? 0, readModelSuccessAt(stats, target)) > observedAt
  ) {
    return undefined;
  }
  const modelCooldowns = { ...stats.modelCooldowns };
  if (result.blockedUntil) {
    modelCooldowns[target] = { ...window, until: result.blockedUntil, source: "wham", observedAt };
  } else if (window.throttle) {
    modelCooldowns[target] = window.throttle;
  } else {
    delete modelCooldowns[target];
  }
  return {
    ...stats,
    modelCooldowns: Object.keys(modelCooldowns).length ? modelCooldowns : undefined,
  };
}

function isWhamAccountResultApplicable(
  result: WhamCooldownProbeResult,
  stats: ProfileUsageStats | undefined,
  now: number,
): boolean {
  // Supplemental-only results can renew an existing account hold, not create one.
  return (
    !result.additionalOnly ||
    (stats !== undefined && isBlockedWindowActiveForModel(stats, now, null))
  );
}

function hasTiedAccountHold(
  stats: ProfileUsageStats | undefined,
  observedAt: number,
  now: number,
): boolean {
  // The durable time cannot order conflicting quota observations within one tick.
  return (
    stats?.lastAccountQuotaAt === observedAt && isBlockedWindowActiveForModel(stats, now, null)
  );
}

function isWhamObservationSuperseded(
  stats: ProfileUsageStats | undefined,
  observedAt: number,
  result: WhamCooldownProbeResult,
  now: number,
): boolean {
  // Ordinary observations outrank supplemental renewals and probe scheduling.
  const ordinary = result.available || (result.blockedUntil && !result.additionalOnly);
  return (
    Math.max(
      stats?.lastSuccessAt ?? 0,
      stats?.lastAccountQuotaAt ?? 0,
      ordinary ? 0 : (stats?.lastProbeAt ?? 0),
    ) > observedAt ||
    (result.available === true && hasTiedAccountHold(stats, observedAt, now))
  );
}

export function isSameWhamCredential(
  expected: AuthProfileCredential,
  current: AuthProfileCredential | undefined,
): boolean {
  return (
    expected.type === "oauth" &&
    current?.type === "oauth" &&
    normalizeProviderId(expected.provider) === normalizeProviderId(current.provider) &&
    expected.access === current.access &&
    expected.accountId === current.accountId
  );
}

export function isSameQuotaCredential(
  expected: AuthProfileCredential,
  current: AuthProfileCredential,
): boolean {
  if (expected.type === "oauth") {
    return isSameWhamCredential(expected, current);
  }
  if (normalizeProviderId(expected.provider) !== normalizeProviderId(current.provider)) {
    return false;
  }
  if (expected.type === "api_key" && current.type === "api_key") {
    return expected.key === current.key && isDeepStrictEqual(expected.keyRef, current.keyRef);
  }
  return (
    expected.type === "token" &&
    current.type === "token" &&
    expected.token === current.token &&
    isDeepStrictEqual(expected.tokenRef, current.tokenRef)
  );
}

export function resolveActiveWindowUntil(value: unknown, now: number): number {
  const timestampMs = asDateTimestampMs(value);
  return timestampMs !== undefined && timestampMs > now ? timestampMs : 0;
}

function applyWhamCooldownResult(params: {
  existing: ProfileUsageStats;
  computed: ProfileUsageStats;
  now: number;
  reason: AuthProfileFailureReason;
  modelId?: string;
  whamResult: WhamCooldownProbeResult;
  whamObservedAt: number;
}): ProfileUsageStats {
  const lastProbeAt = Math.max(params.computed.lastProbeAt ?? 0, params.whamObservedAt);
  const existingActiveCooldownUntil = resolveActiveWindowUntil(
    params.existing.cooldownUntil,
    params.now,
  );
  if (params.whamResult.blockedUntil) {
    // The confirmed reset owns the account's rate-limit clock, not its model windows.
    return {
      ...params.computed,
      lastProbeAt,
      ...(params.computed.cooldownReason === "rate_limit"
        ? { cooldownUntil: undefined, cooldownReason: undefined, cooldownModel: undefined }
        : {}),
    };
  }
  const { cooldownClassification } = params.whamResult;
  if (
    !cooldownClassification &&
    (params.reason === "rate_limit" ||
      (!params.whamResult.available &&
        params.computed.blockedReason === "subscription_limit" &&
        isBlockedWindowActiveForModel(params.computed, params.now, params.modelId ?? null)))
  ) {
    // A probe without an exhausted window or auth evidence adds no local delay:
    // a rate limit keeps only its provider deadline and a block keeps its reset.
    return {
      ...params.computed,
      lastProbeAt,
    };
  }
  return {
    ...params.computed,
    lastProbeAt,
    cooldownUntil: Math.max(
      existingActiveCooldownUntil,
      resolveUsageWindowUntil(params.now, params.whamResult.cooldownMs),
    ),
    cooldownReason: cooldownClassification
      ? cooldownClassification === "wham_token_expired"
        ? "auth"
        : "auth_permanent"
      : params.computed.cooldownReason,
    cooldownClassification,
    cooldownModel: cooldownClassification ? undefined : params.computed.cooldownModel,
  };
}

function reconcileAccountQuota(
  stats: ProfileUsageStats,
  result: Pick<WhamCooldownProbeResult, "available" | "blockedUntil" | "additionalOnly">,
  now: number,
  observedAt = now,
): ProfileUsageStats {
  // WHAM reports on the account. An explicitly scoped wait remains independent.
  return {
    ...stats,
    blockedUntil: result.blockedUntil,
    blockedReason: result.available ? undefined : "subscription_limit",
    blockedSource: result.available ? undefined : "wham",
    // A supplemental renewal is not an observation of ordinary account quota.
    lastAccountQuotaAt: result.additionalOnly ? stats.lastAccountQuotaAt : observedAt,
    ...(result.blockedUntil && !result.additionalOnly
      ? { lastRateLimitAt: Math.max(stats.lastRateLimitAt ?? 0, observedAt) }
      : {}),
    blockedModel: undefined,
    blockedScope: undefined,
    ...(stats.cooldownReason === "rate_limit" &&
    isBlockedWindowActiveForModel(stats, now, stats.cooldownModel ?? null)
      ? {
          cooldownUntil: undefined,
          cooldownReason: undefined,
          cooldownClassification: undefined,
          cooldownModel: undefined,
        }
      : {}),
  };
}

/** Apply native account or timed model quota evidence to the current usage row. */
export function reduceAuthProfileQuota(params: {
  existing: ProfileUsageStats;
  blockedUntil: number | null | undefined;
  accountBilling?: "depleted" | "allowed";
  source: AuthProfileBlockedSource;
  modelId?: string;
  observedAt: number;
  reportedAt?: number;
  partialAccountQuota?: boolean;
  now: number;
}): ProfileUsageStats | undefined {
  const { existing, blockedUntil, source, modelId, observedAt, reportedAt, now } = params;
  if (params.accountBilling) {
    const clearsBilling = params.accountBilling === "allowed";
    const nativeBilling =
      existing.disabledReason === "billing" && existing.disabledSource === "codex_rate_limits";
    const previousBillingAt = existing.lastAccountBillingAt ?? 0;
    if (
      previousBillingAt > observedAt ||
      (previousBillingAt === observedAt && (clearsBilling || nativeBilling))
    ) {
      return undefined;
    }
    if (clearsBilling) {
      const { billing = 0, ...otherFailures } = existing.failureCounts ?? {};
      return {
        ...existing,
        lastAccountBillingAt: observedAt,
        ...(nativeBilling
          ? {
              disabledUntil: undefined,
              disabledReason: undefined,
              disabledSource: undefined,
              failureCounts: Object.keys(otherFailures).length ? otherFailures : undefined,
              errorCount: Math.max((existing.errorCount ?? 0) - billing, 0),
            }
          : {}),
      };
    }
    if (
      existing.disabledReason === "auth_permanent" &&
      isActiveUnusableWindow(existing.disabledUntil, now)
    ) {
      return undefined;
    }
    if (
      existing.disabledReason === "billing" &&
      !nativeBilling &&
      isActiveUnusableWindow(existing.disabledUntil, now)
    ) {
      // The native read does not own the existing provider's billing disable.
      return { ...existing, lastAccountBillingAt: observedAt };
    }
    return {
      ...computeNextProfileUsageStats({ existing, now, observedAt, reason: "billing" }),
      disabledSource: source,
      lastAccountBillingAt: observedAt,
    };
  }
  if (blockedUntil === undefined) {
    return undefined;
  }
  const key = modelId ? modelCooldownKey(modelId) : "";
  // Codex's successful turns can spend Reserve, so only observed ordinary
  // quota can supersede a separate ordinary account read.
  const latest = key
    ? readModelSuccessAt(existing, key)
    : Math.max(
        source === "codex_rate_limits" ? 0 : (existing.lastSuccessAt ?? 0),
        existing.lastAccountQuotaAt ?? 0,
      );
  if (latest > observedAt) {
    return undefined;
  }
  if (
    !key &&
    blockedUntil === null &&
    (params.partialAccountQuota || hasTiedAccountHold(existing, observedAt, now))
  ) {
    return undefined;
  }
  if (
    !key &&
    params.partialAccountQuota &&
    blockedUntil !== null &&
    isBlockedWindowActiveForModel(existing, now, null) &&
    blockedUntil <= (existing.blockedUntil ?? 0)
  ) {
    // The deadline stays put, but an older capacity reply must not clear fresher exhaustion.
    return reportedAt !== undefined && observedAt > (existing.lastAccountQuotaAt ?? 0)
      ? { ...existing, lastAccountQuotaAt: observedAt }
      : undefined;
  }
  if (blockedUntil === null) {
    return reconcileAccountQuota(existing, { available: true }, now, observedAt);
  }
  if (key) {
    return {
      ...existing,
      modelCooldowns: writeModelCooldown(
        existing,
        key,
        {
          until: blockedUntil,
          reason: "subscription_limit",
          source,
          observedAt,
        },
        now,
      ),
      lastFailureAt: now,
    };
  }
  return {
    ...existing,
    // Only a newer authoritative snapshot can shorten the active reset.
    blockedUntil:
      reportedAt === undefined || existing.lastAccountQuotaAt === observedAt
        ? Math.max(resolveActiveWindowUntil(existing.blockedUntil, now), blockedUntil)
        : blockedUntil,
    blockedReason: "subscription_limit",
    blockedSource: source,
    lastAccountQuotaAt: reportedAt ?? existing.lastAccountQuotaAt,
    lastRateLimitAt: now,
    blockedModel: undefined,
    blockedScope: undefined,
    ...(existing.cooldownReason === "rate_limit"
      ? { cooldownUntil: undefined, cooldownReason: undefined, cooldownModel: undefined }
      : {}),
    lastFailureAt: now,
  };
}

export type AuthProfileFailureReduction = {
  expectedProfile: AuthProfileCredential;
  observedAt: number;
  reason: AuthProfileFailureReason;
  modelId?: string;
  retryAfterMs?: number;
  whamResult: WhamCooldownProbeResult | null;
  whamObservedAt?: number;
  probeEligible: boolean;
  /** Resolved by the caller: workers cannot read plugin metadata. */
  providerManagesAvailability?: boolean;
};

export type PersonalAuthProfileUsageReduction =
  | { kind: "success"; expectedProfile: AuthProfileCredential; lastUsed: number; modelId?: string }
  | ({ kind: "failure" } & AuthProfileFailureReduction);

/** Both writers reduce their current row using the same prepared provider observation. */
export function reduceAuthProfileFailure(
  profile: AuthProfileCredential | undefined,
  previousStats: ProfileUsageStats | undefined,
  input: AuthProfileFailureReduction,
  now: number,
): ProfileUsageStats | undefined {
  if (!profile || profile.setup?.replacement || isRetiredLocalCooldownReason(input.reason)) {
    return undefined;
  }
  const { expectedProfile, reason, modelId, retryAfterMs, whamResult } = input;
  const whamObservedAt = input.whamObservedAt ?? input.observedAt;
  let currentWhamResult =
    whamResult &&
    isWhamAccountResultApplicable(whamResult, previousStats, now) &&
    input.probeEligible &&
    profile.type === "oauth" &&
    isFutureDateTimestampMs(profile.expires, { nowMs: now }) &&
    isSameWhamCredential(expectedProfile, profile)
      ? whamResult
      : null;
  // A confirmed ordinary account block explains this failure's Retry-After.
  // It gives no evidence of a second, model-specific limit.
  const confirmedAccountExhaustion =
    currentWhamResult?.blockedUntil !== undefined && !currentWhamResult.additionalOnly;
  const modelKey = modelId ? modelCooldownKey(modelId) : "";
  const retrySuperseded =
    reason === "rate_limit" && readModelSuccessAt(previousStats, modelKey) > input.observedAt;
  if (
    currentWhamResult &&
    isWhamObservationSuperseded(previousStats, whamObservedAt, currentWhamResult, now)
  ) {
    if (
      confirmedAccountExhaustion ||
      reason !== "rate_limit" ||
      !modelId ||
      resolveUsageWindowUntil(input.observedAt, retryAfterMs ?? 0) <= now
    ) {
      return undefined;
    }
    currentWhamResult = null;
  }
  if ((retrySuperseded || reason === "no_error_details") && !currentWhamResult) {
    return undefined;
  }
  // Readers never enforce a provider-managed capacity window (for example one stored
  // before the provider opted in). Treat it as already expired, so a later failure
  // neither inherits its deadline nor escalates from its stale failure count.
  const stored =
    previousStats && input.providerManagesAvailability
      ? withoutProviderManagedCooldowns(previousStats)
      : previousStats;
  if (
    stored &&
    stored !== previousStats &&
    stored.cooldownUntil === undefined &&
    !isActiveUnusableWindow(stored.disabledUntil, now) &&
    !isBlockedWindowActiveForModel(stored, now, null)
  ) {
    stored.errorCount = undefined;
    stored.failureCounts = undefined;
  }
  const existing =
    currentWhamResult && (currentWhamResult.available || currentWhamResult.blockedUntil)
      ? reconcileAccountQuota(stored ?? {}, currentWhamResult, now, whamObservedAt)
      : (stored ?? {});
  // Reconciliation leaves separately recorded model windows alone.
  const computed =
    retrySuperseded ||
    confirmedAccountExhaustion ||
    (currentWhamResult?.blockedUntil && !(reason === "rate_limit" && modelId))
      ? existing
      : computeNextProfileUsageStats({
          existing,
          now,
          observedAt: input.observedAt,
          reason,
          modelId,
          retryAfterMs,
        });
  return currentWhamResult
    ? applyWhamCooldownResult({
        existing,
        computed,
        now,
        reason,
        modelId,
        whamResult: currentWhamResult,
        whamObservedAt,
      })
    : computed;
}
