import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
import { readOrdinaryUsageAllowed, resolveCodexRateLimitId } from "./rate-limits.js";

const SPARSE_ACCOUNT_METADATA_KEYS = ["credits", "individualLimit", "planType"] as const;

export function mergeRateLimitUpdate(
  current: JsonValue | undefined,
  update: JsonObject,
  limitId: string,
  ordinaryObservation: boolean,
): JsonObject {
  const currentEnvelope = isJsonObject(current) ? current : undefined;
  const currentPrimary = readObjectField(currentEnvelope, "rateLimits");
  const currentByLimitId = readObjectField(currentEnvelope, "rateLimitsByLimitId");
  const currentPrimaryLimitId = currentPrimary
    ? resolveCodexRateLimitId(currentPrimary)
    : undefined;
  const currentForLimit =
    readObjectField(currentByLimitId, limitId) ??
    (currentPrimaryLimitId === limitId ? currentPrimary : undefined);
  const merged: JsonObject = { ...update, limitId };
  // Rolling updates serialize unavailable account metadata as null. Preserve
  // only those sparse fields; window and reached-state nulls remain authoritative.
  for (const key of SPARSE_ACCOUNT_METADATA_KEYS) {
    const previous = currentForLimit?.[key] ?? currentPrimary?.[key];
    if (merged[key] == null && previous != null) {
      merged[key] = previous;
    }
  }
  const nextPrimary =
    !currentPrimary || currentPrimaryLimitId === limitId ? merged : currentPrimary;
  let nextByLimitId: JsonObject | undefined;
  if (currentByLimitId) {
    nextByLimitId = { ...currentByLimitId, [limitId]: merged };
  } else if (currentPrimary && currentPrimaryLimitId && currentPrimaryLimitId !== limitId) {
    nextByLimitId = {
      [currentPrimaryLimitId]: currentPrimary,
      [limitId]: merged,
    };
  }
  const next: JsonObject = {
    ...currentEnvelope,
    rateLimits: nextPrimary,
    ...(nextByLimitId ? { rateLimitsByLimitId: nextByLimitId } : {}),
  };
  if (ordinaryObservation) {
    // This read-only flag is not part of the new ordinary meter observation.
    delete next.ordinaryUsageAllowed;
  }
  return next;
}

export function mergeAccountReadForDisplay(
  read: JsonValue,
  newer: JsonValue,
  reserve: JsonObject | undefined,
): JsonValue {
  const envelope = isJsonObject(read) ? read : undefined;
  const notice = readObjectField(isJsonObject(newer) ? newer : undefined, "rateLimits");
  const allowance = readOrdinaryUsageAllowed(newer);
  if (!envelope) {
    return read;
  }
  if (!notice || resolveCodexRateLimitId(notice) !== "codex") {
    return allowance === undefined ? read : { ...envelope, ordinaryUsageAllowed: allowance };
  }
  const prior = readOrdinaryRateLimitRow(envelope);
  // Keep the read’s independent meters for display without giving them settlement authority.
  const readWithReserve = reserve
    ? mergeRateLimitUpdate(read, reserve, "gpt-reserve", false)
    : read;
  const merged = mergeRateLimitUpdate(
    readWithReserve,
    {
      ...prior,
      ...notice,
      primary: notice.primary ?? prior?.primary ?? null,
      secondary: notice.secondary ?? prior?.secondary ?? null,
    },
    "codex",
    true,
  );
  return allowance === undefined ? merged : { ...merged, ordinaryUsageAllowed: allowance };
}

export function mergeCodexAccountDisplayMetadata(current: JsonValue, read: JsonValue): JsonValue {
  const prior = readOrdinaryRateLimitRow(current);
  const fresh = readOrdinaryRateLimitRow(read);
  if (!fresh) {
    return current;
  }
  const update = { ...prior };
  for (const key of SPARSE_ACCOUNT_METADATA_KEYS) {
    if (fresh[key] != null) {
      update[key] = fresh[key];
    }
  }
  return mergeRateLimitUpdate(current, update, "codex", false);
}

function readOrdinaryRateLimitRow(value: JsonValue): JsonObject | undefined {
  const envelope = isJsonObject(value) ? value : undefined;
  const primary = readObjectField(envelope, "rateLimits");
  const bucket = readObjectField(readObjectField(envelope, "rateLimitsByLimitId"), "codex");
  return [bucket, primary].find((row) => row && resolveCodexRateLimitId(row) === "codex");
}

function readObjectField(value: JsonObject | undefined, key: string): JsonObject | undefined {
  return value && isJsonObject(value[key]) ? value[key] : undefined;
}
