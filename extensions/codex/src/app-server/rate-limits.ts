import {
  MAX_DATE_TIMESTAMP_MS,
  resolveExpiresAtMsFromEpochSeconds,
} from "openclaw/plugin-sdk/number-runtime";
import {
  clampPercent,
  PROVIDER_LABELS,
  type ProviderUsageSnapshot,
  type UsageWindow,
} from "openclaw/plugin-sdk/provider-usage";
import {
  normalizeOptionalString,
  parseStrictFiniteNumber,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { z } from "zod";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
import {
  formatCalendarResetTime,
  formatCodexQuotaRetryGuidance,
  formatRelativeDuration,
  formatResetDuration,
  hasWeeklyResetGap,
} from "./rate-limit-time.js";

const CODEX_LIMIT_ID = "codex";
// Codex exposes Reserve as a distinct backend-authorized route, not ordinary Luna usage.
const CODEX_RESERVE_ROUTE = "gpt-reserve";
const CODEX_RESERVE_USAGE_NOTICE =
  "Luna Reserve is a separate, backend-authorized route. Ordinary Luna does not use this reserve, even with Fast off. An unused reserve does not establish eligibility or per-request billing. Ordinary usage may consume credits after included limits are reached.";
export const LIMIT_WINDOW_KEYS = ["primary", "secondary"] as const;
const DAY_WINDOW_MINUTES = 24 * 60;
const WEEKLY_WINDOW_MINUTES = 7 * DAY_WINDOW_MINUTES;
// Native usageLimitExceeded also covers API quota and plans without Codex access.
const CODEX_USAGE_LIMIT_STATE_MISMATCH_MESSAGE =
  "Codex rejected the request with a usage-limit error, but its current account usage does not report an exhausted limit.";

// Sparse updates may omit fields; an invalid optional value must not discard
// the other window or account metadata.
const optionalNumber = z.number().optional().catch(undefined);
const optionalBoolean = z.boolean().optional().catch(undefined);
const rateLimitWindowSchema = z
  .object({
    usedPercent: optionalNumber,
    resetsAt: optionalNumber,
    windowDurationMins: optionalNumber,
  })
  .transform((window) => ({
    usedPercent: window.usedPercent,
    resetsAtMs:
      resolveExpiresAtMsFromEpochSeconds(window.resetsAt, { maxMs: MAX_DATE_TIMESTAMP_MS }) ?? 0,
    windowDurationMins: window.windowDurationMins,
  }))
  .optional()
  .catch(undefined);
const creditsSchema = z
  .object({
    hasCredits: optionalBoolean,
    unlimited: optionalBoolean,
    balance: z.preprocess(parseStrictFiniteNumber, optionalNumber),
  })
  .optional()
  .catch(undefined);
const rateLimitSnapshotSchema = z
  .looseObject({
    primary: rateLimitWindowSchema,
    secondary: rateLimitWindowSchema,
    credits: creditsSchema,
    spendControlReached: optionalBoolean,
  })
  .transform((snapshot) => ({
    primary: snapshot.primary,
    secondary: snapshot.secondary,
    credits: snapshot.credits,
    spendControlReached: snapshot.spendControlReached,
    limitId: normalizeOptionalString(snapshot.limitId),
    limitName: normalizeOptionalString(snapshot.limitName),
    planType: normalizeOptionalString(snapshot.planType),
    rateLimitReachedType: normalizeOptionalString(snapshot.rateLimitReachedType),
  }));
type RateLimitSnapshot = z.infer<typeof rateLimitSnapshotSchema>;

export type LimitWindowKey = (typeof LIMIT_WINDOW_KEYS)[number];

type RateLimitReset = NonNullable<z.infer<typeof rateLimitWindowSchema>>;

type RateLimitWindowEntry = {
  key: LimitWindowKey;
  window: RateLimitReset;
};

export type CodexAccountUsageSummary = {
  usageLine?: string;
  blocked: boolean;
  blockedUntilText?: string;
  blockedResetRelative?: string;
  blockingPeriod?: string;
  blockingReason?: string;
};

export function resolveCodexTurnReserveBlock(values: (JsonValue | undefined)[], canClear = true) {
  const snapshots = values.flatMap(collectCodexRateLimitSnapshots).filter(isReserveSnapshot);
  const reserve = snapshots.reduceRight<RateLimitSnapshot | undefined>((older, current, index) => {
    // A new typed refusal cuts off older meters. Only complete healthy evidence clears a block.
    if (
      !older ||
      current.rateLimitReachedType ||
      ((index !== 0 || canClear) &&
        LIMIT_WINDOW_KEYS.every((key) => (current[key]?.usedPercent ?? 100) < 100))
    ) {
      return current;
    }
    const retainMeasuredBlock = !snapshotHasLimitBlock(current);
    current.rateLimitReachedType = older.rateLimitReachedType;
    for (const key of LIMIT_WINDOW_KEYS) {
      if (
        current[key]?.usedPercent === undefined ||
        (retainMeasuredBlock && (older[key]?.usedPercent ?? 0) >= 100)
      ) {
        current[key] = older[key];
      }
    }
    return current;
  }, undefined);
  return reserve && snapshotHasLimitBlock(reserve) ? reserve : null;
}

export function formatCodexUsageLimitErrorMessage(params: {
  message?: string | null;
  codexErrorInfo?: JsonValue | null;
  rateLimits?: JsonValue;
  turnReserveBlock?: RateLimitSnapshot | null;
  knownSpendControlReached?: boolean;
  rateLimitsAuthoritative?: boolean;
  minimumResetOnly?: boolean;
  creditDepleted?: boolean;
  nowMs?: number;
}): string | undefined {
  const message = normalizeOptionalString(params.message);
  if (params.codexErrorInfo !== "usageLimitExceeded") {
    return undefined;
  }
  const nowMs = params.nowMs ?? Date.now();
  const ordinaryUsageAllowed = readOrdinaryUsageAllowed(params.rateLimits);
  const allSnapshots = collectCodexRateLimitSnapshots(params.rateLimits).filter(
    (snapshot) => params.turnReserveBlock === undefined || !isReserveSnapshot(snapshot),
  );
  const spendControlReached = isCodexSpendControlReached(
    allSnapshots,
    params.knownSpendControlReached,
  );
  const snapshots = allSnapshots.filter(snapshotHasDisplayableData);
  const ordinarySnapshot = snapshots.find(isCodexLimitSnapshot);
  const blockingSnapshot =
    params.turnReserveBlock ?? selectBlockingRateLimitSnapshot(snapshots, ordinaryUsageAllowed);
  const usageSummary =
    blockingSnapshot && summarizeRateLimitUsage(blockingSnapshot, blockingSnapshot, nowMs);
  if (
    params.rateLimitsAuthoritative &&
    !params.creditDepleted &&
    !spendControlReached &&
    !blockingSnapshot &&
    hasCodexAccountCapacity(ordinarySnapshot, ordinaryUsageAllowed)
  ) {
    return [
      CODEX_USAGE_LIMIT_STATE_MISMATCH_MESSAGE,
      ...(message ? [message] : []),
      "Retry the request, use another Codex account if available, or switch to another configured model/provider.",
    ].join(" ");
  }
  const ordinaryBlock = blockingSnapshot && isCodexLimitSnapshot(blockingSnapshot);
  const spending = ordinaryBlock ? spendControlReached : undefined;
  const blockingReset =
    blockingSnapshot && selectSnapshotBlockingReset(blockingSnapshot, nowMs, spending);
  const minimumReset =
    blockingSnapshot &&
    (ordinaryBlock || params.turnReserveBlock) &&
    (!blockingReset || (ordinaryBlock && params.minimumResetOnly))
      ? selectSnapshotBlockingReset(blockingSnapshot, nowMs, spending, "lower-bound")
      : undefined;
  const nextReset =
    blockingReset ??
    (params.turnReserveBlock === undefined &&
    !params.rateLimitsAuthoritative &&
    !spendControlReached &&
    ordinaryUsageAllowed === undefined &&
    !blockingSnapshot
      ? selectRateLimitWindowEntry(
          allSnapshots.flatMap((row) => (isReserveSnapshot(row) ? [] : readWindowEntries(row))),
          nowMs,
          "next",
        )?.window
      : undefined);
  return formatCodexQuotaRetryGuidance({
    message,
    nextResetAt: nextReset?.resetsAtMs,
    minimumResetAt: minimumReset?.resetsAtMs,
    blockingReason: usageSummary?.blockingPeriod ? usageSummary.blockingReason : undefined,
    creditDepleted: params.creditDepleted,
    nowMs,
  });
}

export function summarizeCodexRateLimits(
  value: JsonValue | undefined,
  nowMs = Date.now(),
): string | undefined {
  const snapshots = collectCodexRateLimitSnapshots(value).filter(snapshotHasDisplayableData);
  const summaries = snapshots
    .slice(0, 4)
    .map((snapshot) => summarizeRateLimitSnapshot(snapshot, nowMs))
    .filter((summary): summary is string => summary !== undefined);
  if (summaries.length === 0) {
    return undefined;
  }
  return [summaries.join("; "), reserveUsageNotice(snapshots)].filter(Boolean).join(". ");
}

export function hasCodexRateLimitSnapshots(value: JsonValue | undefined): boolean {
  return collectCodexRateLimitSnapshots(value).length > 0;
}

export function summarizeCodexAccountRateLimits(
  value: JsonValue | undefined,
  nowMs = Date.now(),
): string[] | undefined {
  const summary = summarizeCodexAccountUsage(value, nowMs);
  if (!summary) {
    return undefined;
  }
  if (!summary.blocked) {
    return ["Codex is available."];
  }
  return [
    summary.blockedUntilText
      ? `Codex is paused until ${summary.blockedUntilText}.`
      : "Codex is paused by a usage limit.",
    summary.blockingReason
      ? `Your ${summary.blockingReason}.`
      : "Your Codex usage limit is reached.",
  ];
}

export function resolveCodexAccountUsageLimitResetAtMs(
  value: JsonValue | undefined,
  nowMs = Date.now(),
  spendControlReached?: boolean,
  authority?: "lower-bound",
): number | undefined {
  const snapshot = selectBlockingRateLimitSnapshot(
    collectCodexRateLimitSnapshots(value).filter(isCodexLimitSnapshot),
    readOrdinaryUsageAllowed(value),
  );
  return (
    snapshot &&
    selectSnapshotBlockingReset(snapshot, nowMs, spendControlReached, authority)?.resetsAtMs
  );
}

/** An ordinary usage result must affirm capacity, not just omit a reset. */
export function confirmsCodexAccountCapacity(
  value: JsonValue,
  knownSpendControlReached?: boolean,
): boolean {
  const snapshots = collectCodexRateLimitSnapshots(value);
  return (
    !isCodexSpendControlReached(snapshots, knownSpendControlReached) &&
    hasCodexAccountCapacity(snapshots.find(isCodexLimitSnapshot), readOrdinaryUsageAllowed(value))
  );
}

export function readCodexAccountWindows(value: JsonValue | undefined) {
  return collectCodexRateLimitSnapshots(value)
    .filter(isCodexLimitSnapshot)
    .flatMap(readWindowEntries);
}

export function readCodexAccountSnapshot(value: JsonValue | undefined) {
  return collectCodexRateLimitSnapshots(value).find(isCodexLimitSnapshot);
}

export function isUnresolvedCodexAccountExhaustion(window: RateLimitReset, nowMs: number) {
  return (window.usedPercent ?? 0) >= 100 && window.resetsAtMs <= nowMs;
}

export function isMeasuredRateLimitWindow(window: RateLimitReset, now: number) {
  return window.usedPercent !== undefined && !isUnresolvedCodexAccountExhaustion(window, now);
}

export function readCodexReserveWindows(value: JsonValue) {
  return collectCodexRateLimitSnapshots(value).filter(isReserveSnapshot).flatMap(readWindowEntries);
}

export function coversCodexAccountRateLimitWindows(newer: JsonValue, reference?: JsonValue) {
  const selected = collectCodexRateLimitSnapshots(newer).find(isCodexLimitSnapshot);
  const known = collectCodexRateLimitSnapshots(reference).find(isCodexLimitSnapshot);
  return LIMIT_WINDOW_KEYS.every(
    (key) =>
      (reference !== undefined && known?.[key] === undefined) || selected?.[key] !== undefined,
  );
}

function hasCodexAccountCapacity(
  ordinary: RateLimitSnapshot | undefined,
  allowed: boolean | null | undefined,
): boolean {
  if (allowed !== undefined) {
    return allowed === true;
  }
  if (!ordinary || snapshotHasLimitBlock(ordinary)) {
    return false;
  }
  const windows = readWindowEntries(ordinary);
  return windows.length > 0 && windows.every(({ window }) => window.usedPercent !== undefined);
}

/** Codex's typed reason for a reached limit, preferring a specific one over the generic type. */
export function readCodexRateLimitReachedType(value: JsonValue | undefined): string | undefined {
  const types = collectCodexRateLimitSnapshots(value).flatMap((snapshot) =>
    snapshot.rateLimitReachedType ? [snapshot.rateLimitReachedType] : [],
  );
  return types.find((type) => type !== "rate_limit_reached") ?? types[0];
}

export function summarizeCodexAccountUsage(
  value: JsonValue | undefined,
  nowMs = Date.now(),
): CodexAccountUsageSummary | undefined {
  const ordinaryUsageAllowed = readOrdinaryUsageAllowed(value);
  if (ordinaryUsageAllowed === null) {
    return undefined;
  }
  const snapshot = collectCodexRateLimitSnapshots(value).find(isCodexLimitSnapshot);
  if (ordinaryUsageAllowed !== undefined) {
    return {
      usageLine: snapshot ? formatUsageLine(snapshot) : undefined,
      blocked: !ordinaryUsageAllowed,
      ...(!ordinaryUsageAllowed ? { blockingReason: "Codex usage limit is reached" } : {}),
    };
  }
  return snapshot && snapshotHasDisplayableData(snapshot)
    ? summarizeRateLimitUsage(
        snapshot,
        snapshotHasLimitBlock(snapshot) ? snapshot : undefined,
        nowMs,
      )
    : undefined;
}

function summarizeRateLimitUsage(
  usageSnapshot: RateLimitSnapshot,
  blockingSnapshot: RateLimitSnapshot | undefined,
  nowMs: number,
): CodexAccountUsageSummary {
  const blockingEntries = blockingSnapshot ? readWindowEntries(blockingSnapshot) : [];
  const blockingWindowEntry = selectRateLimitWindowEntry(blockingEntries, nowMs);
  const blockingWindow = blockingWindowEntry?.window;
  const blockingReset =
    blockingWindow && blockingWindow.resetsAtMs > nowMs ? blockingWindow : undefined;
  const blockingPeriod = formatBlockingLimitPeriod(blockingWindowEntry, blockingEntries);
  const blockingReason = blockingPeriod
    ? `${blockingPeriod} Codex usage limit is reached`
    : blockingSnapshot
      ? "Codex usage limit is reached"
      : undefined;
  return {
    usageLine: formatUsageLine(usageSnapshot),
    blocked: Boolean(blockingSnapshot),
    ...(blockingReset
      ? {
          blockedUntilText: `${formatCalendarResetTime(blockingReset.resetsAtMs, nowMs)} (in ${formatRelativeDuration(blockingReset.resetsAtMs - nowMs)})`,
          blockedResetRelative: `in ${formatRelativeDuration(blockingReset.resetsAtMs - nowMs)}`,
        }
      : {}),
    ...(blockingPeriod ? { blockingPeriod } : {}),
    ...(blockingReason ? { blockingReason } : {}),
  };
}

export function buildCodexAppServerUsageSnapshot(
  value: unknown,
  options: { accountDetails?: boolean } = {},
): ProviderUsageSnapshot {
  const snapshots = collectCodexRateLimitSnapshots(value);
  const snapshot = snapshots.find(isCodexLimitSnapshot) ?? snapshots[0];
  const entries = snapshot ? readWindowEntries(snapshot) : [];
  const windows = entries
    .map((entry) => readProviderUsageWindow(entry, entries))
    .filter((window): window is UsageWindow => Boolean(window));
  const summary = reserveUsageNotice(snapshots);
  const result: ProviderUsageSnapshot = {
    ...(summary ? { summary } : {}),
    provider: "openai",
    displayName: PROVIDER_LABELS.openai,
    windows,
    ...(snapshot ? { plan: resolveCodexProviderUsagePlan(snapshot) } : {}),
  };
  if (options.accountDetails && snapshot) {
    result.plan = snapshot.planType;
    for (const extra of snapshots) {
      if (extra === snapshot) {
        continue;
      }
      const extraEntries = readWindowEntries(extra);
      for (const entry of extraEntries) {
        const window = readProviderUsageWindow(entry, extraEntries);
        if (window) {
          windows.push({ ...window, groupLabel: formatLimitLabel(extra) });
        }
      }
    }
    const credits = snapshot.credits;
    const balance = credits?.balance;
    if (balance !== undefined && balance >= 0 && credits?.unlimited !== true) {
      result.billing = [{ type: "balance", amount: balance, unit: "credits" }];
    }
  }
  return result;
}

function selectBlockingRateLimitSnapshot(
  snapshots: RateLimitSnapshot[],
  ordinaryUsageAllowed?: boolean | null,
): RateLimitSnapshot | undefined {
  const blockedSnapshots = snapshots.filter(
    (snapshot) =>
      snapshotHasLimitBlock(snapshot) &&
      ((ordinaryUsageAllowed !== true && ordinaryUsageAllowed !== null) ||
        !isCodexLimitSnapshot(snapshot)),
  );
  return blockedSnapshots.find(isCodexLimitSnapshot) ?? blockedSnapshots[0];
}

function summarizeRateLimitSnapshot(
  snapshot: RateLimitSnapshot,
  nowMs: number,
): string | undefined {
  const label = formatLimitLabel(snapshot);
  const windows = LIMIT_WINDOW_KEYS.flatMap((key) => {
    const window = snapshot[key];
    return window ? [`${key} ${formatRateLimitWindowDetails(window, nowMs)}`] : [];
  });
  const reachedType = snapshot.rateLimitReachedType;
  const suffix = reachedType ? ` (${formatReachedType(reachedType)})` : "";
  if (windows.length > 0) {
    return `${label}: ${windows.join(" · ")}${suffix}`;
  }
  if (reachedType) {
    return `${label}: ${formatReachedType(reachedType)}`;
  }
  return undefined;
}

export function collectCodexRateLimitSnapshots(value: unknown): RateLimitSnapshot[] {
  return collectCodexRateLimitRows(value).map((row) => rateLimitSnapshotSchema.parse(row));
}

/** Locates bare, enveloped, and keyed rows before decoding optional fields. */
export function collectCodexRateLimitRows(value: unknown): JsonObject[] {
  if (!isJsonObject(value)) {
    return [];
  }
  if (isRateLimitSnapshot(value)) {
    return [value];
  }
  const primary =
    isJsonObject(value.rateLimits) && isRateLimitSnapshot(value.rateLimits)
      ? value.rateLimits
      : undefined;
  const byLimitId = value.rateLimitsByLimitId;
  if (isJsonObject(byLimitId)) {
    const snapshots = sortedRateLimitKeys(Object.keys(byLimitId)).flatMap((key) => {
      const raw = byLimitId[key];
      if (!isJsonObject(raw) || !isRateLimitSnapshot(raw)) {
        return [];
      }
      return [{ ...raw, limitId: normalizeOptionalString(raw.limitId) ?? key }];
    });
    // The app server can key a name-only Reserve meter as "codex", losing the
    // ordinary bucket in the map while still returning it at the top level.
    if (primary && isCodexLimitSnapshot(primary) && !snapshots.some(isCodexLimitSnapshot)) {
      return [primary, ...snapshots];
    }
    return snapshots;
  }
  return primary ? [primary] : [];
}

function isCodexSpendControlReached(snapshots: RateLimitSnapshot[], known?: boolean): boolean {
  // An unavailable field is not evidence that a known spending cap recovered.
  return (known ?? snapshots.find(isCodexLimitSnapshot)?.spendControlReached) === true;
}

export function readOrdinaryUsageAllowed(value: JsonValue | undefined): boolean | null | undefined {
  const allowed = isJsonObject(value) ? value.ordinaryUsageAllowed : undefined;
  return allowed === null || typeof allowed === "boolean" ? allowed : undefined;
}

function sortedRateLimitKeys(keys: string[]): string[] {
  return keys.toSorted((left, right) => {
    if (left === CODEX_LIMIT_ID) {
      return -1;
    }
    if (right === CODEX_LIMIT_ID) {
      return 1;
    }
    return left.localeCompare(right);
  });
}

export function isRateLimitSnapshot(value: JsonObject): boolean {
  return (
    isJsonObject(value.primary) ||
    isJsonObject(value.secondary) ||
    value.rateLimitReachedType !== undefined ||
    typeof value.spendControlReached === "boolean" ||
    value.limitId !== undefined ||
    value.limitName !== undefined
  );
}

export function snapshotHasDisplayableData(snapshot: RateLimitSnapshot): boolean {
  return Boolean(snapshot.rateLimitReachedType) || snapshotHasDisplayableMeters(snapshot);
}

export function snapshotHasDisplayableMeters(snapshot: RateLimitSnapshot | undefined): boolean {
  return LIMIT_WINDOW_KEYS.some((key) => isDisplayableRateLimitWindow(snapshot?.[key]));
}

export function isDisplayableRateLimitWindow(window: RateLimitReset | undefined): boolean {
  return window !== undefined && (window.usedPercent !== undefined || window.resetsAtMs > 0);
}

function formatRateLimitWindowDetails(window: RateLimitReset, nowMs: number): string {
  const remainingPercent =
    window.usedPercent === undefined
      ? "usage unknown"
      : `${Math.max(0, 100 - Math.round(window.usedPercent))}% left`;
  const reset =
    window.resetsAtMs > nowMs ? ` ⏱${formatResetDuration(window.resetsAtMs, nowMs)}` : "";
  return `${remainingPercent}${reset}`;
}

function reserveUsageNotice(snapshots: RateLimitSnapshot[]): string | undefined {
  return snapshots.some(isReserveSnapshot) ? CODEX_RESERVE_USAGE_NOTICE : undefined;
}

export function resolveCodexRateLimitId(
  snapshot: Pick<RateLimitSnapshot, "limitId" | "limitName"> | JsonObject,
  fallback = CODEX_LIMIT_ID,
): string {
  const id = normalizeOptionalString(snapshot.limitId) ?? fallback;
  return normalizeOptionalString(snapshot.limitName) === CODEX_RESERVE_ROUTE
    ? CODEX_RESERVE_ROUTE
    : id;
}

export function isReserveSnapshot(snapshot: RateLimitSnapshot): boolean {
  return resolveCodexRateLimitId(snapshot) === CODEX_RESERVE_ROUTE;
}

function formatLimitLabel(snapshot: RateLimitSnapshot): string {
  if (isReserveSnapshot(snapshot)) {
    return "Luna Reserve (separate route)";
  }
  const label = snapshot.limitName ?? snapshot.limitId;
  return !label || label === CODEX_LIMIT_ID ? "Codex" : formatReachedType(label);
}

function formatReachedType(value: string): string {
  return value.replace(/[_-]+/gu, " ").replace(/\s+/gu, " ").trim();
}

function snapshotHasLimitBlock(snapshot: RateLimitSnapshot): boolean {
  return (
    Boolean(snapshot.rateLimitReachedType) ||
    readWindowEntries(snapshot).some(({ window }) => (window.usedPercent ?? 0) >= 100)
  );
}

export function isCodexLimitSnapshot(snapshot: RateLimitSnapshot | JsonObject): boolean {
  return resolveCodexRateLimitId(snapshot) === CODEX_LIMIT_ID;
}

function readProviderUsageWindow(
  entry: RateLimitWindowEntry,
  entries: RateLimitWindowEntry[],
): UsageWindow | undefined {
  const { window } = entry;
  if (window.usedPercent === undefined && window.resetsAtMs <= 0) {
    return undefined;
  }
  return {
    label: formatProviderUsageWindowLabel(entry, entries),
    usedPercent: clampPercent(window.usedPercent ?? 0),
    resetAt: window.resetsAtMs > 0 ? window.resetsAtMs : undefined,
  };
}

function formatProviderUsageWindowLabel(
  entry: RateLimitWindowEntry,
  entries: RateLimitWindowEntry[],
): string {
  const minutes = entry.window.windowDurationMins;
  if (minutes === WEEKLY_WINDOW_MINUTES || hasWeeklySecondaryResetCadence(entry, entries)) {
    return "Week";
  }
  if (minutes === DAY_WINDOW_MINUTES) {
    return "Day";
  }
  if (minutes !== undefined && minutes > 0 && minutes < DAY_WINDOW_MINUTES) {
    return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
  }
  if (minutes !== undefined && minutes > 0 && minutes % DAY_WINDOW_MINUTES === 0) {
    return `${minutes / DAY_WINDOW_MINUTES}d`;
  }
  if (minutes !== undefined && minutes > 0 && minutes % 60 === 0) {
    return `${minutes / 60}h`;
  }
  return entry.key === "primary" ? "Short" : "Long";
}

function resolveCodexProviderUsagePlan(snapshot: RateLimitSnapshot): string | undefined {
  const plan = snapshot.planType;
  const creditSummary = formatCodexCreditSummary(snapshot.credits);
  return creditSummary && plan ? `${plan} (${creditSummary})` : (creditSummary ?? plan);
}

function formatCodexCreditSummary(credits: RateLimitSnapshot["credits"]): string | undefined {
  if (!credits || credits.hasCredits === false) {
    return undefined;
  }
  if (credits.unlimited) {
    return "Unlimited credits";
  }
  const roundedBalance = Math.round(credits.balance ?? 0);
  return roundedBalance > 0 ? `${roundedBalance} credits` : undefined;
}

export const isUntimedCodexRateLimitCause = (cause?: string) =>
  cause !== undefined && cause !== "rate_limit_reached";

export function selectSnapshotBlockingReset(
  snapshot: RateLimitSnapshot,
  nowMs: number,
  spendControlReached = snapshot.spendControlReached,
  authority?: "lower-bound",
): RateLimitReset | undefined {
  if (spendControlReached || isUntimedCodexRateLimitCause(snapshot.rateLimitReachedType)) {
    return undefined;
  }
  const windows = readWindowEntries(snapshot);
  if (
    authority !== "lower-bound" &&
    ((isReserveSnapshot(snapshot) && windows.length < LIMIT_WINDOW_KEYS.length) ||
      ((isCodexLimitSnapshot(snapshot) || isReserveSnapshot(snapshot)) &&
        windows.some(({ window }) => !isMeasuredRateLimitWindow(window, nowMs))))
  ) {
    return undefined;
  }
  return selectRateLimitWindowEntry(
    windows.filter(({ window }) => (window.usedPercent ?? 0) >= 100 && window.resetsAtMs > nowMs),
    nowMs,
  )?.window;
}

function selectRateLimitWindowEntry(
  entries: RateLimitWindowEntry[],
  nowMs: number,
  selection: "blocking" | "next" = "blocking",
): RateLimitWindowEntry | undefined {
  const futureEntries = entries.filter((entry) => entry.window.resetsAtMs > nowMs);
  const exhaustedFutureEntries = futureEntries.filter(
    (entry) => entry.window.usedPercent !== undefined && entry.window.usedPercent >= 100,
  );
  const resetCandidates =
    exhaustedFutureEntries.length > 0 ? exhaustedFutureEntries : futureEntries;
  if (resetCandidates.length > 0) {
    return resetCandidates.toSorted((left, right) =>
      selection === "blocking" && exhaustedFutureEntries.length > 0
        ? right.window.resetsAtMs - left.window.resetsAtMs
        : left.window.resetsAtMs - right.window.resetsAtMs,
    )[0];
  }
  if (selection === "next") {
    return undefined;
  }
  const exhaustedEntries = entries.filter(
    (entry) => entry.window.usedPercent !== undefined && entry.window.usedPercent >= 100,
  );
  return exhaustedEntries.toSorted(
    (left, right) => (right.window.windowDurationMins ?? 0) - (left.window.windowDurationMins ?? 0),
  )[0];
}

function readWindowEntries(snapshot: RateLimitSnapshot): RateLimitWindowEntry[] {
  return LIMIT_WINDOW_KEYS.flatMap((key) => {
    const window = snapshot[key];
    return window ? [{ key, window }] : [];
  });
}

function formatBlockingLimitPeriod(
  entry: RateLimitWindowEntry | undefined,
  entries: RateLimitWindowEntry[],
): string | undefined {
  const minutes = entry?.window.windowDurationMins;
  if (
    entry &&
    (minutes === WEEKLY_WINDOW_MINUTES || hasWeeklySecondaryResetCadence(entry, entries))
  ) {
    return "weekly";
  }
  if (minutes === DAY_WINDOW_MINUTES) {
    return "daily";
  }
  if (minutes !== undefined && minutes > 0 && minutes < DAY_WINDOW_MINUTES) {
    return "short-term";
  }
  return undefined;
}

function formatUsageLine(snapshot: RateLimitSnapshot): string | undefined {
  const entries = readWindowEntries(snapshot);
  const windows = entries
    .filter((entry) => entry.window.usedPercent !== undefined)
    .toSorted(
      (left, right) =>
        (right.window.windowDurationMins ?? 0) - (left.window.windowDurationMins ?? 0),
    )
    .map((entry) => {
      const label = formatUsageWindowLabel(entry, entries);
      return `${label} ${Math.round(entry.window.usedPercent ?? 0)}%`;
    });
  return windows.length > 0 ? windows.join(" \u00b7 ") : undefined;
}

function formatUsageWindowLabel(
  entry: RateLimitWindowEntry,
  entries: RateLimitWindowEntry[],
): string {
  const period = formatBlockingLimitPeriod(entry, entries);
  if (period) {
    return period;
  }
  const minutes = entry.window.windowDurationMins;
  if (minutes !== undefined && minutes > 0 && minutes % DAY_WINDOW_MINUTES === 0) {
    return `${minutes / DAY_WINDOW_MINUTES}-day`;
  }
  if (minutes !== undefined && minutes > 0 && minutes % 60 === 0) {
    return `${minutes / 60}-hour`;
  }
  return "usage";
}

function hasWeeklySecondaryResetCadence(
  entry: RateLimitWindowEntry,
  entries: RateLimitWindowEntry[],
): boolean {
  if (entry.key !== "secondary" || entry.window.windowDurationMins !== DAY_WINDOW_MINUTES) {
    return false;
  }
  const primaryResetMs = entries.find((candidate) => candidate.key === "primary")?.window
    .resetsAtMs;
  return hasWeeklyResetGap(primaryResetMs, entry.window.resetsAtMs);
}
