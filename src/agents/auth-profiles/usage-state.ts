import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { resolveProviderManagesOwnAvailability } from "../../plugins/provider-availability-policy.js";
import { isStringOption } from "../../utils/string-readers.js";
import {
  boundedModelCooldowns,
  boundedModelEntries,
  filterModelCooldown,
  modelCooldownKey,
  modelCooldownUntil,
  readModelCooldown,
  readModelThrottle,
} from "./model-cooldowns.js";
import type { AuthProfileFailureReason, AuthProfileStore, ProfileUsageStats } from "./types.js";

const FAILURE_REASON_PRIORITY: AuthProfileFailureReason[] = [
  "auth_permanent",
  "auth",
  "session_expired",
  "billing",
  "format",
  "model_not_found",
  "overloaded",
  "timeout",
  "rate_limit",
  "empty_response",
  "no_error_details",
  "unclassified",
  "unknown",
];
export const AUTH_PROFILE_FAILURE_REASONS: ReadonlySet<AuthProfileFailureReason> = new Set(
  FAILURE_REASON_PRIORITY,
);

const [blockedFields, cooldownFields, disabledFields] = [
  ["blockedUntil", "blockedReason", "blockedSource", "blockedModel", "blockedScope"],
  ["cooldownUntil", "cooldownReason", "cooldownClassification", "cooldownModel", "rateLimitReset"],
  ["disabledUntil", "disabledReason"],
] as const;
const expiryWindows = [cooldownFields, blockedFields, disabledFields];
const clearedWindows = Object.fromEntries(
  [...blockedFields, ...cooldownFields, ...disabledFields].map((field) => [field, undefined]),
);
// WHAM gets three seconds on the wire; also allow delayed worker settlement.
const MODEL_SUCCESS_ORDERING_MS = 5 * 60_000;

export function readModelSuccessAt(stats: ProfileUsageStats | undefined, key: string): number {
  const successes = stats?.lastSuccessByModel;
  return successes && Object.hasOwn(successes, key) ? (successes[key] ?? 0) : 0;
}

/** Credential replacement clears all windows. Successful use clears only its own scoped window. */
export function resetAuthProfileFailureState(
  existing: ProfileUsageStats,
  overrides?: Partial<ProfileUsageStats>,
  successfulModel?: string | null,
  settledAt = overrides?.lastSuccessAt ?? 0,
  preserveOrdinaryAccountHolds = false,
): ProfileUsageStats {
  const key = successfulModel ? modelCooldownKey(successfulModel) : undefined;
  const succeededAt = overrides?.lastSuccessAt;
  // Native success can belong to Reserve rather than ordinary account capacity.
  const keepAccountBlock =
    succeededAt !== undefined &&
    (existing.blockedUntil ?? 0) > settledAt &&
    (preserveOrdinaryAccountHolds ||
      existing.blockedSource === "codex_rate_limits" ||
      (existing.lastAccountQuotaAt ?? 0) > succeededAt);
  const keepGenericBilling =
    preserveOrdinaryAccountHolds &&
    succeededAt !== undefined &&
    existing.disabledReason === "billing" &&
    isActiveUnusableWindow(existing.disabledUntil, settledAt);
  const modelCooldowns =
    successfulModel === undefined
      ? undefined
      : boundedModelCooldowns(
          Object.entries(existing.modelCooldowns ?? {}).flatMap(([id, entry]) => {
            const kept =
              id !== key
                ? entry
                : filterModelCooldown(
                    entry,
                    (window) => (window.observedAt ?? 0) > (succeededAt ?? Infinity),
                  );
            return kept ? [[id, kept]] : [];
          }),
        );
  return {
    ...existing,
    errorCount: 0,
    ...clearedWindows,
    lastAccountQuotaAt: successfulModel === undefined ? undefined : existing.lastAccountQuotaAt,
    partialAccountQuota: successfulModel === undefined ? undefined : existing.partialAccountQuota,
    accountBillingUntil: succeededAt === undefined ? undefined : existing.accountBillingUntil,
    accountBillingConditions:
      succeededAt === undefined ? undefined : existing.accountBillingConditions,
    ...(keepAccountBlock
      ? {
          blockedUntil: existing.blockedUntil,
          blockedReason: existing.blockedReason,
          blockedSource: existing.blockedSource,
        }
      : {}),
    failureCounts: undefined,
    ...(keepGenericBilling
      ? {
          disabledUntil: existing.disabledUntil,
          disabledReason: existing.disabledReason,
          errorCount: existing.errorCount,
          failureCounts: existing.failureCounts,
        }
      : {}),
    modelCooldowns,
    lastRateLimitAt: keepAccountBlock ? existing.lastRateLimitAt : undefined,
    // A sibling model succeeding does not replenish this model's quota.
    ...(successfulModel && existing.cooldownModel && existing.cooldownModel !== successfulModel
      ? {
          cooldownUntil: existing.cooldownUntil,
          cooldownReason: existing.cooldownReason,
          cooldownClassification: existing.cooldownClassification,
          cooldownModel: existing.cooldownModel,
          rateLimitReset: existing.rateLimitReset,
          errorCount: existing.errorCount,
          failureCounts: existing.failureCounts,
          lastRateLimitAt: existing.lastRateLimitAt,
        }
      : {}),
    ...overrides,
    ...(succeededAt === undefined
      ? {}
      : { lastSuccessAt: Math.max(existing.lastSuccessAt ?? 0, succeededAt) }),
    lastSuccessByModel:
      successfulModel === undefined
        ? undefined
        : succeededAt === undefined
          ? existing.lastSuccessByModel
          : boundedModelEntries(
              Object.entries({
                ...existing.lastSuccessByModel,
                ...(key ? { [key]: Math.max(readModelSuccessAt(existing, key), succeededAt) } : {}),
              }).filter(([, at]) => at > settledAt - MODEL_SUCCESS_ORDERING_MS),
              (at) => at,
            ),
  };
}

export function isRetiredLocalCooldownReason(reason: string | undefined): boolean {
  return reason === "timeout" || reason === "model_not_found" || reason === "overloaded";
}

/** Reasons a provider that manages its own availability recovers without a local cooldown. */
export function isProviderManagedCooldownReason(
  reason: AuthProfileFailureReason | undefined,
): boolean {
  return reason === "rate_limit" || reason === "overloaded";
}

/** Only provider-managed transient capacity failures bypass the local cooldown. */
export function isAuthCooldownBypassedForProvider(
  provider: string | undefined,
  reason: AuthProfileFailureReason | undefined,
): boolean {
  return (
    isProviderManagedCooldownReason(reason) && resolveProviderManagesOwnAvailability(provider ?? "")
  );
}

/** Projects enforced health while preserving stored evidence and permanent failures. */
export function readAuthProfileUsageStats(
  store: AuthProfileStore,
  profileId: string,
): ProfileUsageStats | undefined {
  const stats = store.usageStats?.[profileId];
  if (
    !stats ||
    (!isProviderManagedCooldownReason(stats.cooldownReason) && !stats.modelCooldowns) ||
    !resolveProviderManagesOwnAvailability(store.profiles[profileId]?.provider ?? "")
  ) {
    return stats;
  }
  return withoutProviderManagedCooldowns(stats);
}

export function withoutProviderManagedCooldowns(stats: ProfileUsageStats): ProfileUsageStats {
  const scalar = isProviderManagedCooldownReason(stats.cooldownReason);
  const entries = Object.entries(stats.modelCooldowns ?? {});
  if (!scalar && !entries.some(([, entry]) => readModelThrottle(entry))) {
    return stats;
  }
  return {
    ...stats,
    ...(scalar
      ? {
          cooldownUntil: undefined,
          cooldownReason: undefined,
          cooldownClassification: undefined,
          cooldownModel: undefined,
          rateLimitReset: undefined,
        }
      : {}),
    modelCooldowns: boundedModelCooldowns(
      entries.flatMap(([id, entry]) => {
        const kept = filterModelCooldown(entry, (window) => window.reason === "subscription_limit");
        return kept ? [[id, kept]] : [];
      }),
    ),
  };
}

export function resolveInlineProviderApiKeyUsageId(provider: string): string {
  return `inline-api-key:${normalizeProviderId(provider)}`;
}

/** Reads health recorded for the canonical inline API-key identity. */
export function readInlineProviderApiKeyUsage(store: AuthProfileStore, provider: string) {
  const stats = store.usageStats?.[resolveInlineProviderApiKeyUsageId(provider)];
  return { stats, unusableUntil: stats ? resolveProfileUnusableUntil(stats) : null };
}

/** Identifies scoped windows in a legacy, not-yet-normalized store. */
function isLegacyModelScopedCooldownReason(reason: AuthProfileFailureReason | undefined): boolean {
  return reason === "rate_limit" || reason === "timeout" || reason === "model_not_found";
}

/** Resolves the latest recorded deadline, optionally excluding expired model and native billing windows. */
export function resolveProfileUnusableUntil(
  stats: ProfileUsageStats,
  forModel?: string | null,
  windowsAfter = 0,
): number | null {
  const blockedUntil = isBlockScopedToDifferentModel(stats, forModel)
    ? undefined
    : stats.blockedUntil;
  const cooldownUntil = isCooldownScopedToDifferentModel(stats, forModel)
    ? undefined
    : stats.cooldownUntil;
  const scopedUntil =
    forModel === undefined
      ? Object.values(stats.modelCooldowns ?? {}).reduce(
          (latest, entry) => Math.max(latest, modelCooldownUntil(entry)),
          0,
        )
      : forModel === null
        ? undefined
        : modelCooldownUntil(readModelCooldown(stats, forModel));
  const values = [
    blockedUntil,
    cooldownUntil,
    stats.disabledUntil,
    isActiveUnusableWindow(stats.accountBillingUntil, windowsAfter)
      ? stats.accountBillingUntil
      : undefined,
    scopedUntil !== undefined && scopedUntil > windowsAfter ? scopedUntil : undefined,
  ]
    .map((value) => asDateTimestampMs(value))
    .filter((value): value is number => value !== undefined && value > 0);
  return values.length > 0 ? Math.max(...values) : null;
}

/** Returns true when an unusable timestamp is active at the supplied clock time. */
export function isActiveUnusableWindow(until: number | undefined, now: number): boolean {
  const timestamp = asDateTimestampMs(until);
  return timestamp !== undefined && timestamp > 0 && now < timestamp;
}

export function isBlockedWindowActiveForModel(
  stats: ProfileUsageStats,
  now: number,
  forModel?: string | null,
): boolean {
  const scoped = forModel ? readModelCooldown(stats, forModel) : undefined;
  return (
    (scoped?.reason === "subscription_limit" && scoped.until > now) ||
    (!isBlockScopedToDifferentModel(stats, forModel) &&
      isActiveUnusableWindow(stats.blockedUntil, now))
  );
}

function isBlockScopedToDifferentModel(
  stats: Pick<ProfileUsageStats, "blockedModel" | "blockedScope">,
  forModel?: string | null,
): boolean {
  // Legacy rows carried blockedModel for profile-wide blocks without a scope marker.
  // Only explicit model scope narrows them; unmarked rows stay wide until expiry.
  return Boolean(
    (forModel === null || forModel) &&
    stats.blockedScope === "model" &&
    stats.blockedModel &&
    (forModel === null || stats.blockedModel !== forModel),
  );
}

export function isCooldownScopedToDifferentModel(
  stats: Pick<ProfileUsageStats, "cooldownReason" | "cooldownModel">,
  forModel?: string | null,
): boolean {
  return Boolean(
    (forModel === null || forModel) &&
    isLegacyModelScopedCooldownReason(stats.cooldownReason) &&
    stats.cooldownModel &&
    (forModel === null || stats.cooldownModel !== forModel),
  );
}

function shouldBypassModelScopedCooldown(
  stats: ProfileUsageStats,
  now: number,
  forModel?: string | null,
): boolean {
  return (
    isCooldownScopedToDifferentModel(stats, forModel) &&
    !isBlockedWindowActiveForModel(stats, now, forModel) &&
    readActiveProfileDisable(stats, now) === undefined
  );
}

/** The active account disable with the latest deadline, for scalar displays. */
export function readActiveProfileDisable(
  stats: ProfileUsageStats | undefined,
  now: number,
): { until: number; reason?: AuthProfileFailureReason } | undefined {
  if (!stats) {
    return undefined;
  }
  const generic = isActiveUnusableWindow(stats.disabledUntil, now)
    ? stats.disabledUntil
    : undefined;
  const billing = stats.accountBillingUntil;
  if (billing !== undefined && billing > (generic ?? 0) && isActiveUnusableWindow(billing, now)) {
    return { until: billing, reason: "billing" };
  }
  return generic === undefined ? undefined : { until: generic, reason: stats.disabledReason };
}

/** Auth can block through a classified cooldown or a permanent disable. */
export function readActiveProfileAuthReason(stats: ProfileUsageStats | undefined, now: number) {
  if (
    stats?.disabledReason === "auth_permanent" &&
    isActiveUnusableWindow(stats.disabledUntil, now)
  ) {
    return stats.disabledReason;
  }
  const reason = stats?.cooldownReason;
  if (
    (reason === "auth" || reason === "auth_permanent" || reason === "session_expired") &&
    isActiveUnusableWindow(stats?.cooldownUntil, now)
  ) {
    return reason;
  }
  return undefined;
}

/** Checks one model, only profile-wide windows (null), or all recorded windows (omitted). */
export function isProfileInCooldown(
  store: AuthProfileStore,
  profileId: string,
  now?: number,
  forModel?: string | null,
): boolean {
  const stats = readAuthProfileUsageStats(store, profileId);
  if (!stats) {
    return false;
  }
  const ts = now ?? Date.now();
  const unusableUntil = resolveProfileUnusableUntil(stats, forModel);
  return unusableUntil ? ts < unusableUntil : false;
}

/**
 * Return the soonest `unusableUntil` timestamp (ms epoch) among the given
 * profiles, or `null` when no profile has a recorded cooldown. Legacy scalar
 * deadlines may be in the past; expired model and native billing windows do not count.
 */
export function getSoonestCooldownExpiry(
  store: AuthProfileStore,
  profileIds: string[],
  options?: { now?: number; forModel?: string },
): number | null {
  const ts = options?.now ?? Date.now();
  let soonest: number | null = null;
  let latestMatchingModelCooldown: number | null = null;
  for (const id of profileIds) {
    const stats = readAuthProfileUsageStats(store, id);
    if (!stats) {
      continue;
    }
    const forModel = options?.forModel;
    const modelEntry = forModel ? readModelCooldown(stats, forModel) : undefined;
    const entry = modelCooldownUntil(modelEntry) > ts ? modelEntry : undefined;
    if (!entry && shouldBypassModelScopedCooldown(stats, ts, forModel)) {
      continue;
    }
    const until = resolveProfileUnusableUntil(stats, forModel, ts);
    if (until === null) {
      continue;
    }
    const matchingModelScopedCooldown =
      forModel &&
      (readModelThrottle(entry) !== undefined ||
        (stats.cooldownReason === "rate_limit" && stats.cooldownModel === forModel)) &&
      !isBlockedWindowActiveForModel(stats, ts, forModel) &&
      !(
        entry &&
        isActiveUnusableWindow(stats.cooldownUntil, ts) &&
        !isCooldownScopedToDifferentModel(stats, forModel)
      ) &&
      readActiveProfileDisable(stats, ts) === undefined;
    if (matchingModelScopedCooldown) {
      latestMatchingModelCooldown =
        latestMatchingModelCooldown === null ? until : Math.max(latestMatchingModelCooldown, until);
      continue;
    }
    if (soonest === null || until < soonest) {
      soonest = until;
    }
  }
  if (soonest === null) {
    return latestMatchingModelCooldown;
  }
  if (latestMatchingModelCooldown === null) {
    return soonest;
  }
  return Math.min(soonest, latestMatchingModelCooldown);
}

/** Returns a provider-measured reset matching the next usable deadline, not a quota floor. */
export function getStoredRateLimitResetAt(
  store: AuthProfileStore,
  profileIds: string[],
  model: string,
): number | undefined {
  const now = Date.now();
  const resetAt = getSoonestCooldownExpiry(store, profileIds, { now, forModel: model });
  if (resetAt === null || resetAt <= now) {
    return undefined;
  }
  for (const id of profileIds) {
    const stats = readAuthProfileUsageStats(store, id);
    if (!stats || resolveProfileUnusableUntil(stats, model, now) !== resetAt) {
      continue;
    }
    // A model throttle or supplemental renewal cannot resolve an incomplete account read.
    if (
      isBlockedWindowActiveForModel(stats, now, null) &&
      (stats.partialAccountQuota?.supplementalOnly || stats.partialAccountQuota?.floors.length)
    ) {
      continue;
    }
    const scoped = readModelCooldown(stats, model);
    const throttle = readModelThrottle(scoped);
    if (
      (stats.blockedUntil === resetAt &&
        stats.blockedReason === "subscription_limit" &&
        isBlockedWindowActiveForModel(stats, now, model)) ||
      (scoped?.reason === "subscription_limit" && scoped.until === resetAt) ||
      (throttle?.providerReported && throttle.until === resetAt) ||
      (stats.cooldownUntil === resetAt &&
        stats.cooldownReason === "rate_limit" &&
        stats.rateLimitReset?.at === resetAt &&
        (!stats.rateLimitReset.model || stats.rateLimitReset.model === model) &&
        !isCooldownScopedToDifferentModel(stats, model))
    ) {
      return resetAt;
    }
  }
  return undefined;
}

/** Clear expired profile-wide windows. Model windows stop blocking at their deadline. */
export function clearExpiredCooldowns(store: AuthProfileStore, now?: number): boolean {
  const usageStats = store.usageStats;
  if (!usageStats) {
    return false;
  }

  const ts = now ?? Date.now();
  const expired = (until: number | undefined) =>
    typeof until === "number" && Number.isFinite(until) && until > 0 && ts >= until;
  let mutated = false;

  for (const [profileId, stats] of Object.entries(usageStats)) {
    if (!stats) {
      continue;
    }

    let profileMutated = false;
    for (const fields of expiryWindows) {
      if (expired(stats[fields[0]])) {
        for (const field of fields) {
          stats[field] = undefined;
        }
        profileMutated = true;
      }
    }

    // Native billing is an eligibility hold, not part of generic failure
    // accounting. Keep lastFailureAt and lastRateLimitAt for their own clocks.
    if (
      profileMutated &&
      !resolveProfileUnusableUntil({ ...stats, accountBillingUntil: undefined }, null)
    ) {
      stats.errorCount = 0;
      stats.failureCounts = undefined;
    }

    if (profileMutated) {
      usageStats[profileId] = stats;
      mutated = true;
    }
  }

  return mutated;
}

/**
 * Infer the most likely reason all candidate profiles are currently unavailable.
 *
 * We prefer explicit active `disabledReason` values (for example billing/auth)
 * over generic cooldown buckets, then fall back to failure-count signals.
 */
export function resolveProfilesUnavailableReason(params: {
  store: AuthProfileStore;
  profileIds: string[];
  now?: number;
  forModel?: string | null;
}): AuthProfileFailureReason | null {
  const now = params.now ?? Date.now();
  const scores = new Map<AuthProfileFailureReason, number>();
  const addScore = (reason: AuthProfileFailureReason, value: number) => {
    if (!AUTH_PROFILE_FAILURE_REASONS.has(reason) || value <= 0 || !Number.isFinite(value)) {
      return;
    }
    scores.set(reason, (scores.get(reason) ?? 0) + value);
  };

  for (const profileId of params.profileIds) {
    const stats = readAuthProfileUsageStats(params.store, profileId);
    if (!stats) {
      continue;
    }

    const disabledReason =
      (isActiveUnusableWindow(stats.disabledUntil, now) && stats.disabledReason) ||
      readActiveProfileAuthReason(stats, now) ||
      readActiveProfileDisable(stats, now)?.reason;
    if (disabledReason && AUTH_PROFILE_FAILURE_REASONS.has(disabledReason)) {
      // Disabled reasons are explicit and high-signal; weight heavily.
      addScore(disabledReason, 1_000);
      continue;
    }

    const cooldownActive =
      !isCooldownScopedToDifferentModel(stats, params.forModel) &&
      isActiveUnusableWindow(stats.cooldownUntil, now);
    const hasModelWindow =
      params.forModel === undefined
        ? Object.values(stats.modelCooldowns ?? {}).some((entry) => modelCooldownUntil(entry) > now)
        : params.forModel !== null &&
          modelCooldownUntil(readModelCooldown(stats, params.forModel)) > now;
    if (isBlockedWindowActiveForModel(stats, now, params.forModel) || hasModelWindow) {
      addScore("rate_limit", 1_000);
      continue;
    }
    if (!cooldownActive) {
      continue;
    }

    if (stats.cooldownReason && AUTH_PROFILE_FAILURE_REASONS.has(stats.cooldownReason)) {
      addScore(stats.cooldownReason, 1_000);
      continue;
    }

    let recordedReason = false;
    for (const [reason, rawCount] of Object.entries(stats.failureCounts ?? {})) {
      const count = typeof rawCount === "number" ? rawCount : 0;
      if (!isStringOption(reason, AUTH_PROFILE_FAILURE_REASONS) || count <= 0) {
        continue;
      }
      addScore(reason, count);
      recordedReason = true;
    }
    if (!recordedReason) {
      // No failure counts recorded for this cooldown window. Previously this
      // defaulted to "rate_limit", which caused false "rate limit reached"
      // warnings when the actual reason was unknown (e.g. transient network
      // blip or server error without a classified failure count).
      addScore("unknown", 1);
    }
  }

  let best: AuthProfileFailureReason | null = null;
  let bestScore = -1;
  for (const reason of FAILURE_REASON_PRIORITY) {
    const score = scores.get(reason);
    if (score !== undefined && score > bestScore) {
      best = reason;
      bestScore = score;
    }
  }
  return best;
}

/** Resolves the display deadline, including scoped windows by default. Pass null for account only. */
export function resolveProfileUnusableUntilForDisplay(
  store: AuthProfileStore,
  profileId: string,
  forModel?: string | null,
): number | null {
  const stats = readAuthProfileUsageStats(store, profileId);
  if (!stats) {
    return null;
  }
  return resolveProfileUnusableUntil(stats, forModel);
}
