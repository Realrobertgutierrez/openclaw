/** Client-owned Codex app-server rate-limit snapshots. */
import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
import { readCodexAccountSpendControlReached, resolveCodexRateLimitId } from "./rate-limits.js";

const DEFAULT_CODEX_RATE_LIMIT_CACHE_MAX_AGE_MS = 10 * 60_000;
const SPARSE_ACCOUNT_METADATA_KEYS = ["credits", "individualLimit", "planType"] as const;

export type CodexRateLimitObservation = {
  value: JsonValue;
  observedAt: number;
  fromAccountRead?: true;
  spendControlReached?: boolean;
  reportedSpendControlReached?: boolean;
  confirmedAccountCapacity?: true;
};
export type CodexTurnRateLimitCheckpoint = { revision: number; requestedAt: number };

type CodexRateLimitCacheState = {
  value?: JsonValue;
  updatedAtMs: number;
  revision: number;
  accountObservation?: CodexRateLimitObservation;
  spendControlReached?: boolean;
  spendControlObservedAt?: number;
};

// The physical client has one notification observer even across same-build module copies.
const rateLimitsByClient = defineCodexBuildState(
  "openclaw.codexAppServerRateLimits",
  () => new WeakMap<CodexAppServerClient, CodexRateLimitCacheState>(),
)();

/** Keep explicit inline spending evidence without promoting its windows to a new account read. */
export function rememberCodexInlineSpendControl(
  client: CodexAppServerClient,
  reached: boolean,
  checkpoint: CodexTurnRateLimitCheckpoint,
): boolean | undefined {
  const current = readRecentCodexRateLimitState(client);
  if (
    selectCodexTurnAccountObservation(current, checkpoint)?.reportedSpendControlReached !==
      undefined ||
    (current?.spendControlObservedAt ?? -1) > checkpoint.requestedAt
  ) {
    return current?.spendControlReached;
  }
  rateLimitsByClient.set(client, {
    value: current?.value,
    updatedAtMs: current?.updatedAtMs ?? Date.now(),
    revision: readCodexRateLimitsRevision(client),
    accountObservation: current?.accountObservation,
    spendControlReached: reached,
    spendControlObservedAt: checkpoint.requestedAt,
  });
  return reached;
}

/** Only account evidence gathered at or after this turn's start can settle its quota failure. */
export function selectCodexTurnAccountObservation(
  state: CodexRateLimitCacheState | undefined,
  checkpoint: CodexTurnRateLimitCheckpoint | undefined,
): CodexRateLimitObservation | undefined {
  const observation = state?.accountObservation;
  if (
    !state ||
    !checkpoint ||
    !observation ||
    state.revision <= checkpoint.revision ||
    observation.observedAt < checkpoint.requestedAt
  ) {
    return undefined;
  }
  // A newer spending-only report does not replace the measured window.
  return (state.spendControlObservedAt ?? -1) > observation.observedAt
    ? {
        ...observation,
        spendControlReached: state.spendControlReached,
        reportedSpendControlReached: state.spendControlReached,
      }
    : observation;
}

/** Replaces one physical client's rate-limit cache unless newer ordinary evidence already settled. */
export function rememberCodexRateLimitsRead(
  client: CodexAppServerClient,
  value: JsonValue | undefined,
  checkpoint: CodexTurnRateLimitCheckpoint = {
    revision: readCodexRateLimitsRevision(client),
    requestedAt: Date.now(),
  },
): CodexRateLimitObservation | undefined {
  const currentState = rateLimitsByClient.get(client);
  const newerObservation = selectCodexTurnAccountObservation(currentState, checkpoint);
  const newerSpendControl =
    (currentState?.spendControlObservedAt ?? -1) > checkpoint.requestedAt
      ? currentState?.spendControlReached
      : undefined;
  const replySpendControl = readCodexAccountSpendControlReached(value);
  const reportedSpendControlReached =
    newerSpendControl ?? newerObservation?.reportedSpendControlReached ?? replySpendControl;
  if (newerObservation && currentState) {
    // Newer windows can win without carrying a newer spending decision.
    if (
      newerSpendControl === undefined &&
      newerObservation.reportedSpendControlReached === undefined &&
      replySpendControl !== undefined
    ) {
      rateLimitsByClient.set(client, {
        ...currentState,
        spendControlReached: replySpendControl,
        spendControlObservedAt: checkpoint.requestedAt,
      });
    }
    return reportedSpendControlReached === undefined
      ? newerObservation
      : {
          ...newerObservation,
          spendControlReached: reportedSpendControlReached,
          reportedSpendControlReached,
        };
  }
  if (value === undefined) {
    return undefined;
  }
  const spendControlReached = reportedSpendControlReached ?? currentState?.spendControlReached;
  const observation = {
    value,
    observedAt: checkpoint.requestedAt,
    fromAccountRead: true,
    spendControlReached,
    reportedSpendControlReached,
  } as const;
  const hasAccount = hasCodexRateLimit(value);
  rateLimitsByClient.set(client, {
    value,
    updatedAtMs: Date.now(),
    revision: (currentState?.revision ?? 0) + Number(hasAccount),
    accountObservation: hasAccount ? observation : undefined,
    spendControlReached,
    spendControlObservedAt:
      newerSpendControl !== undefined || reportedSpendControlReached === undefined
        ? currentState?.spendControlObservedAt
        : checkpoint.requestedAt,
  });
  return observation;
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
  const now = Date.now();
  // Sparse notifications and reads omit this field when its state is unavailable.
  const reportedSpendControlReached =
    limitId === "codex" && typeof update.spendControlReached === "boolean"
      ? update.spendControlReached
      : undefined;
  const spendControlReached = reportedSpendControlReached ?? currentState?.spendControlReached;
  const ordinaryObservation =
    limitId === "codex" &&
    ((typeof update.rateLimitReachedType === "string" &&
      update.rateLimitReachedType.trim() !== "") ||
      [update.primary, update.secondary].some(
        (window) =>
          isJsonObject(window) &&
          (typeof window.usedPercent === "number" ||
            (typeof window.resetsAt === "number" && window.resetsAt > 0)),
      ));
  const valueNow = mergeRateLimitUpdate(currentState?.value, update, limitId, ordinaryObservation);
  rateLimitsByClient.set(client, {
    value: valueNow,
    updatedAtMs: now,
    revision: (currentState?.revision ?? 0) + Number(ordinaryObservation),
    spendControlReached,
    spendControlObservedAt:
      reportedSpendControlReached === undefined ? currentState?.spendControlObservedAt : now,
    // Metadata, spending status and supplemental meters do not settle account timing.
    accountObservation: ordinaryObservation
      ? { value: valueNow, observedAt: now, spendControlReached, reportedSpendControlReached }
      : currentState?.accountObservation,
  });
}

/** Marker used to trust only primary Codex updates from one turn startup. */
export function readCodexRateLimitsRevision(client: CodexAppServerClient): number {
  return rateLimitsByClient.get(client)?.revision ?? 0;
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
  if (limitId === "codex" && !ordinaryObservation) {
    for (const key of ["primary", "secondary", "rateLimitReachedType"] as const) {
      const previous = currentForLimit?.[key];
      if (previous !== undefined) {
        merged[key] = previous;
      }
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

function hasCodexRateLimit(value: JsonValue): boolean {
  if (!isJsonObject(value)) {
    return false;
  }
  if (isJsonObject(value.rateLimits) && resolveCodexRateLimitId(value.rateLimits) === "codex") {
    return true;
  }
  if (!isJsonObject(value.rateLimitsByLimitId)) {
    return false;
  }
  return Object.entries(value.rateLimitsByLimitId).some(
    ([key, snapshot]) =>
      isJsonObject(snapshot) && resolveCodexRateLimitId(snapshot, key) === "codex",
  );
}

function readObjectField(value: JsonObject | undefined, key: string): JsonObject | undefined {
  return value && isJsonObject(value[key]) ? value[key] : undefined;
}
