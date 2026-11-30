import { embeddedAgentLog, formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { CODEX_CONTROL_METHODS } from "./capabilities.js";
import type { CodexAppServerClient } from "./client.js";
import type { JsonValue } from "./protocol.js";
import {
  acceptCodexBillingEvidence,
  type CodexAccountBillingObservation,
} from "./rate-limit-billing.js";
import {
  captureCodexRateLimitCheckpoint,
  readCodexTurnOrdinaryRefusal,
  readCodexTurnReserveNotification,
  type readRecentCodexRateLimitState,
  rememberCodexRateLimitsRead,
  type CodexRateLimitObservation,
  type CodexTurnRateLimitCheckpoint,
} from "./rate-limit-cache.js";
import {
  collectCodexRateLimitSnapshots,
  isReserveSnapshot,
  resolveCodexTurnReserveBlock,
} from "./rate-limits.js";

const CODEX_USAGE_LIMIT_RATE_LIMIT_REFRESH_TIMEOUT_MS = 5_000;

export function readCodexTurnQuotaNotice(
  cached: ReturnType<typeof readRecentCodexRateLimitState>,
  checkpoint: CodexTurnRateLimitCheckpoint | undefined,
) {
  if (!checkpoint) {
    return {};
  }
  const currentOrdinary = readCodexTurnOrdinaryRefusal(cached, checkpoint);
  const reserve = readCodexTurnReserveNotification(
    cached,
    currentOrdinary ? { ...checkpoint, order: currentOrdinary.order } : checkpoint,
  );
  const reserveBlock = reserve && resolveCodexTurnReserveBlock([reserve]);
  if (reserveBlock && (!currentOrdinary || reserveBlock.rateLimitReachedType != null)) {
    // A meter cannot replace an already-attributed ordinary refusal.
    return {
      reserve: currentOrdinary ? readCodexTurnReserveNotification(cached, checkpoint) : reserve,
    };
  }
  return { ordinary: currentOrdinary };
}

export async function readCodexUsageLimitAccountEvidence(
  params: { client: CodexAppServerClient; timeoutMs?: number; signal?: AbortSignal },
  ceilingMs = CODEX_USAGE_LIMIT_RATE_LIMIT_REFRESH_TIMEOUT_MS,
): Promise<
  | {
      observation?: CodexRateLimitObservation;
      billing?: CodexAccountBillingObservation;
      supersededBillingScopes?: readonly string[];
      reserveRead?: {
        checkpoint: CodexTurnRateLimitCheckpoint;
        value: JsonValue;
        recovered: boolean;
        typedRefusal: boolean;
      };
    }
  | undefined
> {
  if (params.signal?.aborted) {
    return undefined;
  }
  // The backend can sample quota before the app-server's reply arrives.
  const checkpoint = captureCodexRateLimitCheckpoint();
  try {
    const rateLimits = await params.client.request(CODEX_CONTROL_METHODS.rateLimits, undefined, {
      timeoutMs: resolveCodexUsageLimitRateLimitRefreshTimeoutMs(params.timeoutMs, ceilingMs),
      signal: params.signal,
    });
    const observation = rememberCodexRateLimitsRead(params.client, rateLimits, checkpoint);
    const reserve = collectCodexRateLimitSnapshots(rateLimits).find(isReserveSnapshot);
    // Only a complete healthy response can remove the already attributed Reserve wait.
    const primary = reserve?.primary?.usedPercent;
    const secondary = reserve?.secondary?.usedPercent;
    const recovered =
      !reserve?.rateLimitReachedType && (primary ?? 100) < 100 && (secondary ?? 100) < 100;
    const typedRefusal = reserve?.rateLimitReachedType === "rate_limit_reached";
    const refused = typedRefusal || (primary ?? 0) >= 100 || (secondary ?? 0) >= 100;
    return {
      observation,
      ...acceptCodexBillingEvidence(params.client, rateLimits, checkpoint),
      reserveRead:
        recovered || refused
          ? { checkpoint, value: rateLimits, recovered, typedRefusal }
          : undefined,
    };
  } catch (error) {
    embeddedAgentLog.debug("codex app-server rate-limit refresh failed after usage-limit error", {
      error: formatErrorMessage(error),
    });
    return params.signal?.aborted
      ? undefined
      : { observation: rememberCodexRateLimitsRead(params.client, undefined, checkpoint) };
  }
}

function resolveCodexUsageLimitRateLimitRefreshTimeoutMs(
  timeoutMs: number | undefined,
  ceilingMs: number,
): number {
  return timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0
    ? ceilingMs
    : Math.max(100, Math.min(timeoutMs, ceilingMs));
}
