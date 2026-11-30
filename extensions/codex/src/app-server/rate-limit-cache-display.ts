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
  snapshotHasDisplayableMeters,
} from "./rate-limits.js";

const SPARSE_ACCOUNT_METADATA_KEYS = ["credits", "individualLimit", "planType"] as const;
type DisplayField = { value: JsonValue; order: number };
type AccountDisplayDetails = Partial<
  Record<(typeof SPARSE_ACCOUNT_METADATA_KEYS)[number], DisplayField>
>;
type IndependentDisplayField = DisplayField & { observedAt: number };
type IndependentDisplayFields = ReadonlyMap<string, IndependentDisplayField>;
const RESERVE_GUIDANCE_FIELDS = ["primary", "secondary", "rateLimitReachedType"] as const;

export type CodexUsageDisplay = {
  value?: JsonValue;
  updatedAtMs: number;
  ordinaryUpdatedAtMs?: number;
  accountDisplayOrder?: number;
  // Only windows filled by a late reply differ from accountDisplayOrder.
  mixedAccountWindowOrders?: Partial<Record<LimitWindowKey, number>>;
  accountAllowanceOrder?: number;
  accountDisplayDetails?: AccountDisplayDetails;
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
    spendControlReached,
  }: { order: number; receivedAt: number; discardMeters: boolean; spendControlReached?: boolean },
  newer?: { value: JsonValue; order: number },
): CodexUsageDisplay {
  const { value, updatedAtMs = receivedAt, accountDisplayOrder = 0 } = current ?? {};
  const previousDetails = current?.accountDisplayDetails;
  const allowanceOrder = current?.accountAllowanceOrder ?? 0;
  if (reply === undefined) {
    return {
      value,
      updatedAtMs,
      accountDisplayOrder,
      mixedAccountWindowOrders: current?.mixedAccountWindowOrders,
      accountAllowanceOrder: current?.accountAllowanceOrder,
      accountDisplayDetails: previousDetails,
      ordinaryUpdatedAtMs: current?.ordinaryUpdatedAtMs,
      independentDisplayRows: current?.independentDisplayRows,
    };
  }
  const replyRows = collectCodexRateLimitRows(reply);
  const account = replyRows.find(isCodexLimitSnapshot);
  const ordinary = readCodexAccountSnapshot(reply);
  const allowance = readOrdinaryUsageAllowed(reply);
  const meterlessUpdate = !snapshotHasDisplayableMeters(ordinary);
  const keepOrdinary = discardMeters || (meterlessUpdate && value !== undefined);
  // Turn coverage can reject a partial observation for quota settlement. The
  // display still keeps its newer windows and can fill the gaps independently.
  const mergeOlderWindows = !keepOrdinary && order < accountDisplayOrder;
  const priorOrdinary = mergeOlderWindows ? readCodexAccountSnapshot(value) : undefined;
  const retainMeterAge =
    keepOrdinary || (mergeOlderWindows && snapshotHasDisplayableMeters(priorOrdinary));
  const keepPriorRows = keepOrdinary || mergeOlderWindows;
  let mixedAccountWindowOrders = keepPriorRows ? current?.mixedAccountWindowOrders : undefined;
  let measured = keepPriorRows
    ? value
    : newer === undefined
      ? reply
      : mergeAccountReadForDisplay(reply, newer.value);
  const accountDisplayDetails =
    account && !discardMeters
      ? rememberAccountDisplayDetails(previousDetails, account, order, !meterlessUpdate && !newer)
      : previousDetails;
  // A plan-only reply does not date the retained balance, and neither field
  // dates the measured windows.
  const adoptsAccess =
    !discardMeters &&
    order >= Math.max(accountDisplayOrder, allowanceOrder, newer?.order ?? 0) &&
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
    if (mergeOlderWindows) {
      let acceptedOrders: typeof mixedAccountWindowOrders;
      for (const key of LIMIT_WINDOW_KEYS) {
        const previousOrder =
          mixedAccountWindowOrders?.[key] ??
          (isDisplayableRateLimitWindow(priorOrdinary?.[key]) ? accountDisplayOrder : 0);
        const window = account[key];
        if (
          window !== undefined &&
          order > previousOrder &&
          isDisplayableRateLimitWindow(ordinary?.[key])
        ) {
          (summary ??= { ...row })[key] = window;
          (acceptedOrders ??= { ...mixedAccountWindowOrders })[key] = order;
        }
      }
      mixedAccountWindowOrders = acceptedOrders ?? mixedAccountWindowOrders;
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
  let updatedIndependent = false;
  for (const row of replyRows) {
    const id = resolveCodexRateLimitId(row);
    if (id === "codex") {
      continue;
    }
    const prior = priorRows?.get(id);
    const fields = rememberIndependentDisplayFields(prior, row, order, receivedAt);
    independentRows.set(id, fields);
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
        measured = mergeRateLimitUpdate(measured, projectIndependentRow(fields), id, false);
        independentRows.set(id, fields);
      }
    }
  }
  return {
    value: measured,
    // Independent meters never redate retained ordinary meters on account
    // reads. Notices keep their own policy.
    updatedAtMs:
      !retainMeterAge || (updatedIndependent && current?.ordinaryUpdatedAtMs === undefined)
        ? receivedAt
        : updatedAtMs,
    ordinaryUpdatedAtMs: retainMeterAge ? current?.ordinaryUpdatedAtMs : receivedAt,
    accountAllowanceOrder: adoptsAccess ? order : current?.accountAllowanceOrder,
    accountDisplayOrder:
      !keepOrdinary && !meterlessUpdate && account
        ? Math.max(accountDisplayOrder, order)
        : accountDisplayOrder,
    accountDisplayDetails,
    mixedAccountWindowOrders,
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
    mixedAccountWindowOrders: undefined,
    accountAllowanceOrder: current?.accountAllowanceOrder,
    accountDisplayDetails,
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
    mixedAccountWindowOrders: isAccount ? undefined : current?.mixedAccountWindowOrders,
    accountAllowanceOrder: current?.accountAllowanceOrder,
    accountDisplayDetails,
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
