/** Client-owned Codex app-server rate-limit snapshots. */
import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";

const DEFAULT_CODEX_RATE_LIMIT_CACHE_MAX_AGE_MS = 10 * 60_000;
const SPARSE_ACCOUNT_METADATA_KEYS = ["credits", "individualLimit", "planType"] as const;

export type CodexRateLimitObservation = { value: JsonValue; observedAt: number };
export type CodexTurnRateLimitCheckpoint = { revision: number; requestedAt: number };

type CodexRateLimitCacheState = {
  value: JsonValue;
  updatedAtMs: number;
  revision: number;
  accountObservation?: CodexRateLimitObservation;
};

// The physical client has one notification observer even across same-build module copies.
const rateLimitsByClient = defineCodexBuildState(
  "openclaw.codexAppServerRateLimits",
  () => new WeakMap<CodexAppServerClient, CodexRateLimitCacheState>(),
)();

/** Replaces one physical client's cache with an authoritative rate-limit read response. */
export function rememberCodexRateLimitsRead(
  client: CodexAppServerClient,
  value: JsonValue | undefined,
  observedAt = Date.now(),
): void {
  if (value !== undefined) {
    const currentState = rateLimitsByClient.get(client);
    const hasAccount = hasCodexRateLimit(value);
    rateLimitsByClient.set(client, {
      value,
      updatedAtMs: Date.now(),
      revision: (currentState?.revision ?? 0) + Number(hasAccount),
      accountObservation: hasAccount ? { value, observedAt } : undefined,
    });
  }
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
  const limitId = readLimitId(update);
  const valueNow = mergeRateLimitUpdate(currentState?.value, update);
  const now = Date.now();
  rateLimitsByClient.set(client, {
    value: valueNow,
    updatedAtMs: now,
    revision: (currentState?.revision ?? 0) + Number(limitId === "codex"),
    // A supplemental meter does not refresh the account observation.
    accountObservation:
      limitId === "codex" ? { value: valueNow, observedAt: now } : currentState?.accountObservation,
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

function mergeRateLimitUpdate(current: JsonValue | undefined, update: JsonObject): JsonObject {
  const currentEnvelope = isJsonObject(current) ? current : undefined;
  const currentPrimary = readObjectField(currentEnvelope, "rateLimits");
  const currentByLimitId = readObjectField(currentEnvelope, "rateLimitsByLimitId");
  const limitId = readLimitId(update);
  const currentPrimaryLimitId = currentPrimary ? readLimitId(currentPrimary) : undefined;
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
  return {
    ...currentEnvelope,
    rateLimits: nextPrimary,
    ...(nextByLimitId ? { rateLimitsByLimitId: nextByLimitId } : {}),
  };
}

function hasCodexRateLimit(value: JsonValue): boolean {
  if (!isJsonObject(value)) {
    return false;
  }
  if (isJsonObject(value.rateLimits) && readLimitId(value.rateLimits) === "codex") {
    return true;
  }
  if (!isJsonObject(value.rateLimitsByLimitId)) {
    return false;
  }
  return Object.entries(value.rateLimitsByLimitId).some(([key, snapshot]) => {
    const id =
      isJsonObject(snapshot) && typeof snapshot.limitId === "string" ? snapshot.limitId.trim() : "";
    return (id || key) === "codex";
  });
}

function readLimitId(snapshot: JsonObject): string {
  const value = snapshot.limitId;
  return typeof value === "string" && value.trim() ? value.trim() : "codex";
}

function readObjectField(value: JsonObject | undefined, key: string): JsonObject | undefined {
  return value && isJsonObject(value[key]) ? value[key] : undefined;
}
