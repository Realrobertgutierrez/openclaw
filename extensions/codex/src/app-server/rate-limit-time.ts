/** Human-readable Codex quota reset times; no account or routing decisions. */
const ONE_SECOND_MS = 1000;
const ONE_MINUTE_MS = 60_000;
const ONE_HOUR_MS = 60 * ONE_MINUTE_MS;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;

export function hasWeeklyResetGap(primaryResetMs: number | undefined, secondaryResetMs: number) {
  return (
    primaryResetMs !== undefined &&
    primaryResetMs > 0 &&
    secondaryResetMs - primaryResetMs >= 3 * ONE_DAY_MS
  );
}

const CODEX_RETRY_ADVICE =
  /\b(?:please\s+)?try again\s+((?:at|in)\s+(?:[^.!?\n]|\.(?=\d))+|tomorrow\b(?:[^.!?\n]|\.(?=\d))*)(?:[.!?]|$)/iu;

export function extractCodexRetryHint(message: string | undefined): string | undefined {
  return message?.match(CODEX_RETRY_ADVICE)?.[1]?.trim();
}

export function stripCodexRetryAdvice(message: string | null | undefined): string | undefined {
  return (
    message
      ?.replace(new RegExp(CODEX_RETRY_ADVICE, "giu"), "")
      .replace(/\bretry(?:[- ]after\b\s*:?\s*| in\s+)(?:[^.!?\n;]|\.(?=\d))+(?:[.!?;]|$)/giu, "")
      .trim() || undefined
  );
}

/** Render the measured wait without turning a lower bound into a promise. */
export function formatCodexQuotaRetryGuidance(params: {
  message: string | undefined;
  nextResetAt: number | undefined;
  minimumResetAt: number | undefined;
  blockingReason: string | undefined;
  creditDepleted?: boolean;
  nowMs: number;
}): string {
  const { message, nextResetAt, minimumResetAt, blockingReason, creditDepleted, nowMs } = params;
  const codexRetryHint = extractCodexRetryHint(message);
  const parts = ["Codex reported a usage or quota limit."];
  // The terminal projection keeps bounded retry advice. Do not repeat arbitrary
  // native prose when the separate, confirmed credit diagnosis is available.
  const explanation = creditDepleted
    ? undefined
    : minimumResetAt === undefined
      ? message
      : message?.replace(CODEX_RETRY_ADVICE, "").trim();
  if (explanation) {
    parts.push(explanation);
  }
  let recoveryAction = "Check the active account's usage and billing details";
  if (minimumResetAt !== undefined) {
    parts.push(
      `Wait at least ${formatRelativeDuration(minimumResetAt - nowMs)}; the full reset time is unknown.`,
    );
    recoveryAction = "Check quota again after that time";
  } else if (nextResetAt !== undefined) {
    parts.push(
      `Next reset in ${formatRelativeDuration(nextResetAt - nowMs)}, ${formatCalendarResetTime(nextResetAt, nowMs)}.`,
    );
    recoveryAction = "Wait until the reset time";
  } else if (codexRetryHint && !creditDepleted) {
    parts.push(`Codex says to try again ${codexRetryHint}.`);
    recoveryAction = "Wait until the retry time";
  } else {
    if (blockingReason) {
      parts.push(`Your ${blockingReason}.`);
    }
    parts.push("OpenClaw could not determine a reset time from Codex.");
  }
  if (creditDepleted) {
    parts.push("Workspace credits are depleted.");
    recoveryAction =
      nextResetAt !== undefined || minimumResetAt !== undefined
        ? `${recoveryAction} and restore workspace credits`
        : "Restore workspace credits";
  }
  parts.push(
    `${recoveryAction}, use another Codex account if available, or switch to another configured model/provider.`,
  );
  return parts.join(" ");
}

export function formatCalendarResetTime(resetsAtMs: number, nowMs: number): string {
  const resetDate = new Date(resetsAtMs);
  const resetParts = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    ...(resetDate.getFullYear() === new Date(nowMs).getFullYear() ? {} : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).formatToParts(resetDate);
  const part = (type: Intl.DateTimeFormatPartTypes): string | undefined =>
    resetParts.find((entry) => entry.type === type)?.value;
  const dateParts = [part("month"), part("day"), part("year")].filter(Boolean);
  const day =
    dateParts.length > 1 ? `${dateParts[0]} ${dateParts.slice(1).join(", ")}` : dateParts[0];
  const time = [part("hour"), part("minute")].filter(Boolean).join(":");
  const dayPeriod = part("dayPeriod");
  const timeZone = part("timeZoneName");
  return [day, "at", [time, dayPeriod, timeZone].filter(Boolean).join(" ")]
    .filter(Boolean)
    .join(" ");
}

export function formatRelativeDuration(durationMs: number): string {
  const safeMs = Math.max(1_000, durationMs);
  if (safeMs < ONE_MINUTE_MS) {
    return `${Math.ceil(safeMs / 1000)} seconds`;
  }
  const [unitMs, unit] =
    safeMs < ONE_HOUR_MS
      ? ([ONE_MINUTE_MS, "minute"] as const)
      : safeMs < ONE_DAY_MS
        ? ([ONE_HOUR_MS, "hour"] as const)
        : ([ONE_DAY_MS, "day"] as const);
  const count = Math.ceil(safeMs / unitMs);
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

export function formatResetDuration(resetsAtMs: number, nowMs: number): string {
  const durationMs =
    Math.round(Math.max(ONE_SECOND_MS, resetsAtMs - nowMs) / ONE_SECOND_MS) * ONE_SECOND_MS;
  const days = Math.floor(durationMs / ONE_DAY_MS);
  const hours = Math.floor((durationMs % ONE_DAY_MS) / ONE_HOUR_MS);
  const minutes = Math.floor((durationMs % ONE_HOUR_MS) / ONE_MINUTE_MS);
  const seconds = Math.floor((durationMs % ONE_MINUTE_MS) / ONE_SECOND_MS);
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  return `${seconds}s`;
}
