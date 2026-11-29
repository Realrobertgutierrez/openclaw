import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
import {
  collectCodexRateLimitRows,
  collectCodexRateLimitSnapshots,
  isCodexLimitSnapshot,
  isRateLimitSnapshot,
  readOrdinaryUsageAllowed,
  resolveCodexRateLimitId,
  snapshotHasDisplayableData,
} from "./rate-limits.js";

const SPARSE_ACCOUNT_METADATA_KEYS = ["credits", "individualLimit", "planType"] as const;

export type CodexUsageDisplay = {
  value?: JsonValue;
  updatedAtMs: number;
  accountDisplayOrder?: number;
};

export function projectCodexAccountReadDisplay(
  current: CodexUsageDisplay | undefined,
  reply: JsonValue | undefined,
  order: number,
  receivedAt: number,
  newer?: { value: JsonValue; reserve?: JsonObject },
): CodexUsageDisplay {
  const { value, updatedAtMs = receivedAt, accountDisplayOrder = 0 } = current ?? {};
  if (reply === undefined) {
    return { value, updatedAtMs, accountDisplayOrder };
  }
  if (
    value !== undefined &&
    readOrdinaryUsageAllowed(reply) === true &&
    collectCodexRateLimitSnapshots(reply).every(
      (snapshot) =>
        !snapshotHasDisplayableData(snapshot) && snapshot.spendControlReached === undefined,
    )
  ) {
    // A meterless allowance cannot redate a measurement or replace newer credit details.
    return {
      value: order > accountDisplayOrder ? mergeCodexAccountDisplayMetadata(value, reply) : value,
      updatedAtMs,
      accountDisplayOrder: Math.max(accountDisplayOrder, order),
    };
  }
  const measured = newer ? mergeAccountReadForDisplay(reply, newer.value, newer.reserve) : reply;
  return {
    // An older read can still contribute meters; keep the newer metadata independently.
    value:
      value !== undefined && order < accountDisplayOrder
        ? mergeCodexAccountDisplayMetadata(measured, value)
        : measured,
    updatedAtMs: receivedAt,
    accountDisplayOrder: readCodexAccountRateLimitRow(reply)
      ? Math.max(accountDisplayOrder, order)
      : accountDisplayOrder,
  };
}

export function projectCodexInlineAccountDisplay(
  current: CodexUsageDisplay | undefined,
  observation: { value: JsonValue; order: number; observedAt: number },
): CodexUsageDisplay | undefined {
  const row = readCodexAccountRateLimitRow(observation.value);
  if (!row || (current?.accountDisplayOrder ?? 0) >= observation.order) {
    return undefined;
  }
  return {
    value: mergeRateLimitUpdate(current?.value, row, "codex", true),
    updatedAtMs: observation.observedAt,
    accountDisplayOrder: observation.order,
  };
}

export function mergeRateLimitUpdate(
  current: JsonValue | undefined,
  update: JsonObject,
  limitId: string,
  ordinaryObservation: boolean,
): JsonObject {
  const currentEnvelope = asCodexRateLimitEnvelope(current);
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

function mergeAccountReadForDisplay(
  read: JsonValue,
  newer: JsonValue,
  reserve: JsonObject | undefined,
): JsonValue {
  const envelope = asCodexRateLimitEnvelope(read);
  const notice = readCodexAccountRateLimitRow(newer);
  const allowance = readOrdinaryUsageAllowed(newer);
  if (!envelope) {
    return read;
  }
  if (!notice) {
    return allowance === undefined ? read : { ...envelope, ordinaryUsageAllowed: allowance };
  }
  const prior = readCodexAccountRateLimitRow(envelope);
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

function mergeCodexAccountDisplayMetadata(current: JsonValue, read: JsonValue): JsonValue {
  const prior = readCodexAccountRateLimitRow(current);
  const fresh = readCodexAccountRateLimitRow(read);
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

function readCodexAccountRateLimitRow(value: JsonValue): JsonObject | undefined {
  return collectCodexRateLimitRows(value).find(isCodexLimitSnapshot);
}

function asCodexRateLimitEnvelope(value: JsonValue | undefined): JsonObject | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  if (!isRateLimitSnapshot(value)) {
    return value;
  }
  const allowance = readOrdinaryUsageAllowed(value);
  return {
    rateLimits: value,
    ...(allowance === undefined ? {} : { ordinaryUsageAllowed: allowance }),
  };
}

function readObjectField(value: JsonObject | undefined, key: string): JsonObject | undefined {
  return value && isJsonObject(value[key]) ? value[key] : undefined;
}
