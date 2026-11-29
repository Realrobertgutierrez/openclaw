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
  independentDisplayOrders?: ReadonlyMap<string, number>;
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
  newer?: JsonValue,
): CodexUsageDisplay {
  const { value, updatedAtMs = receivedAt, accountDisplayOrder = 0 } = current ?? {};
  if (reply === undefined) {
    return {
      value,
      updatedAtMs,
      accountDisplayOrder,
      independentDisplayOrders: current?.independentDisplayOrders,
      accountMetadata: current?.accountMetadata,
    };
  }
  const replyRows = collectCodexRateLimitRows(reply);
  const account = replyRows.find(isCodexLimitSnapshot);
  const accountMetadata = rememberAccountMetadata(current?.accountMetadata, account, order);
  const ordinary = collectCodexRateLimitSnapshots(reply).find(isCodexLimitSnapshot);
  const keepOrdinary =
    discardMeters ||
    (value !== undefined &&
      readOrdinaryUsageAllowed(reply) === true &&
      (!ordinary ||
        (!snapshotHasDisplayableData(ordinary) && ordinary.spendControlReached === undefined)));
  let measured = keepOrdinary
    ? value
    : newer === undefined
      ? reply
      : mergeAccountReadForDisplay(reply, newer);
  const priorOrders = current?.independentDisplayOrders;
  const orders = new Map(keepOrdinary ? priorOrders : undefined);
  if (!keepOrdinary) {
    for (const row of replyRows) {
      const id = resolveCodexRateLimitId(row);
      if (id !== "codex") {
        orders.set(id, order);
      }
    }
  }
  // Rejecting ordinary capacity does not reject independent usage rows. For
  // those rows, an in-flight read and a notice compete only within their ID.
  let updatedIndependent = false;
  for (const row of keepOrdinary ? replyRows : collectCodexRateLimitRows(value)) {
    const id = resolveCodexRateLimitId(row);
    const priorOrder = priorOrders?.get(id) ?? 0;
    if (id === "codex" || !(keepOrdinary ? order > priorOrder : priorOrder > order)) {
      continue;
    }
    measured = mergeRateLimitUpdate(measured, row, id, false);
    orders.set(id, keepOrdinary ? order : priorOrder);
    updatedIndependent = true;
  }
  return {
    value: applyAccountMetadata(measured, accountMetadata, keepOrdinary && account !== undefined),
    updatedAtMs: !keepOrdinary || updatedIndependent ? receivedAt : updatedAtMs,
    accountDisplayOrder:
      !keepOrdinary && account ? Math.max(accountDisplayOrder, order) : accountDisplayOrder,
    independentDisplayOrders: orders.size ? orders : undefined,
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
    independentDisplayOrders: current?.independentDisplayOrders,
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
    independentDisplayOrders: isAccount
      ? current?.independentDisplayOrders
      : new Map(current?.independentDisplayOrders).set(limitId, order),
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

function mergeAccountReadForDisplay(read: JsonValue, newer: JsonValue): JsonValue {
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
  const merged = mergeRateLimitUpdate(
    read,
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
