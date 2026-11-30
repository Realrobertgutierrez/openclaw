import type {
  AuthProfileFailureReason,
  AuthProfileStore,
} from "../../agents/auth-profiles/types.js";
import {
  isBlockedWindowActiveForModel,
  readActiveProfileDisable,
  readAuthProfileUsageStats,
  resolveProfileUnusableUntil,
} from "../../agents/auth-profiles/usage-state.js";

export function readUnavailableAuthProfile(
  store: AuthProfileStore,
  profileId: string,
  now: number,
) {
  const stats = readAuthProfileUsageStats(store, profileId);
  const until = stats && resolveProfileUnusableUntil(stats, null, now);
  if (!stats || !until || now >= until) {
    return undefined;
  }
  const disable = readActiveProfileDisable(stats, now);
  const quota = until === stats.blockedUntil && isBlockedWindowActiveForModel(stats, now, null);
  const kind: "disabled" | "cooldown" = disable?.until === until ? "disabled" : "cooldown";
  const reason: AuthProfileFailureReason | undefined =
    kind === "disabled" ? disable?.reason : quota ? "rate_limit" : stats.cooldownReason;
  return {
    profileId,
    provider: store.profiles[profileId]?.provider,
    kind,
    reason,
    classification: kind === "cooldown" && !quota ? stats.cooldownClassification : undefined,
    until,
    remainingMs: until - now,
  };
}

export function listUnavailableAuthProfiles(store: AuthProfileStore) {
  const now = Date.now();
  return Object.keys(store.usageStats ?? {}).flatMap((profileId) => {
    const row = readUnavailableAuthProfile(store, profileId, now);
    return row ? [row] : [];
  });
}
