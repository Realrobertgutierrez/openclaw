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
type DisplayField = { value: JsonValue; order: number };
type AccountMetadata = Partial<Record<(typeof SPARSE_ACCOUNT_METADATA_KEYS)[number], DisplayField>>;
type IndependentDisplayField = DisplayField & { observedAt: number };
type IndependentDisplayFields = ReadonlyMap<string, IndependentDisplayField>;
const RESERVE_GUIDANCE_FIELDS = ["primary", "secondary", "rateLimitReachedType"] as const;

export type CodexUsageDisplay = {
  value?: JsonValue;
  updatedAtMs: number;
  ordinaryUpdatedAtMs?: number;
  accountDisplayOrder?: number;
  independentDisplayRows?: ReadonlyMap<string, IndependentDisplayFields>;
  accountMetadata?: AccountMetadata;
  accountMetadataUpdatedAtMs?: number;
};

/** Only the selected-account display can show last-known meters alongside fresh metadata. */
export function readFreshCodexUsage<T extends CodexUsageDisplay>(
  state: T | undefined,
  maxAgeMs: number,
  view?: "account-usage" | "ordinary-meters",
): T | undefined {
  if (!state || maxAgeMs <= 0) {
    return undefined;
  }
  const updatedAt =
    view === "account-usage"
      ? Math.max(state.updatedAtMs, state.accountMetadataUpdatedAtMs ?? 0)
      : view === "ordinary-meters"
        ? (state.ordinaryUpdatedAtMs ?? state.updatedAtMs)
        : state.updatedAtMs;
  return Date.now() - updatedAt < maxAgeMs ? state : undefined;
}

export function readFreshCodexRetryGuidance(
  state: CodexUsageDisplay | undefined,
  maxAgeMs: number,
): JsonValue | undefined {
  const ordinary = readFreshCodexUsage(state, maxAgeMs, "ordinary-meters");
  const reserve = state?.independentDisplayRows?.get("gpt-reserve");
  if (!reserve || maxAgeMs <= 0) {
    return ordinary?.value;
  }
  const cutoff = Date.now() - maxAgeMs;
  const projected: JsonObject = {};
  let stale = false;
  for (const key of RESERVE_GUIDANCE_FIELDS) {
    const field = reserve.get(key);
    if (field?.value != null) {
      if (field.observedAt > cutoff) {
        projected[key] = field.value;
      } else {
        stale = true;
      }
    }
  }
  if (ordinary) {
    if (!stale) {
      return ordinary.value;
    }
    const reserveRow = projectIndependentRow(reserve);
    for (const key of RESERVE_GUIDANCE_FIELDS) {
      delete reserveRow[key];
    }
    return mergeRateLimitUpdate(
      ordinary.value,
      { ...reserveRow, ...projected },
      "gpt-reserve",
      false,
    );
  }
  return Object.keys(projected).length
    ? { rateLimits: { limitId: "gpt-reserve", ...projected } }
    : undefined;
}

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
      ordinaryUpdatedAtMs: current?.ordinaryUpdatedAtMs,
      independentDisplayRows: current?.independentDisplayRows,
      accountMetadata: current?.accountMetadata,
      accountMetadataUpdatedAtMs: current?.accountMetadataUpdatedAtMs,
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
  const priorRows = current?.independentDisplayRows;
  const independentRows = new Map(keepOrdinary ? priorRows : undefined);
  let updatedIndependent = false;
  for (const row of replyRows) {
    const id = resolveCodexRateLimitId(row);
    if (id === "codex") {
      continue;
    }
    const prior = priorRows?.get(id);
    const fields = rememberIndependentDisplayFields(prior, row, order, receivedAt);
    independentRows.set(id, fields);
    if (keepOrdinary ? fields !== prior : prior !== undefined) {
      measured = mergeRateLimitUpdate(measured, projectIndependentRow(fields), id, false);
      updatedIndependent = true;
    }
  }
  if (!keepOrdinary && priorRows) {
    for (const [id, fields] of priorRows) {
      if (
        !independentRows.has(id) &&
        Array.from(fields.values()).some((field) => field.order > order)
      ) {
        measured = mergeRateLimitUpdate(measured, projectIndependentRow(fields), id, false);
        independentRows.set(id, fields);
      }
    }
  }
  return {
    value: applyAccountMetadata(measured, accountMetadata, keepOrdinary && account !== undefined),
    updatedAtMs: !keepOrdinary || updatedIndependent ? receivedAt : updatedAtMs,
    ordinaryUpdatedAtMs: keepOrdinary ? current?.ordinaryUpdatedAtMs : receivedAt,
    accountDisplayOrder:
      !keepOrdinary && account ? Math.max(accountDisplayOrder, order) : accountDisplayOrder,
    independentDisplayRows: independentRows.size ? independentRows : undefined,
    accountMetadata,
    accountMetadataUpdatedAtMs:
      accountMetadata !== current?.accountMetadata
        ? receivedAt
        : current?.accountMetadataUpdatedAtMs,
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
          accountMetadataUpdatedAtMs: observation.observedAt,
        };
  }
  return {
    value: applyAccountMetadata(
      mergeRateLimitUpdate(current?.value, row, "codex", true),
      accountMetadata,
    ),
    updatedAtMs: observation.observedAt,
    ordinaryUpdatedAtMs: observation.observedAt,
    accountDisplayOrder: observation.order,
    independentDisplayRows: current?.independentDisplayRows,
    accountMetadata,
    accountMetadataUpdatedAtMs:
      accountMetadata !== current?.accountMetadata
        ? observation.observedAt
        : current?.accountMetadataUpdatedAtMs,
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
  const priorRows = current?.independentDisplayRows;
  const independent = isAccount
    ? undefined
    : rememberIndependentDisplayFields(priorRows?.get(limitId), update, order, observedAt, true);
  return {
    value: mergeRateLimitUpdate(
      current?.value,
      independent
        ? projectIndependentRow(independent)
        : applyAccountMetadataToRow(update, accountMetadata),
      limitId,
      ordinaryObservation,
    ),
    updatedAtMs: observedAt,
    ordinaryUpdatedAtMs: isAccount ? observedAt : current?.ordinaryUpdatedAtMs,
    accountDisplayOrder: isAccount ? order : current?.accountDisplayOrder,
    independentDisplayRows: independent ? new Map(priorRows).set(limitId, independent) : priorRows,
    accountMetadata,
    accountMetadataUpdatedAtMs:
      accountMetadata !== current?.accountMetadata
        ? observedAt
        : current?.accountMetadataUpdatedAtMs,
  };
}

function rememberIndependentDisplayFields(
  current: IndependentDisplayFields | undefined,
  row: JsonObject,
  order: number,
  observedAt: number,
  sparseNotice = false,
): IndependentDisplayFields {
  let next: Map<string, IndependentDisplayField> | undefined;
  for (const [key, value] of Object.entries(row)) {
    // A nullable notification window is not a new meter. An account read can
    // explicitly retire one; older evidence cannot revive a retired window.
    if (
      value === undefined ||
      (value === null &&
        (SPARSE_ACCOUNT_METADATA_KEYS.some((field) => field === key) ||
          (sparseNotice && (key === "primary" || key === "secondary")))) ||
      order <= (current?.get(key)?.order ?? 0)
    ) {
      continue;
    }
    (next ??= new Map(current)).set(key, { value, order, observedAt });
  }
  return next ?? current ?? new Map();
}

function projectIndependentRow(fields: IndependentDisplayFields): JsonObject {
  return Object.fromEntries(Array.from(fields, ([key, field]) => [key, field.value]));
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
