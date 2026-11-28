import type { ModelCooldown, ModelThrottle, ProfileUsageStats } from "./types.js";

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

export function readModelThrottle(entry: ModelCooldown | undefined): ModelThrottle | undefined {
  return entry?.reason === "rate_limit" ? entry : entry?.throttle;
}

export function modelCooldownUntil(entry: ModelCooldown | undefined): number {
  return Math.max(entry?.until ?? 0, readModelThrottle(entry)?.until ?? 0);
}

export function filterModelCooldown(
  entry: ModelCooldown,
  keep: (window: ModelCooldown) => boolean,
): ModelCooldown | undefined {
  if (entry.reason === "rate_limit") {
    return keep(entry) ? entry : undefined;
  }
  const { throttle, ...quota } = entry;
  const keptThrottle = throttle && keep(throttle) ? throttle : undefined;
  return keep(quota) ? (keptThrottle ? { ...quota, throttle: keptThrottle } : quota) : keptThrottle;
}

export function boundedModelCooldowns(
  entries: [string, ModelCooldown][],
): ProfileUsageStats["modelCooldowns"] {
  return boundedModelEntries(entries, modelCooldownUntil);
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
  const entries = Object.entries(stats.modelCooldowns ?? {}).filter(([id]) => id !== key);
  const previous = readModelCooldown(stats, key);
  const priorQuota = previous?.reason === "subscription_limit" ? previous : undefined;
  const priorThrottle = readModelThrottle(previous);
  const nextQuota =
    window.reason === "subscription_limit"
      ? extendWindow(priorQuota, window, now)
      : priorQuota && priorQuota.until > now
        ? priorQuota
        : undefined;
  const nextThrottle =
    window.reason === "rate_limit"
      ? extendWindow(priorThrottle, window, now)
      : priorThrottle && priorThrottle.until > now
        ? priorThrottle
        : undefined;
  const effective = nextQuota ? { ...nextQuota, throttle: nextThrottle } : nextThrottle;
  if (effective) {
    entries.push([key, effective]);
  }
  return boundedModelCooldowns(entries);
}

function extendWindow<T extends ModelCooldown>(previous: T | undefined, window: T, now: number): T {
  if (!previous || previous.until <= now) {
    return window;
  }
  // Same-kind evidence can extend the deadline and advance its observation independently.
  const effective = previous.until > window.until ? previous : window;
  const observedAt = Math.max(previous.observedAt ?? 0, window.observedAt ?? 0);
  return observedAt ? { ...effective, observedAt } : effective;
}
