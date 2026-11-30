import type { JsonObject, JsonValue } from "./protocol.js";
import {
  readCodexAccountSnapshot,
  readCodexAccountWindows,
  readOrdinaryUsageAllowed,
} from "./rate-limits.js";

/** Restrict an account observation to selected meters without changing its authority or cause. */
export function projectCodexAccountWindows(
  value: JsonValue,
  windows: JsonObject = Object.fromEntries(
    readCodexAccountWindows(value).map(({ key, window }) => [key, encodeCodexAccountMeter(window)]),
  ),
): JsonObject {
  const snapshot = readCodexAccountSnapshot(value);
  const ordinaryUsageAllowed = readOrdinaryUsageAllowed(value);
  return {
    ...(ordinaryUsageAllowed === undefined ? {} : { ordinaryUsageAllowed }),
    rateLimits: {
      limitId: "codex",
      ...windows,
      ...(snapshot?.spendControlReached === undefined
        ? {}
        : { spendControlReached: snapshot.spendControlReached }),
      ...(snapshot?.rateLimitReachedType === undefined
        ? {}
        : { rateLimitReachedType: snapshot.rateLimitReachedType }),
    },
  };
}

export function encodeCodexAccountMeter(
  window: ReturnType<typeof readCodexAccountWindows>[number]["window"],
): JsonObject {
  return {
    ...(window.usedPercent !== undefined ? { usedPercent: window.usedPercent } : {}),
    ...(window.resetsAtMs > 0 ? { resetsAt: window.resetsAtMs / 1_000 } : {}),
    ...(window.windowDurationMins !== undefined
      ? { windowDurationMins: window.windowDurationMins }
      : {}),
  };
}
