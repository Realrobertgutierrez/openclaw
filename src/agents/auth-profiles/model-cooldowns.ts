import type { ModelCooldown, ProfileUsageStats } from "./types.js";

const MAX_MODEL_COOLDOWNS = 128;

export function modelCooldownKey(modelId: string): string {
  // Callers supply a resolved ID, not an authored model reference. An '@'
  // here can be part of the provider's ID rather than an auth selector.
  return modelId.trim();
}

export function readModelCooldown(
  stats: ProfileUsageStats,
  modelId: string,
): ModelCooldown | undefined {
  const key = modelCooldownKey(modelId);
  return stats.modelCooldowns && Object.hasOwn(stats.modelCooldowns, key)
    ? stats.modelCooldowns[key]
    : undefined;
}

export function boundedModelCooldowns(
  entries: [string, ModelCooldown][],
): ProfileUsageStats["modelCooldowns"] {
  return boundedModelEntries(entries, (entry) => entry.until);
}

export function boundedModelEntries<T>(
  entries: [string, T][],
  timestamp: (entry: T) => number,
): Record<string, T> | undefined {
  if (!entries.length) {
    return undefined;
  }
  if (entries.length > MAX_MODEL_COOLDOWNS) {
    // Keep the latest deadlines or observations, with a stable tie breaker.
    entries.sort(
      ([a, left], [b, right]) => timestamp(right) - timestamp(left) || (a < b ? -1 : a > b ? 1 : 0),
    );
    entries.length = MAX_MODEL_COOLDOWNS;
  }
  return Object.fromEntries(entries);
}

export function writeModelCooldown(
  stats: ProfileUsageStats,
  modelId: string,
  window: ModelCooldown,
  now: number,
): ProfileUsageStats["modelCooldowns"] {
  const key = modelCooldownKey(modelId);
  if (!key) {
    return stats.modelCooldowns;
  }
  const entries = Object.entries(stats.modelCooldowns ?? {}).filter(
    ([id, entry]) => id !== key && entry.until > now,
  );
  const previous = readModelCooldown(stats, key);
  // A retry hint cannot replace an active model quota.
  const keepPrevious =
    previous &&
    (previous.reason === "subscription_limit" && window.reason === "rate_limit"
      ? previous.until > now
      : previous.reason === window.reason && previous.until > window.until);
  const effective = keepPrevious ? previous : window;
  // A shorter same-kind response confirms the model was still limited at its
  // own observation time. Do not shorten the deadline or let a stale success
  // clear the confirmed wait just because the longest deadline arrived first.
  const observedAt =
    previous?.reason === window.reason && previous.until > now
      ? Math.max(previous.observedAt ?? 0, window.observedAt ?? 0)
      : effective.observedAt;
  entries.push([key, observedAt ? { ...effective, observedAt } : effective]);
  return boundedModelCooldowns(entries);
}
