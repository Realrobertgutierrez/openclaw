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
type AccountMetadata = Partial<
  Record<(typeof SPARSE_ACCOUNT_METADATA_KEYS)[number], { value: JsonValue; order: number }>
>;

export type CodexUsageDisplay = {
  value?: JsonValue;
  updatedAtMs: number;
  accountDisplayOrder?: number;
  accountMetadata?: AccountMetadata;
};

export function projectCodexAccountReadDisplay(
  current: CodexUsageDisplay | undefined,
  reply: JsonValue | undefined,
  {
    order,
    receivedAt,
    discardMeters,
  }: { order: number; receivedAt: number; discardMeters: boolean },
  newer?: { value: JsonValue; reserve?: JsonObject },
): CodexUsageDisplay {
  const { value, updatedAtMs = receivedAt, accountDisplayOrder = 0 } = current ?? {};
  if (reply === undefined) {
    return { value, updatedAtMs, accountDisplayOrder, accountMetadata: current?.accountMetadata };
  }
  const row = readCodexAccountRateLimitRow(reply);
  const accountMetadata = rememberAccountMetadata(current?.accountMetadata, row, order);
  if (
    discardMeters ||
    (value !== undefined &&
      readOrdinaryUsageAllowed(reply) === true &&
      collectCodexRateLimitSnapshots(reply).every(
        (snapshot) =>
          !snapshotHasDisplayableData(snapshot) && snapshot.spendControlReached === undefined,
      ))
  ) {
    // A stale or meterless reply can supply metadata without replacing or redating meters.
    return {
      value: applyAccountMetadata(value, accountMetadata, row !== undefined),
      updatedAtMs,
      accountDisplayOrder,
      accountMetadata,
    };
  }
  const measured = newer ? mergeAccountReadForDisplay(reply, newer.value, newer.reserve) : reply;
  return {
    value: applyAccountMetadata(measured, accountMetadata),
    updatedAtMs: receivedAt,
    accountDisplayOrder: row ? Math.max(accountDisplayOrder, order) : accountDisplayOrder,
    accountMetadata,
  };
}

export function projectCodexInlineAccountDisplay(
  current: CodexUsageDisplay | undefined,
  observation: { value: JsonValue; order: number; observedAt: number },
): CodexUsageDisplay | undefined {
  const row = readCodexAccountRateLimitRow(observation.value);
  if (!row) {
    return undefined;
  }
  const accountMetadata = rememberAccountMetadata(current?.accountMetadata, row, observation.order);
  if (current && (current.accountDisplayOrder ?? 0) >= observation.order) {
    return accountMetadata === current.accountMetadata
      ? undefined
      : {
          ...current,
          value: applyAccountMetadata(current.value, accountMetadata),
          accountMetadata,
        };
  }
  return {
    value: applyAccountMetadata(
      mergeRateLimitUpdate(current?.value, row, "codex", true),
      accountMetadata,
    ),
    updatedAtMs: observation.observedAt,
    accountDisplayOrder: observation.order,
    accountMetadata,
  };
}

export function projectNoticeDisplay(
  current: CodexUsageDisplay | undefined,
  update: JsonObject,
  limitId: string,
  ordinaryObservation: boolean,
  { order, observedAt }: { order: number; observedAt: number },
): CodexUsageDisplay {
  const isAccount = limitId === "codex";
  const accountMetadata = rememberAccountMetadata(
    current?.accountMetadata,
    isAccount ? update : undefined,
    order,
  );
  return {
    value: mergeRateLimitUpdate(
      current?.value,
      isAccount ? applyAccountMetadataToRow(update, accountMetadata) : update,
      limitId,
      ordinaryObservation,
    ),
    updatedAtMs: observedAt,
    accountDisplayOrder: isAccount ? order : current?.accountDisplayOrder,
    accountMetadata,
  };
}

function mergeRateLimitUpdate(
  current: JsonValue | undefined,
  update: JsonObject,
  limitId: string,
  ordinaryObservation: boolean,
): JsonObject {
  const currentEnvelope = asCodexRateLimitEnvelope(current);
  const currentPrimary = readObjectField(currentEnvelope, "rateLimits");
  let currentByLimitId = readObjectField(currentEnvelope, "rateLimitsByLimitId");
  const codexKey = readObjectField(currentByLimitId, "codex");
  if (currentByLimitId && codexKey && resolveCodexRateLimitId(codexKey) === "gpt-reserve") {
    // The server can put a name-only Reserve row under the ordinary key.
    currentByLimitId = { ...currentByLimitId };
    currentByLimitId["gpt-reserve"] ??= codexKey;
    delete currentByLimitId.codex;
  }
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

function rememberAccountMetadata(
  current: AccountMetadata | undefined,
  row: JsonObject | undefined,
  order: number,
): AccountMetadata | undefined {
  // Only a field present in the raw observation gets that observation's order.
  let next: AccountMetadata | undefined;
  for (const key of SPARSE_ACCOUNT_METADATA_KEYS) {
    const value = row?.[key];
    if (value != null && order > (current?.[key]?.order ?? 0)) {
      (next ??= { ...current })[key] = { value, order };
    }
  }
  return next ?? current;
}

function applyAccountMetadata(
  value: JsonValue | undefined,
  metadata: AccountMetadata | undefined,
  addAccountRow = false,
): JsonValue | undefined {
  if (!metadata || value === undefined) {
    return value;
  }
  const row = readCodexAccountRateLimitRow(value) ?? (addAccountRow ? {} : undefined);
  if (!row) {
    return value;
  }
  const update = applyAccountMetadataToRow(row, metadata);
  return update === row ? value : mergeRateLimitUpdate(value, update, "codex", false);
}

function applyAccountMetadataToRow(
  row: JsonObject,
  metadata: AccountMetadata | undefined,
): JsonObject {
  let update: JsonObject | undefined;
  for (const key of SPARSE_ACCOUNT_METADATA_KEYS) {
    const latest = metadata?.[key];
    if (latest && latest.value !== row[key]) {
      (update ??= { ...row })[key] = latest.value;
    }
  }
  return update ?? row;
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
