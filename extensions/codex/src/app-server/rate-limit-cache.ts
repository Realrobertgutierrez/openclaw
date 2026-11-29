/** Client-owned Codex app-server rate-limit snapshots. */
import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
import {
  confirmsCodexAccountCapacity,
  coversCodexAccountRateLimitWindows,
  isMeasuredRateLimitWindow,
  isUnresolvedCodexAccountExhaustion,
  isUntimedCodexRateLimitCause,
  type LimitWindowKey,
  readCodexAccountSnapshot,
  readCodexAccountWindows,
  readCodexReserveWindows,
  readOrdinaryUsageAllowed,
  resolveCodexAccountUsageLimitResetAtMs,
  resolveCodexRateLimitId,
} from "./rate-limits.js";

const DEFAULT_CODEX_RATE_LIMIT_CACHE_MAX_AGE_MS = 10 * 60_000;
const MAX_ACCOUNT_LOWER_BOUNDS = 16;
const SPARSE_ACCOUNT_METADATA_KEYS = ["credits", "individualLimit", "planType"] as const;

export type CodexRateLimitObservation = {
  value: JsonValue;
  observedAt: number;
  order: number;
  fromAccountRead?: true;
  completeAccountCoverage?: true;
  spendControlReached?: boolean;
  reportedSpendControlReached?: boolean;
  confirmedAccountCapacity?: true;
  minimumResetOnly?: true;
};
export type CodexTurnRateLimitCheckpoint = { order: number; requestedAt: number };

type AccountMeterEvidence = {
  order: number;
  value: JsonObject;
  healthy: boolean;
  exhausted?: { observation: CodexRateLimitObservation; resetAt: number };
};

type CodexRateLimitCacheState = {
  value?: JsonValue;
  updatedAtMs: number;
  accountObservation?: CodexRateLimitObservation;
  accountLowerBounds?: readonly {
    observation: CodexRateLimitObservation;
    resetAt: number;
  }[];
  accountMeters?: Partial<Record<LimitWindowKey, AccountMeterEvidence>>;
  reserveEvidence?: Partial<
    Record<LimitWindowKey | "rateLimitReachedType", { value: JsonValue; order: number }>
  >;
  spendControlReached?: boolean;
  spendControlOrder?: number;
  accountRefusalNoticeOrder?: number;
};

// The physical client has one notification observer even across same-build module copies.
const rateLimitsByClient = defineCodexBuildState(
  "openclaw.codexAppServerQuotaObservations",
  () => new WeakMap<CodexAppServerClient, CodexRateLimitCacheState>(),
)();
const observationOrder = defineCodexBuildState("openclaw.codexAppServerQuotaOrder", () => ({
  value: 0,
}))();

/** Order by dispatch or notification, including events in the same millisecond. */
export function captureCodexRateLimitCheckpoint(): CodexTurnRateLimitCheckpoint {
  return { order: ++observationOrder.value, requestedAt: Date.now() };
}

/** Remember explicit spending evidence without adopting the accompanying account meters. */
export function rememberCodexSpendControl(
  client: CodexAppServerClient,
  reached: boolean,
  checkpoint: CodexTurnRateLimitCheckpoint,
): boolean | undefined {
  const current = readRecentCodexRateLimitState(client);
  if ((current?.spendControlOrder ?? 0) > checkpoint.order) {
    return current?.spendControlReached;
  }
  rateLimitsByClient.set(client, {
    ...(current ?? { updatedAtMs: Date.now() }),
    spendControlReached: reached,
    spendControlOrder: checkpoint.order,
  });
  return reached;
}

function isOlderCapacity(value: JsonValue | undefined, order: number, noticeOrder = 0) {
  return noticeOrder > order && value !== undefined && confirmsCodexAccountCapacity(value, false);
}

/** Only account evidence gathered at or after this turn's start can settle its quota failure. */
export function selectCodexTurnAccountObservation(
  state: CodexRateLimitCacheState | undefined,
  checkpoint: CodexTurnRateLimitCheckpoint | undefined,
  initial?: JsonValue,
): CodexRateLimitObservation | undefined {
  if (!state || !checkpoint) {
    return undefined;
  }
  const now = Date.now();
  const correctedReference =
    initial === undefined
      ? undefined
      : reconcileCodexAccountObservation(state, {
          value: initial,
          observedAt: checkpoint.requestedAt,
          order: checkpoint.order,
        });
  const reference = correctedReference?.value ?? initial;
  const referenceReset =
    resolveCodexAccountUsageLimitResetAtMs(reference, now, false, "lower-bound") ?? 0;
  // An unresolved sibling does not invalidate a measured lower bound.
  const requiresCoverage =
    referenceReset > 0 ||
    (reference !== undefined && hasConclusiveCodexAccountWindows(reference, now));
  const usable = (candidate: CodexRateLimitObservation | undefined) =>
    candidate &&
    !isOlderCapacity(candidate.value, candidate.order, state.accountRefusalNoticeOrder) &&
    (!requiresCoverage ||
      isUntimedCodexAccountRead(candidate) ||
      coversCodexAccountRateLimitWindows(candidate.value, reference) ||
      (resolveCodexAccountUsageLimitResetAtMs(candidate.value, now, false, "lower-bound") ?? 0) >
        referenceReset)
      ? candidate
      : undefined;
  const cached = state.accountObservation;
  const measuredOrder = cached?.order ?? 0;
  const measured =
    measuredOrder > checkpoint.order && cached
      ? usable(reconcileCodexAccountObservation(state, cached) ?? cached)
      : undefined;
  // A full reply can still have been sampled before an in-flight observation.
  const newestMeters = Object.values(state.accountMeters ?? {}).filter(
    ({ order, exhausted }) =>
      exhausted &&
      order > checkpoint.order &&
      !(
        measured &&
        measuredOrder > order &&
        (isUntimedCodexAccountRead(measured) ||
          coversCodexAccountRateLimitWindows(measured.value, exhausted.observation.value))
      ),
  );
  let bound: NonNullable<CodexRateLimitCacheState["accountLowerBounds"]>[number] | undefined;
  for (const entry of state.accountLowerBounds ?? []) {
    if (entry.resetAt <= Math.max(now, bound?.resetAt ?? 0)) {
      break;
    }
    if (entry.observation.order <= Math.max(checkpoint.order, measuredOrder)) {
      continue;
    }
    const corrected = reconcileCodexAccountObservation(state, entry.observation);
    const resetAt = corrected
      ? (resolveCodexAccountUsageLimitResetAtMs(corrected.value, now, false, "lower-bound") ?? 0)
      : entry.resetAt;
    if (resetAt > (bound?.resetAt ?? now)) {
      bound = corrected ? { ...entry, observation: corrected, resetAt } : entry;
    }
  }
  for (const { exhausted } of newestMeters) {
    if (exhausted && exhausted.resetAt > now && exhausted.resetAt > (bound?.resetAt ?? 0)) {
      bound = exhausted;
    }
  }
  let observation: CodexRateLimitObservation | undefined =
    bound &&
    bound.resetAt >
      Math.max(
        resolveCodexAccountUsageLimitResetAtMs(measured?.value, now, false) ?? 0,
        referenceReset,
      )
      ? bound.observation
      : measured;
  // Expiry removes timing, not precedence over a read already in flight.
  const unresolved = newestMeters.find(
    ({ exhausted }) => exhausted && exhausted.resetAt <= now,
  )?.exhausted;
  if (unresolved) {
    // An unresolved exhausted meter forbids capacity and exact reset claims, not a measured lower bound.
    const reset =
      resolveCodexAccountUsageLimitResetAtMs(observation?.value, now, false, "lower-bound") ?? 0;
    observation =
      reference !== undefined && referenceReset > reset
        ? {
            value: reference,
            observedAt: checkpoint.requestedAt,
            order: checkpoint.order,
            minimumResetOnly: true,
          }
        : observation && reset > 0
          ? { ...observation, minimumResetOnly: true }
          : { ...unresolved.observation, minimumResetOnly: true };
  }
  observation ??= correctedReference;
  if (!observation) {
    return undefined;
  }
  if (reference !== undefined && !observation.minimumResetOnly) {
    const inlineUnresolved = readCodexAccountWindows(reference).filter(({ window }) =>
      isUnresolvedCodexAccountExhaustion(window, now),
    );
    if (
      inlineUnresolved.length > 0 &&
      !(
        coversCodexAccountRateLimitWindows(observation.value) &&
        confirmsCodexAccountCapacity(observation.value, false)
      )
    ) {
      const observedWindows = readCodexAccountWindows(observation.value);
      if (
        inlineUnresolved.some(
          ({ key }) =>
            !observedWindows.some(
              (candidate) =>
                candidate.key === key && isMeasuredRateLimitWindow(candidate.window, now),
            ),
        )
      ) {
        observation = { ...observation, minimumResetOnly: true };
      }
    }
  }
  // Spending evidence since dispatch is independent of the measured window.
  return (state.spendControlOrder ?? 0) > checkpoint.order
    ? {
        ...observation,
        spendControlReached: state.spendControlReached,
        reportedSpendControlReached: state.spendControlReached,
      }
    : observation;
}

/** Preserve inline windows that can set a hold without treating them as a successful read. */
export function rememberCodexInlineAccountObservation(
  client: CodexAppServerClient,
  observation: CodexRateLimitObservation,
): CodexRateLimitObservation | undefined {
  const current = rateLimitsByClient.get(client);
  const now = Date.now();
  const coversKnown = coversHeldAccountWindows(current, observation.value, now);
  const holdsAccount =
    coversKnown &&
    resolveCodexAccountUsageLimitResetAtMs(observation.value, now, false) !== undefined;
  if (holdsAccount) {
    rateLimitsByClient.set(client, {
      ...(current ?? { updatedAtMs: now }),
      accountObservation: observation,
    });
  }
  if (!coversKnown) {
    // It cannot replace the cached deadline, but an exhausted meter still
    // limits what this turn can claim even when it supplies no timing.
    return hasUnresolvedAccountExhaustion(observation.value, now) ||
      resolveCodexAccountUsageLimitResetAtMs(observation.value, now, false, "lower-bound") !==
        undefined
      ? observation
      : undefined;
  }
  return observation;
}

/** Replaces one physical client's rate-limit cache unless newer ordinary evidence already settled. */
export function rememberCodexRateLimitsRead(
  client: CodexAppServerClient,
  reply: JsonValue | undefined,
  checkpoint = captureCodexRateLimitCheckpoint(),
): CodexRateLimitObservation | undefined {
  const currentState = rateLimitsByClient.get(client);
  // A refusal notice invalidates older capacity, not independent spending or timing.
  const value = isOlderCapacity(reply, checkpoint.order, currentState?.accountRefusalNoticeOrder)
    ? undefined
    : reply;
  const newerObservation = selectCodexTurnAccountObservation(currentState, checkpoint, value);
  const newerSpendControl =
    (currentState?.spendControlOrder ?? 0) > checkpoint.order
      ? currentState?.spendControlReached
      : undefined;
  const replyAccount = readCodexAccountSnapshot(reply);
  const replySpendControl = replyAccount?.spendControlReached;
  const receivedAt = Date.now();
  const accountMeters =
    value === undefined
      ? currentState?.accountMeters
      : recordAccountMeters(currentState?.accountMeters, {
          value,
          observedAt: checkpoint.requestedAt,
          order: checkpoint.order,
        });
  if (newerObservation && currentState) {
    // Newer windows can win without carrying a newer spending decision.
    let settled = newerObservation;
    const adoptReplySpending = newerSpendControl === undefined && replySpendControl !== undefined;
    if (adoptReplySpending) {
      settled = {
        ...newerObservation,
        spendControlReached: replySpendControl,
        reportedSpendControlReached: replySpendControl,
      };
    }
    if (value !== undefined || adoptReplySpending) {
      rateLimitsByClient.set(client, {
        ...currentState,
        accountMeters,
        ...(value !== undefined
          ? {
              value: mergeAccountReadForDisplay(value, settled.value, currentState, checkpoint),
              updatedAtMs: receivedAt,
            }
          : {}),
        ...(adoptReplySpending
          ? { spendControlReached: replySpendControl, spendControlOrder: checkpoint.order }
          : {}),
      });
    }
    // Only a complete read can date a clear. A later notice can corroborate it,
    // but cannot make it newer than an intervening hold.
    return value !== undefined &&
      coversCodexAccountRateLimitWindows(value, settled.value) &&
      confirmsCodexAccountCapacity(value, settled.spendControlReached) &&
      confirmsCodexAccountCapacity(settled.value, settled.spendControlReached)
      ? {
          ...settled,
          observedAt:
            settled.fromAccountRead && coversCodexAccountRateLimitWindows(settled.value)
              ? settled.observedAt
              : checkpoint.requestedAt,
          fromAccountRead: true,
          ...(coversCodexAccountRateLimitWindows(value) ? { completeAccountCoverage: true } : {}),
        }
      : settled;
  }
  if (value === undefined) {
    const spendControlReached =
      replySpendControl === undefined
        ? newerSpendControl
        : rememberCodexSpendControl(client, replySpendControl, checkpoint);
    return spendControlReached === undefined
      ? undefined
      : {
          value: { rateLimits: { spendControlReached } },
          observedAt: checkpoint.requestedAt,
          order: checkpoint.order,
          spendControlReached,
          reportedSpendControlReached: spendControlReached,
        };
  }
  const reportedSpendControlReached = newerSpendControl ?? replySpendControl;
  const spendControlReached = reportedSpendControlReached ?? currentState?.spendControlReached;
  const reset = resolveCodexAccountUsageLimitResetAtMs(
    value,
    receivedAt,
    spendControlReached,
    "lower-bound",
  );
  const observation: CodexRateLimitObservation = {
    value,
    observedAt: checkpoint.requestedAt,
    order: checkpoint.order,
    fromAccountRead: true,
    spendControlReached,
    reportedSpendControlReached,
  };
  const coversKnown = coversHeldAccountWindows(currentState, value, receivedAt);
  const untimedCause = isUntimedCodexRateLimitCause(replyAccount?.rateLimitReachedType);
  const hasAccount =
    untimedCause || (coversKnown && hasConclusiveCodexAccountWindows(value, receivedAt));
  rateLimitsByClient.set(client, {
    value,
    updatedAtMs: receivedAt,
    accountObservation: hasAccount ? observation : currentState?.accountObservation,
    accountLowerBounds: hasAccount ? undefined : currentState?.accountLowerBounds,
    accountMeters,
    reserveEvidence: currentState?.reserveEvidence,
    accountRefusalNoticeOrder: currentState?.accountRefusalNoticeOrder,
    spendControlReached,
    spendControlOrder:
      newerSpendControl !== undefined || reportedSpendControlReached === undefined
        ? currentState?.spendControlOrder
        : checkpoint.order,
  });
  // An incomplete read cannot replace the cached account snapshot; it can
  // still contribute a lower bound or evidence that the full reset is unknown.
  const previousReset = resolveCodexAccountUsageLimitResetAtMs(
    currentState?.accountObservation?.value,
    receivedAt,
    false,
  );
  return coversKnown ||
    untimedCause ||
    reportedSpendControlReached !== undefined ||
    hasUnresolvedAccountExhaustion(value, receivedAt) ||
    (reset !== undefined && reset > (previousReset ?? 0))
    ? observation
    : undefined;
}

export function isUntimedCodexAccountRead(observation: CodexRateLimitObservation | undefined) {
  return Boolean(
    observation?.fromAccountRead &&
    isUntimedCodexRateLimitCause(readCodexAccountSnapshot(observation.value)?.rateLimitReachedType),
  );
}

/** Merges a sparse rolling notification into one physical client's latest read response. */
export function mergeCodexRateLimitsUpdate(
  client: CodexAppServerClient,
  value: JsonValue | undefined,
): void {
  const update =
    isJsonObject(value) && isJsonObject(value.rateLimits) ? value.rateLimits : undefined;
  if (!update) {
    return;
  }
  const currentState = rateLimitsByClient.get(client);
  const limitId = resolveCodexRateLimitId(update);
  const { order, requestedAt: now } = captureCodexRateLimitCheckpoint();
  // Sparse notifications and reads omit this field when its state is unavailable.
  const reportedSpendControlReached =
    limitId === "codex" && typeof update.spendControlReached === "boolean"
      ? update.spendControlReached
      : undefined;
  const spendControlReached = reportedSpendControlReached ?? currentState?.spendControlReached;
  const ordinaryObservation =
    limitId === "codex" &&
    coversHeldAccountWindows(currentState, update, now) &&
    hasConclusiveCodexAccountWindows(update, now);
  const valueNow = mergeRateLimitUpdate(currentState?.value, update, limitId, ordinaryObservation);
  const observation = {
    value: { rateLimits: { ...update, limitId } },
    observedAt: now,
    order,
    spendControlReached,
    reportedSpendControlReached,
  };
  let accountLowerBounds = ordinaryObservation ? undefined : currentState?.accountLowerBounds;
  const resetAt =
    limitId === "codex" && !ordinaryObservation
      ? resolveCodexAccountUsageLimitResetAtMs(observation.value, now, false, "lower-bound")
      : undefined;
  if (resetAt !== undefined) {
    // A newer, at-least-as-long bound subsumes older ones. Keep shorter newer
    // evidence for turns that started after the strongest bound arrived.
    const retained =
      accountLowerBounds?.filter(
        (bound) =>
          bound.resetAt > now &&
          (bound.resetAt > resetAt ||
            !coversCodexAccountRateLimitWindows(observation.value, bound.observation.value)),
      ) ?? [];
    if (retained.length === MAX_ACCOUNT_LOWER_BOUNDS) {
      // Bound burst memory while retaining the strongest and freshest evidence.
      retained.splice(1, 1);
    }
    accountLowerBounds = [...retained, { observation, resetAt }].toSorted(
      (left, right) =>
        right.resetAt - left.resetAt || right.observation.order - left.observation.order,
    );
  }
  const accountMeters =
    limitId === "codex"
      ? recordAccountMeters(currentState?.accountMeters, observation)
      : currentState?.accountMeters;
  let reserveEvidence: CodexRateLimitCacheState["reserveEvidence"];
  if (limitId === "gpt-reserve") {
    let healthyMeters = 0;
    for (const { key, window } of readCodexReserveWindows(observation.value)) {
      if (window.usedPercent !== undefined) {
        healthyMeters += Number(window.usedPercent < 100);
        const evidence = (reserveEvidence ??= { ...currentState?.reserveEvidence });
        evidence[key] = { value: update[key] ?? null, order };
      }
    }
    if (update.rateLimitReachedType === "rate_limit_reached") {
      reserveEvidence ??= { ...currentState?.reserveEvidence };
      reserveEvidence.rateLimitReachedType = { value: update.rateLimitReachedType, order };
    } else if (update.rateLimitReachedType == null && healthyMeters === 2) {
      // Only a complete healthy Reserve notice retires its earlier typed refusal.
      delete reserveEvidence?.rateLimitReachedType;
    }
  }
  rateLimitsByClient.set(client, {
    value: valueNow,
    updatedAtMs: now,
    spendControlReached,
    spendControlOrder:
      reportedSpendControlReached === undefined ? currentState?.spendControlOrder : order,
    // A partial notice may establish a bound but never replaces the account snapshot.
    accountObservation: ordinaryObservation ? observation : currentState?.accountObservation,
    accountLowerBounds,
    accountMeters,
    reserveEvidence: reserveEvidence ?? currentState?.reserveEvidence,
    accountRefusalNoticeOrder:
      limitId === "codex" && typeof update.rateLimitReachedType === "string"
        ? order
        : currentState?.accountRefusalNoticeOrder,
  });
}

/** Reads one physical client's cached rate-limit payload within the max-age window. */
export function readRecentCodexRateLimits(
  client: CodexAppServerClient,
  maxAgeMs?: number,
): JsonValue | undefined {
  return readRecentCodexRateLimitState(client, maxAgeMs)?.value;
}

export function readRecentCodexRateLimitState(
  client: CodexAppServerClient,
  maxAgeMs = DEFAULT_CODEX_RATE_LIMIT_CACHE_MAX_AGE_MS,
): CodexRateLimitCacheState | undefined {
  const state = rateLimitsByClient.get(client);
  if (!state) {
    return undefined;
  }
  return maxAgeMs <= 0 || Date.now() - state.updatedAtMs >= maxAgeMs ? undefined : state;
}

function mergeRateLimitUpdate(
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

function mergeAccountReadForDisplay(
  read: JsonValue,
  newer: JsonValue,
  state: CodexRateLimitCacheState,
  checkpoint: CodexTurnRateLimitCheckpoint,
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
  const ordinary = readObjectField(envelope, "rateLimits");
  const bucket = readObjectField(readObjectField(envelope, "rateLimitsByLimitId"), "codex");
  const prior =
    bucket && resolveCodexRateLimitId(bucket) === "codex"
      ? bucket
      : ordinary && resolveCodexRateLimitId(ordinary) === "codex"
        ? ordinary
        : undefined;
  // Keep the read’s independent meters for display without giving them settlement authority.
  const reserve = readCodexTurnReserveNotification(state, checkpoint);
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

export function readCodexTurnReserveNotification(
  state: CodexRateLimitCacheState | undefined,
  checkpoint: CodexTurnRateLimitCheckpoint | undefined,
): JsonObject | undefined {
  const refusalOrder = state?.reserveEvidence?.rateLimitReachedType?.order ?? 0;
  // A typed refusal owns its route, but cannot borrow timing from earlier samples.
  const evidence = Object.entries(state?.reserveEvidence ?? {}).filter(
    ([, { order }]) => order > (checkpoint?.order ?? Infinity) && order >= refusalOrder,
  );
  const snapshot = Object.fromEntries(evidence.map(([key, entry]) => [key, entry.value]));
  return evidence.length > 0 ? { limitId: "gpt-reserve", ...snapshot } : undefined;
}

function recordAccountMeters(
  current: CodexRateLimitCacheState["accountMeters"],
  observation: CodexRateLimitObservation,
): CodexRateLimitCacheState["accountMeters"] {
  const { order } = observation;
  let next: typeof current;
  for (const { key, window } of readCodexAccountWindows(observation.value)) {
    if (window.usedPercent === undefined || order <= (current?.[key]?.order ?? 0)) {
      continue;
    }
    const value = encodeCodexAccountMeter(window);
    const healthy = window.usedPercent < 100;
    let exhausted: AccountMeterEvidence["exhausted"];
    if (!healthy) {
      const scoped = projectCodexAccountWindows(observation.value, { [key]: value });
      // The spending decision is ordered separately from the meter.
      if (!confirmsCodexAccountCapacity(scoped, false)) {
        exhausted = {
          resetAt:
            resolveCodexAccountUsageLimitResetAtMs(
              scoped,
              observation.observedAt,
              false,
              "lower-bound",
            ) ?? 0,
          observation: { ...observation, value: scoped, minimumResetOnly: true },
        };
      }
    }
    (next ??= { ...current })[key] = { order, value, healthy, exhausted };
  }
  return next ?? current;
}

export function reconcileCodexAccountObservation(
  state: CodexRateLimitCacheState | undefined,
  observation: CodexRateLimitObservation,
): CodexRateLimitObservation | undefined {
  const meters = state?.accountMeters;
  if (!meters) {
    return undefined;
  }
  const windows = readCodexAccountWindows(observation.value);
  const replacement: JsonObject = {};
  for (const { key, window } of windows) {
    const current = meters[key];
    if ((window.usedPercent ?? 0) >= 100 && current?.healthy && current.order > observation.order) {
      replacement[key] = current.value;
    }
  }
  if (Object.keys(replacement).length === 0) {
    return undefined;
  }
  // Newer measurements can invalidate timing, but a mixed snapshot cannot clear a hold.
  const rateLimits: JsonObject = {};
  for (const { key, window } of windows) {
    rateLimits[key] = replacement[key] ?? encodeCodexAccountMeter(window);
  }
  return {
    ...observation,
    value: projectCodexAccountWindows(observation.value, rateLimits),
    minimumResetOnly: true,
  };
}

/** Restrict an account observation to selected meters without changing its authority or cause. */
function projectCodexAccountWindows(value: JsonValue, windows: JsonObject): JsonObject {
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

function encodeCodexAccountMeter(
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

function readObjectField(value: JsonObject | undefined, key: string): JsonObject | undefined {
  return value && isJsonObject(value[key]) ? value[key] : undefined;
}

function hasUnresolvedAccountExhaustion(value: JsonValue, now: number): boolean {
  return readCodexAccountWindows(value).some(({ window }) =>
    isUnresolvedCodexAccountExhaustion(window, now),
  );
}

function hasConclusiveCodexAccountWindows(value: JsonValue, nowMs: number): boolean {
  // Spending status is ordered independently; require usable evidence about the windows.
  return (
    confirmsCodexAccountCapacity(value, false) ||
    resolveCodexAccountUsageLimitResetAtMs(value, nowMs, false) !== undefined
  );
}

function coversHeldAccountWindows(
  state: CodexRateLimitCacheState | undefined,
  value: JsonValue,
  now: number,
): boolean {
  if (!state || coversCodexAccountRateLimitWindows(value)) {
    return true;
  }
  const known = state.accountObservation?.value;
  const knownReset = resolveCodexAccountUsageLimitResetAtMs(known, now, false);
  // Partial evidence cannot relax an active hold even if it repeats the only known meter.
  if (knownReset === undefined && !state.accountLowerBounds?.some(({ resetAt }) => resetAt > now)) {
    return true;
  }
  const reset = resolveCodexAccountUsageLimitResetAtMs(value, now, false, "lower-bound") ?? 0;
  return (
    (knownReset === undefined ||
      (reset >= knownReset && coversCodexAccountRateLimitWindows(value, known))) &&
    !state.accountLowerBounds?.some(
      ({ observation, resetAt }) =>
        resetAt > now &&
        (reset < resetAt || !coversCodexAccountRateLimitWindows(value, observation.value)),
    )
  );
}
