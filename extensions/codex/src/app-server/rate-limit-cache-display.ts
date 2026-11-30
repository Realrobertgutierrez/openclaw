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
type IndependentDisplayField = DisplayField & { observedAt: number };
type IndependentDisplayFields = ReadonlyMap<string, IndependentDisplayField>;
const RESERVE_GUIDANCE_FIELDS = ["primary", "secondary", "rateLimitReachedType"] as const;

export type CodexUsageDisplay = {
  value?: JsonValue;
  updatedAtMs: number;
  ordinaryUpdatedAtMs?: number;
  accountDisplayOrder?: number;
  meterlessAccountDisplayOrder?: number;
  independentDisplayRows?: ReadonlyMap<string, IndependentDisplayFields>;
};

export function readFreshCodexUsage<T extends CodexUsageDisplay>(
  state: T | undefined,
  maxAgeMs: number,
  view?: "ordinary-meters",
): T | undefined {
  if (!state || maxAgeMs <= 0) {
    return undefined;
  }
  const updatedAt =
    view === "ordinary-meters"
      ? (state.ordinaryUpdatedAtMs ?? state.updatedAtMs)
      : state.updatedAtMs;
  return Date.now() - updatedAt < maxAgeMs ? state : undefined;
}

export function readFreshCodexRateLimitDisplay(
  state: CodexUsageDisplay | undefined,
  maxAgeMs: number,
  view: "retry-guidance" | "saved-account",
): JsonValue | undefined {
  if (view === "saved-account") {
    return readFreshCodexUsage(state, maxAgeMs)?.value;
  }
  const fresh = readFreshCodexUsage(state, maxAgeMs, "ordinary-meters");
  const reserve = state?.independentDisplayRows?.get("gpt-reserve");
  if (!reserve || maxAgeMs <= 0) {
    return fresh?.value;
  }
  const cutoff = Date.now() - maxAgeMs;
  const projected: JsonObject = {};
  for (const key of RESERVE_GUIDANCE_FIELDS) {
    const field = reserve.get(key);
    if (field?.value != null) {
      if (field.observedAt > cutoff) {
        projected[key] = field.value;
      }
    }
  }
  if (fresh) {
    const reserveRow = projectIndependentRow(reserve);
    for (const key of RESERVE_GUIDANCE_FIELDS) {
      delete reserveRow[key];
    }
    return mergeRateLimitUpdate(fresh.value, { ...reserveRow, ...projected }, "gpt-reserve", false);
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
  let meterlessAccountDisplayOrder = current?.meterlessAccountDisplayOrder;
  if (reply === undefined) {
    return {
      value,
      updatedAtMs,
      accountDisplayOrder,
      meterlessAccountDisplayOrder,
      ordinaryUpdatedAtMs: current?.ordinaryUpdatedAtMs,
      independentDisplayRows: current?.independentDisplayRows,
    };
  }
  const replyRows = collectCodexRateLimitRows(reply);
  const account = replyRows.find(isCodexLimitSnapshot);
  const ordinary = collectCodexRateLimitSnapshots(reply).find(isCodexLimitSnapshot);
  const meterlessAllowance =
    readOrdinaryUsageAllowed(reply) === true &&
    (!ordinary ||
      (!snapshotHasDisplayableData(ordinary) && ordinary.spendControlReached === undefined));
  const keepOrdinary = discardMeters || (meterlessAllowance && value !== undefined);
  let measured = keepOrdinary
    ? value
    : newer === undefined
      ? reply
      : mergeAccountReadForDisplay(reply, newer);
  const accountDetailsOrder = Math.max(accountDisplayOrder, meterlessAccountDisplayOrder ?? 0);
  const acceptMeterlessDetails =
    meterlessAllowance && !discardMeters && order >= accountDetailsOrder;
  // A meterless allowance can replace summary fields without replacing meter
  // evidence. A delayed measured reply can still contribute its windows.
  if (account) {
    const details = acceptMeterlessDetails
      ? account
      : !keepOrdinary && order < accountDetailsOrder
        ? readCodexAccountRateLimitRow(value)
        : undefined;
    const summary =
      details && copyAccountDisplayDetails(readCodexAccountRateLimitRow(measured), details);
    if (summary) {
      measured = mergeRateLimitUpdate(measured, summary, "codex", false);
      if (acceptMeterlessDetails) {
        meterlessAccountDisplayOrder = order;
      }
    }
  }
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
    value: measured,
    updatedAtMs: !keepOrdinary || updatedIndependent ? receivedAt : updatedAtMs,
    ordinaryUpdatedAtMs: keepOrdinary ? current?.ordinaryUpdatedAtMs : receivedAt,
    accountDisplayOrder:
      !keepOrdinary && !meterlessAllowance && account
        ? Math.max(accountDisplayOrder, order)
        : accountDisplayOrder,
    meterlessAccountDisplayOrder,
    independentDisplayRows: independentRows.size ? independentRows : undefined,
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
  if (current && (current.accountDisplayOrder ?? 0) >= observation.order) {
    return undefined;
  }
  const details =
    observation.order < (current?.meterlessAccountDisplayOrder ?? 0)
      ? readCodexAccountRateLimitRow(current?.value)
      : undefined;
  return {
    value: mergeRateLimitUpdate(
      current?.value,
      (details && copyAccountDisplayDetails(row, details)) ?? row,
      "codex",
      true,
    ),
    updatedAtMs: observation.observedAt,
    ordinaryUpdatedAtMs: observation.observedAt,
    accountDisplayOrder: observation.order,
    meterlessAccountDisplayOrder: current?.meterlessAccountDisplayOrder,
    independentDisplayRows: current?.independentDisplayRows,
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
  const priorRows = current?.independentDisplayRows;
  const independent = isAccount
    ? undefined
    : rememberIndependentDisplayFields(priorRows?.get(limitId), update, order, observedAt, true);
  return {
    value: mergeRateLimitUpdate(current?.value, update, limitId, ordinaryObservation),
    updatedAtMs: observedAt,
    ordinaryUpdatedAtMs: isAccount ? observedAt : current?.ordinaryUpdatedAtMs,
    accountDisplayOrder: isAccount ? order : current?.accountDisplayOrder,
    meterlessAccountDisplayOrder: current?.meterlessAccountDisplayOrder,
    independentDisplayRows: independent ? new Map(priorRows).set(limitId, independent) : priorRows,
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

function copyAccountDisplayDetails(row: JsonObject | undefined, details: JsonObject) {
  let summary: JsonObject | undefined;
  for (const key of SPARSE_ACCOUNT_METADATA_KEYS) {
    if (details[key] != null) {
      (summary ??= { ...row })[key] = details[key];
    }
  }
  return summary;
}

function readCodexAccountRateLimitRow(value: JsonValue | undefined): JsonObject | undefined {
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
