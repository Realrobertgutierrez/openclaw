import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  readActiveProfileDisable,
  readAuthProfileUsageStats,
} from "../../agents/auth-profiles/usage-state.js";
import { resolveProfileUnusableUntilForDisplay } from "../../agents/auth-profiles/usage.js";

export function listUnavailableAuthProfiles(store: AuthProfileStore) {
  const now = Date.now();
  return Object.keys(store.usageStats ?? {}).flatMap((profileId) => {
    const until = resolveProfileUnusableUntilForDisplay(store, profileId, null);
    if (!until || now >= until) {
      return [];
    }
    const stats = readAuthProfileUsageStats(store, profileId);
    const disable = readActiveProfileDisable(stats, now);
    const kind: "disabled" | "cooldown" = disable ? "disabled" : "cooldown";
    return [
      {
        profileId,
        provider: store.profiles[profileId]?.provider,
        kind,
        reason: disable ? disable.reason : stats?.cooldownReason,
        classification: kind === "cooldown" ? stats?.cooldownClassification : undefined,
        until,
        remainingMs: until - now,
      },
    ];
  });
}
