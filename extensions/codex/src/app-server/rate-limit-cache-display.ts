import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
import {
  collectCodexRateLimitRows,
  isCodexLimitSnapshot,
  isDisplayableRateLimitWindow,
  isRateLimitSnapshot,
  LIMIT_WINDOW_KEYS,
  type LimitWindowKey,
  readCodexAccountSnapshot,
  readOrdinaryUsageAllowed,
  resolveCodexRateLimitId,
} from "./rate-limits.js";

const SPARSE_ACCOUNT_METADATA_KEYS = ["credits", "individualLimit", "planType"] as const;
type DisplayField = { value: JsonValue; order: number };
type AccountDisplayDetails = Partial<
  Record<(typeof SPARSE_ACCOUNT_METADATA_KEYS)[number], DisplayField>
>;
type IndependentDisplayField = DisplayField & { observedAt: number };
type AccountDisplayWindows = Partial<Record<LimitWindowKey, IndependentDisplayField>>;
type IndependentDisplayFields = ReadonlyMap<string, IndependentDisplayField>;
const RESERVE_GUIDANCE_FIELDS = ["primary", "secondary", "rateLimitReachedType"] as const;

export type CodexUsageDisplay = {
  value?: JsonValue;
  updatedAtMs: number;
  ordinaryUpdatedAtMs?: number;
  accountDisplayOrder?: number;
  accountDisplayWindows?: AccountDisplayWindows;
  accountAllowanceOrder?: number;
  accountDisplayDetails?: AccountDisplayDetails;
  reserveDisplayOrder?: number;
  reserveDisplayClears?: ReadonlyMap<string, number>;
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
  const fresh = readFreshOrdinaryDisplay(
    state,
    maxAgeMs,
    view === "retry-guidance" ? "ordinary-meters" : undefined,
  );
  if (view === "saved-account") {
    return fresh;
  }
  const reserve = state?.independentDisplayRows?.get("gpt-reserve");
  if (!reserve || maxAgeMs <= 0) {
    return fresh;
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
  if (fresh !== undefined) {
    const reserveRow = projectIndependentRow(reserve);
    for (const key of RESERVE_GUIDANCE_FIELDS) {
      delete reserveRow[key];
    }
    return mergeRateLimitUpdate(fresh, { ...reserveRow, ...projected }, "gpt-reserve", false);
  }
  return Object.keys(projected).length
    ? { rateLimits: { limitId: "gpt-reserve", ...projected } }
    : undefined;
}

function readFreshOrdinaryDisplay(
  state: CodexUsageDisplay | undefined,
  maxAgeMs: number,
  view?: "ordinary-meters",
): JsonValue | undefined {
  const primaryAt = state?.accountDisplayWindows?.primary?.observedAt;
  const secondaryAt = state?.accountDisplayWindows?.secondary?.observedAt;
  if (
    state &&
    maxAgeMs > 0 &&
    primaryAt !== undefined &&
    secondaryAt !== undefined &&
    Math.abs(primaryAt - secondaryAt) >= maxAgeMs
  ) {
    // A partial sample received after its sibling expired starts a new view.
    // Merely querying after the earlier deadline still expires the old view.
    const newerAt = Math.max(primaryAt, secondaryAt);
    if (Date.now() - newerAt >= maxAgeMs) {
      return undefined;
    }
    const expired = primaryAt < secondaryAt ? "primary" : "secondary";
    const row = readCodexAccountRateLimitRow(state.value);
    if (row) {
      return mergeRateLimitUpdate(state.value, { ...row, [expired]: null }, "codex", false);
    }
  }
  return readFreshCodexUsage(state, maxAgeMs, view)?.value;
}

export function projectCodexAccountReadDisplay(
  current: CodexUsageDisplay | undefined,
  reply: JsonValue | undefined,
  {
    order,
    receivedAt,
    discardMeters,
    spendControlReached,
  }: { order: number; receivedAt: number; discardMeters: boolean; spendControlReached?: boolean },
): CodexUsageDisplay {
  const { value, updatedAtMs = receivedAt, accountDisplayOrder = 0 } = current ?? {};
  const previousDetails = current?.accountDisplayDetails;
  const previousWindows = current?.accountDisplayWindows;
  const allowanceOrder = current?.accountAllowanceOrder ?? 0;
  if (reply === undefined) {
    return {
      value,
      updatedAtMs,
      accountDisplayOrder,
      accountDisplayWindows: previousWindows,
      accountAllowanceOrder: current?.accountAllowanceOrder,
      accountDisplayDetails: previousDetails,
      ordinaryUpdatedAtMs: current?.ordinaryUpdatedAtMs,
      reserveDisplayOrder: current?.reserveDisplayOrder,
      reserveDisplayClears: current?.reserveDisplayClears,
      independentDisplayRows: current?.independentDisplayRows,
    };
  }
  const replyRows = collectCodexRateLimitRows(reply);
  const account = replyRows.find(isCodexLimitSnapshot);
  const ordinary = readCodexAccountSnapshot(reply);
  const allowance = readOrdinaryUsageAllowed(reply);
  const keys = LIMIT_WINDOW_KEYS.filter((key) => isDisplayableRateLimitWindow(ordinary?.[key]));
  const completeRead = keys.length === LIMIT_WINDOW_KEYS.length;
  const meterlessUpdate = keys.length === 0;
  const keepOrdinary = discardMeters || (meterlessUpdate && value !== undefined);
  const latestOrder = Math.max(accountDisplayOrder, allowanceOrder);
  const keepPriorRows = keepOrdinary || order < latestOrder;
  let measured = keepPriorRows ? value : reply;
  // A partial read can amend either display window without satisfying the
  // separate, stricter rules for settling ordinary account quota.
  const accountDisplayWindows =
    account && !discardMeters
      ? rememberAccountDisplayWindows(previousWindows, account, keys, order, receivedAt)
      : previousWindows;
  const accountDisplayDetails =
    account && !discardMeters
      ? rememberAccountDisplayDetails(previousDetails, account, order, completeRead)
      : previousDetails;
  // A plan-only reply does not date the retained balance, and neither field
  // dates the measured windows.
  const adoptsAccess =
    !discardMeters &&
    order >= latestOrder &&
    (typeof allowance === "boolean" || Boolean(ordinary?.rateLimitReachedType));
  const retainedRefusal = keepOrdinary && adoptsAccess ? ordinary?.rateLimitReachedType : undefined;
  if (account) {
    const row = readCodexAccountRateLimitRow(measured);
    let summary =
      !keepOrdinary || accountDisplayDetails !== previousDetails
        ? applyAccountDisplayDetails(row, accountDisplayDetails)
        : undefined;
    if (spendControlReached !== undefined && spendControlReached !== row?.spendControlReached) {
      summary = { ...(summary ?? row), spendControlReached };
    }
    if (retainedRefusal && retainedRefusal !== row?.rateLimitReachedType) {
      summary = { ...(summary ?? row), rateLimitReachedType: retainedRefusal };
    }
    for (const key of LIMIT_WINDOW_KEYS) {
      const window = accountDisplayWindows?.[key];
      if (window && window.value !== row?.[key]) {
        (summary ??= { ...row })[key] = window.value;
      }
    }
    if (summary) {
      measured = mergeRateLimitUpdate(measured, summary, "codex", false, accountDisplayDetails);
    }
  }
  const measuredAllowance = readOrdinaryUsageAllowed(measured);
  const displayAllowance =
    keepOrdinary && adoptsAccess
      ? allowance
      : order < allowanceOrder
        ? readOrdinaryUsageAllowed(value)
        : measuredAllowance;
  if (displayAllowance !== measuredAllowance) {
    // An access decision is not a new measurement of either window.
    const envelope = { ...asCodexRateLimitEnvelope(measured) };
    if (displayAllowance === undefined) {
      delete envelope.ordinaryUsageAllowed;
    } else {
      envelope.ordinaryUsageAllowed = displayAllowance;
    }
    measured = envelope;
  }
  const priorRows = current?.independentDisplayRows;
  const independentRows = new Map(keepPriorRows ? priorRows : undefined);
  // Order Reserve omissions independently of ordinary access. Neither display
  // omissions nor notice clears erase the retained retry measurements.
  const priorReserveDisplayOrder = current?.reserveDisplayOrder ?? 0;
  const replaceReserveDisplay = completeRead && order > priorReserveDisplayOrder;
  const reserveDisplayOrder = replaceReserveDisplay ? order : priorReserveDisplayOrder;
  const reserveDisplayClears = current?.reserveDisplayClears;
  let updatedIndependent = false;
  for (const row of replyRows) {
    const id = resolveCodexRateLimitId(row);
    if (id === "codex") {
      continue;
    }
    const prior = priorRows?.get(id);
    const fields = rememberIndependentDisplayFields(prior, row, order, receivedAt);
    independentRows.set(id, fields);
    if (id === "gpt-reserve") {
      continue;
    }
    if (keepPriorRows ? fields !== prior : prior !== undefined) {
      measured = mergeRateLimitUpdate(measured, projectIndependentRow(fields), id, false);
      updatedIndependent = true;
    }
  }
  if (!keepPriorRows && priorRows) {
    for (const [id, fields] of priorRows) {
      if (
        !independentRows.has(id) &&
        Array.from(fields.values()).some((field) => field.order > order)
      ) {
        if (id !== "gpt-reserve") {
          measured = mergeRateLimitUpdate(measured, projectIndependentRow(fields), id, false);
        }
        independentRows.set(id, fields);
      }
    }
  }
  const priorReserve = priorRows?.get("gpt-reserve");
  const reserve = independentRows.get("gpt-reserve");
  if (replaceReserveDisplay || (reserve && (!keepPriorRows || reserve !== priorReserve))) {
    const row =
      reserve && projectIndependentRow(reserve, reserveDisplayOrder, reserveDisplayClears);
    const next =
      row && Object.keys(row).some((key) => key !== "limitId" && key !== "limitName")
        ? mergeRateLimitUpdate(measured, row, "gpt-reserve", false)
        : withoutReserveDisplay(measured);
    updatedIndependent ||= next !== measured;
    measured = next;
  }
  if (!reserve && priorReserve) {
    // The saved view can omit the whole row without retiring fresh retry evidence.
    independentRows.set("gpt-reserve", priorReserve);
  }
  const meterUpdatedAt =
    accountDisplayWindows &&
    Math.min(...Object.values(accountDisplayWindows).map((window) => window.observedAt));
  const metersChanged = accountDisplayWindows !== previousWindows;
  return {
    value: measured,
    // Independent meters never redate retained ordinary meters on account
    // reads. Notices keep their own policy.
    updatedAtMs: metersChanged
      ? (meterUpdatedAt ?? receivedAt)
      : !keepPriorRows || (updatedIndependent && current?.ordinaryUpdatedAtMs === undefined)
        ? receivedAt
        : updatedAtMs,
    ordinaryUpdatedAtMs:
      meterUpdatedAt ?? (keepPriorRows ? current?.ordinaryUpdatedAtMs : receivedAt),
    accountAllowanceOrder: adoptsAccess ? order : current?.accountAllowanceOrder,
    accountDisplayOrder:
      !keepOrdinary && !meterlessUpdate && account
        ? Math.max(accountDisplayOrder, order)
        : accountDisplayOrder,
    accountDisplayDetails,
    accountDisplayWindows,
    reserveDisplayOrder,
    reserveDisplayClears,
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
  const accountDisplayDetails = rememberAccountDisplayDetails(
    current?.accountDisplayDetails,
    row,
    observation.order,
  );
  return {
    value: mergeRateLimitUpdate(
      current?.value,
      applyAccountDisplayDetails(row, accountDisplayDetails) ?? row,
      "codex",
      true,
      accountDisplayDetails,
    ),
    updatedAtMs: observation.observedAt,
    ordinaryUpdatedAtMs: observation.observedAt,
    accountDisplayOrder: observation.order,
    accountDisplayWindows: readAccountDisplayWindows(
      row,
      observation.order,
      observation.observedAt,
    ),
    accountAllowanceOrder: current?.accountAllowanceOrder,
    accountDisplayDetails,
    reserveDisplayOrder: current?.reserveDisplayOrder,
    reserveDisplayClears: current?.reserveDisplayClears,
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
  let reserveDisplayClears = current?.reserveDisplayClears;
  if (limitId === "gpt-reserve") {
    for (const key of LIMIT_WINDOW_KEYS) {
      if (update[key] === null) {
        reserveDisplayClears = new Map(reserveDisplayClears).set(key, order);
      }
    }
  }
  const accountDisplayDetails = isAccount
    ? rememberAccountDisplayDetails(current?.accountDisplayDetails, update, order)
    : current?.accountDisplayDetails;
  return {
    value: mergeRateLimitUpdate(
      current?.value,
      update,
      limitId,
      ordinaryObservation,
      isAccount ? accountDisplayDetails : undefined,
    ),
    updatedAtMs: observedAt,
    ordinaryUpdatedAtMs: isAccount ? observedAt : current?.ordinaryUpdatedAtMs,
    accountDisplayOrder: isAccount ? order : current?.accountDisplayOrder,
    accountDisplayWindows: isAccount
      ? readAccountDisplayWindows(update, order, observedAt)
      : current?.accountDisplayWindows,
    accountAllowanceOrder: current?.accountAllowanceOrder,
    accountDisplayDetails,
    reserveDisplayOrder: current?.reserveDisplayOrder,
    reserveDisplayClears,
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

function projectIndependentRow(
  fields: IndependentDisplayFields,
  minimumOrder = 0,
  clearedAt?: ReadonlyMap<string, number>,
): JsonObject {
  return Object.fromEntries(
    Array.from(fields).flatMap(([key, field]) =>
      field.order < Math.max(minimumOrder, clearedAt?.get(key) ?? 0) ? [] : [[key, field.value]],
    ),
  );
}

function withoutReserveDisplay(value: JsonValue | undefined): JsonValue | undefined {
  const envelope = asCodexRateLimitEnvelope(value);
  if (!envelope) {
    return value;
  }
  const primary = readObjectField(envelope, "rateLimits");
  const keyed = readObjectField(envelope, "rateLimitsByLimitId");
  const reserveKeys = keyed
    ? Object.keys(keyed).filter((key) => {
        const row = readObjectField(keyed, key);
        return row && resolveCodexRateLimitId(row, key) === "gpt-reserve";
      })
    : [];
  const reservePrimary = primary && resolveCodexRateLimitId(primary) === "gpt-reserve";
  if (!reservePrimary && reserveKeys.length === 0) {
    return value;
  }
  const display = { ...envelope };
  if (reservePrimary) {
    delete display.rateLimits;
  }
  if (reserveKeys.length > 0) {
    const remaining = { ...keyed };
    for (const key of reserveKeys) {
      delete remaining[key];
    }
    display.rateLimitsByLimitId = remaining;
  }
  return display;
}

function mergeRateLimitUpdate(
  current: JsonValue | undefined,
  update: JsonObject,
  limitId: string,
  ordinaryObservation: boolean,
  orderedAccountDetails?: AccountDisplayDetails,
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
    if (merged[key] == null && previous != null && orderedAccountDetails?.[key]?.value !== null) {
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

function readAccountDisplayWindows(row: JsonObject, order: number, observedAt: number) {
  const parsed = readCodexAccountSnapshot(row);
  return rememberAccountDisplayWindows(
    undefined,
    row,
    LIMIT_WINDOW_KEYS.filter((key) => isDisplayableRateLimitWindow(parsed?.[key])),
    order,
    observedAt,
  );
}

function rememberAccountDisplayWindows(
  current: AccountDisplayWindows | undefined,
  row: JsonObject,
  keys: readonly LimitWindowKey[],
  order: number,
  observedAt: number,
) {
  let next: AccountDisplayWindows | undefined;
  for (const key of keys) {
    const value = row[key];
    if (value !== undefined && order > (current?.[key]?.order ?? 0)) {
      (next ??= { ...current })[key] = { value, order, observedAt };
    }
  }
  return next ?? current;
}

function rememberAccountDisplayDetails(
  current: AccountDisplayDetails | undefined,
  row: JsonObject,
  order: number,
  replaceMissing = false,
) {
  let details: AccountDisplayDetails | undefined;
  for (const key of SPARSE_ACCOUNT_METADATA_KEYS) {
    const prior = current?.[key];
    const value = row[key];
    if (
      order <= (prior?.order ?? 0) ||
      (value == null && (!replaceMissing || (value === undefined && !prior)))
    ) {
      continue;
    }
    // A complete read can clear a field. Retain that observation's order so
    // an older in-flight read cannot restore it. Sparse replies don't clear.
    (details ??= { ...current })[key] = { value: value ?? null, order };
  }
  return details ?? current;
}

function applyAccountDisplayDetails(
  row: JsonObject | undefined,
  details: AccountDisplayDetails | undefined,
) {
  let summary: JsonObject | undefined;
  for (const key of SPARSE_ACCOUNT_METADATA_KEYS) {
    const detail = details?.[key];
    if (detail && detail.value !== row?.[key]) {
      (summary ??= { ...row })[key] = detail.value;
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
