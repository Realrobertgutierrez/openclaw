import {
  recordNativeRateLimitFailure,
  type resolveCodexAccountSettlement,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  AgentHarnessModelRequestPolicyError,
  AgentHarnessRuntimeUpdateRequiredError,
  embeddedAgentLog,
  formatErrorMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexAppServerAuthHandoff } from "./auth-types.js";
import { readCodexAppServerAuthHandoff } from "./client-runtime.js";
import type { CodexAppServerClient } from "./client.js";
import { resolveMacOSDesktopCodexAppPathCandidates } from "./desktop-app-paths.js";
import {
  isJsonObject,
  type CodexServerNotification,
  type CodexTurnFailureRateLimits,
  type JsonValue,
} from "./protocol.js";
import { readCodexUsageLimitAccountEvidence } from "./rate-limit-account-read.js";
import { projectCodexAccountWindows } from "./rate-limit-account-windows.js";
import type { CodexAccountBillingObservation } from "./rate-limit-billing.js";
import {
  confirmsMeasuredCodexAccountCapacity,
  isUntimedCodexAccountRead,
  readCodexTurnReserveNotification,
  readRecentCodexRateLimitState,
  reconcileCodexAccountObservation,
  rememberCodexInlineAccountObservation,
  rememberCodexSpendControl,
  selectCodexTurnAccountObservation,
  type CodexRateLimitObservation,
  type CodexTurnRateLimitCheckpoint,
} from "./rate-limit-cache.js";
import { stripCodexRetryAdvice } from "./rate-limit-time.js";
import {
  coversCodexAccountRateLimitWindows,
  isUnresolvedCodexAccountExhaustion,
  isUntimedCodexRateLimitCause,
  readCodexAccountWindows,
  formatCodexUsageLimitErrorMessage,
  readCodexAccountSnapshot,
  readCodexRateLimitReachedType,
  resolveCodexAccountUsageLimitResetAtMs,
  resolveCodexTurnReserveBlock,
  selectSnapshotBlockingReset,
} from "./rate-limits.js";
import { CodexAppServerRpcError } from "./rpc-error.js";
import { getSharedCodexAppServerClientState } from "./shared-client-lifecycle.js";
import type { CodexThreadRouteReservation } from "./turn-router.types.js";

/** The running Codex and who owns updating it, captured from the client that ran the turn. */
export type CodexRuntimeUpdateFacts = {
  serverVersion?: string;
  source?: "global" | "desktop" | "config" | "env" | "remote";
  /** Configured command path, or the desktop app that supplied Codex. */
  command?: string;
};

export function readCodexRuntimeUpdateFacts(client: CodexAppServerClient): CodexRuntimeUpdateFacts {
  const start = getSharedCodexAppServerClientState().startMetadata.get(client)?.startOptions;
  const serverVersion = client.getServerVersion();
  if (start && start.transport !== "stdio") {
    return { serverVersion, source: "remote" };
  }
  // Configured commands win over PATH Codex, so updating global Codex would not help.
  if (start?.commandSource === "config" || start?.commandSource === "env") {
    return { serverVersion, source: start.commandSource, command: start.command };
  }
  // Desktop-first selection never consults PATH Codex while the desktop app is present.
  const desktopApp =
    start?.commandSource === "resolved-managed"
      ? resolveMacOSDesktopCodexAppPathCandidates().find(
          (candidate) => candidate.appServerCommandPath === start.command,
        )
      : undefined;
  if (desktopApp) {
    return { serverVersion, source: "desktop", command: desktopApp.appName.replace(/\.app$/, "") };
  }
  return { serverVersion, source: "global" };
}

function formatCodexUpdateInstruction(facts: CodexRuntimeUpdateFacts): string {
  switch (facts.source) {
    case "remote":
      return "Update the Codex app-server this Gateway connects to, then restart it.";
    case "desktop":
      return `Update the ${facts.command} desktop app, which provides this Codex, then restart the Gateway.`;
    case "config":
      return `Update the Codex at ${facts.command} (set by plugins.entries.codex.config.appServer.command), then restart the Gateway.`;
    case "env":
      return `Update the Codex at ${facts.command} (set by OPENCLAW_CODEX_APP_SERVER_BIN), then restart the Gateway.`;
    default:
      return 'Update your global Codex with "npm i -g @openai/codex", then restart the Gateway.';
  }
}

const CODEX_SETTLED_QUOTA_BILLING_PROBE_TIMEOUT_MS = 250;

type CodexUsageLimitErrorSource = {
  message?: string | null;
  codexErrorInfo?: JsonValue | null;
  rateLimits?: JsonValue;
  reserveNotice?: JsonValue;
  reserveRefusalOrder?: number;
  turnStartReceipt?: CodexTurnRateLimitCheckpoint;
  // A captured absence is also authoritative; account refresh only updates guidance and quota.
  nativeRateLimitReachedType: string | undefined;
  rateLimitsForProfile?: CodexRateLimitObservation;
};

type CodexUsageLimitErrorResult = {
  message: string;
  promptError: Error & { readonly code?: string };
  rateLimitsForProfile?: CodexRateLimitObservation;
  accountBilling?: CodexAccountBillingObservation;
  authHandoff?: CodexAppServerAuthHandoff;
  reserveRefusal?: "blocked" | "recovered";
  reserveRetry?: { retryAt?: number; nativeMessage?: string };
};

// HTTP 429 alone is not subscription exhaustion and must not inherit its reset cooldown.
// `code` is Codex's typed rateLimitReachedType; the OpenAI provider classifies it.
export class CodexUsageLimitPromptError extends Error {
  readonly status = 429;

  constructor(
    message: string,
    readonly nativeMessage?: string | null,
    readonly code?: string,
    readonly rateLimitsAtFailure?: CodexTurnFailureRateLimits,
  ) {
    super(message);
  }
}

export function resolveCodexPromptError(
  source: Pick<CodexUsageLimitErrorSource, "message" | "codexErrorInfo" | "rateLimits"> & {
    rateLimitsAtFailure?: CodexTurnFailureRateLimits;
  },
  runtime: { model: string } & CodexRuntimeUpdateFacts,
): string | Error | undefined {
  const rateLimits = source.rateLimitsAtFailure?.rateLimits ?? source.rateLimits;
  const usageLimitMessage = formatCodexUsageLimitErrorMessage({ ...source, rateLimits });
  if (usageLimitMessage) {
    return new CodexUsageLimitPromptError(
      usageLimitMessage,
      source.message,
      readCodexRateLimitReachedType(rateLimits),
      source.rateLimitsAtFailure ?? (rateLimits === undefined ? undefined : { rateLimits }),
    );
  }
  // Native retry exhaustion is not a permanent model/configuration failure.
  // Preserve the provider facts before terminal projection drops the native envelope.
  const info = source.codexErrorInfo;
  let status =
    info === "rateLimitExceeded"
      ? 429
      : info === "serverOverloaded"
        ? 503
        : info === "internalServerError"
          ? 500
          : undefined;
  if (isJsonObject(info)) {
    for (const variant of [
      "httpConnectionFailed",
      "responseStreamConnectionFailed",
      "responseStreamDisconnected",
      "responseTooManyFailedAttempts",
    ]) {
      const detail = info[variant];
      if (isJsonObject(detail) && typeof detail.httpStatusCode === "number") {
        status = detail.httpStatusCode;
        break;
      }
    }
  }
  if (
    isJsonObject(info) &&
    Object.keys(info).length === 1 &&
    isJsonObject(info.httpConnectionFailed) &&
    info.httpConnectionFailed.httpStatusCode === 403 &&
    isRequestPolicyDenial(source.message)
  ) {
    return new AgentHarnessModelRequestPolicyError();
  }
  if (isChatGptModelVersionError(source.message, info)) {
    const version = runtime.serverVersion ? ` than ${runtime.serverVersion}` : "";
    embeddedAgentLog.warn("codex app-server model requires a newer Codex", {
      ...runtime,
      nativeMessage: source.message,
    });
    return Object.assign(
      new AgentHarnessRuntimeUpdateRequiredError(
        `${runtime.model} needs a newer Codex${version}. ${formatCodexUpdateInstruction(runtime)} Or choose another model.`,
      ),
      { nativeMessage: source.message, ...(status === undefined ? {} : { status }) },
    );
  }
  return status === undefined
    ? (source.message ?? undefined)
    : Object.assign(new Error(source.message ?? "codex app-server error"), {
        status,
        ...(info === "serverOverloaded" ? { code: "OVERLOADED" } : {}),
      });
}

function isChatGptModelVersionError(
  message: string | null | undefined,
  codexErrorInfo: JsonValue | null | undefined,
): boolean {
  const phrase = "not supported when using Codex with a ChatGPT account";
  if (!message?.includes(phrase)) {
    return false;
  }
  // Newer Codex versions preserve the provider code as this protocol variant.
  if (codexErrorInfo === "modelNotFound") {
    return true;
  }
  // Older binaries retain the HTTP response body in their native error text.
  const start = message.indexOf("{");
  const end = message.lastIndexOf("}");
  if (start === -1 || end < start) {
    return false;
  }
  try {
    const body: unknown = JSON.parse(message.slice(start, end + 1));
    return (
      isJsonObject(body) &&
      isJsonObject(body.error) &&
      body.error.code === "model_not_found" &&
      typeof body.error.message === "string" &&
      body.error.message.includes(phrase)
    );
  } catch {
    return false;
  }
}

function isRequestPolicyDenial(message: string | null | undefined): boolean {
  const prefix = "unexpected status 403 Forbidden: ";
  if (!message || message.length > 8_192 || !message.startsWith(prefix)) {
    return false;
  }
  const body = message.slice(prefix.length);
  // Parse one complete object before independently optional native transport metadata.
  for (let end = body.indexOf("}"); end !== -1; end = body.indexOf("}", end + 1)) {
    const suffix = body.slice(end + 1);
    if (
      suffix &&
      !/^, (?:url|cf-ray|request id|auth error|auth error code): [^\r\n]*$/.test(suffix)
    ) {
      continue;
    }
    try {
      const error: unknown = JSON.parse(body.slice(0, end + 1));
      return (
        isJsonObject(error) &&
        error.error === "middleware_denied" &&
        error.reason_code === "request_credential_denied" &&
        error.layer === "l7"
      );
    } catch {
      // A closing brace in a string or nested object is not the end of the envelope.
    }
  }
  return false;
}

export async function markCodexAuthProfileBlockedFromRateLimits(params: {
  settle?: ReturnType<typeof resolveCodexAccountSettlement>;
  failure: CodexUsageLimitErrorResult;
}): Promise<void> {
  const {
    rateLimitsForProfile: observation,
    accountBilling,
    promptError,
    reserveRetry,
  } = params.failure;
  const settledReset = resolveObservedAccountReset(observation);
  const blockedUntil =
    settledReset ??
    resolveObservedAccountReset(observation, "lower-bound") ??
    (observation?.confirmedAccountCapacity ? null : undefined);
  const confirmedCreditDepletion = accountBilling?.state === "depleted";
  const quota =
    observation && blockedUntil !== undefined
      ? {
          blockedUntil,
          observedAt: observation.observedAt,
          partialAccountQuota:
            (typeof blockedUntil === "number" && settledReset === undefined) ||
            !hasCompleteAccountCoverage(observation),
        }
      : undefined;
  if (params.settle && (quota || accountBilling)) {
    try {
      await params.settle({
        quota,
        billing: accountBilling,
        promptError,
        authHandoff: params.failure.authHandoff,
      });
    } catch (error) {
      embeddedAgentLog.debug("failed to record Codex app-server quota for auth profile", {
        error: formatErrorMessage(error),
      });
    }
  }
  // An ordinary billing observation must not classify or time a Reserve retry.
  if (reserveRetry) {
    recordNativeRateLimitFailure(promptError, {
      kind: "route",
      ...reserveRetry,
      billingFallbackObservedAt: confirmedCreditDepletion ? accountBilling.observedAt : undefined,
    });
  } else if (typeof blockedUntil === "number" || confirmedCreditDepletion) {
    recordNativeRateLimitFailure(promptError, {
      kind: "account",
      reason: confirmedCreditDepletion ? "billing" : undefined,
    });
  }
}

function resolveObservedSpendingState(
  newer: CodexRateLimitObservation | undefined,
  prior: boolean | undefined,
): boolean | undefined {
  // Sparse observations inherit cache history, not a new provider decision.
  return newer?.reportedSpendControlReached ?? prior ?? newer?.spendControlReached;
}

function hasCompleteAccountCoverage(observation: CodexRateLimitObservation): boolean {
  return (
    !observation.minimumResetOnly &&
    (observation.completeAccountCoverage === true ||
      coversCodexAccountRateLimitWindows(observation.value))
  );
}

function resolveObservedAccountReset(
  observation: CodexRateLimitObservation | undefined,
  authority?: "lower-bound",
  spendControlReached = observation?.spendControlReached,
) {
  if (authority !== "lower-bound" && observation && !hasCompleteAccountCoverage(observation)) {
    return undefined;
  }
  return resolveCodexAccountUsageLimitResetAtMs(
    observation?.value,
    undefined,
    spendControlReached,
    authority,
  );
}

export async function resolveCodexTurnStartError(params: {
  client: CodexAppServerClient;
  model: string;
  error: unknown;
  errorNotification?: CodexServerNotification;
  rateLimitsBeforeTurnStart?: CodexTurnRateLimitCheckpoint;
  turnRoute?: Pick<CodexThreadRouteReservation, "overlappedNativeTurn">;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CodexUsageLimitErrorResult | undefined> {
  const source = readCodexTurnStartUsageLimitErrorSource(
    params.client,
    params.error,
    params.errorNotification,
    params.rateLimitsBeforeTurnStart,
    params.turnRoute?.overlappedNativeTurn,
  );
  const usageLimit = await refreshCodexUsageLimitError({
    ...params,
    checkpoint: params.rateLimitsBeforeTurnStart,
    source,
  });
  if (usageLimit) {
    return usageLimit;
  }
  // Startup RPC errors carry the same provider facts as terminal notifications.
  // Normalize them before the generic runner loses the native error envelope.
  const promptError = resolveCodexPromptError(source, {
    model: params.model,
    ...readCodexRuntimeUpdateFacts(params.client),
  });
  return promptError instanceof Error ? { message: promptError.message, promptError } : undefined;
}

export async function refreshCodexUsageLimitPromptError(params: {
  client: CodexAppServerClient;
  promptError: unknown;
  checkpoint?: CodexTurnRateLimitCheckpoint;
  turnRoute?: Pick<CodexThreadRouteReservation, "overlappedNativeTurn">;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CodexUsageLimitErrorResult | undefined> {
  if (!(params.promptError instanceof CodexUsageLimitPromptError)) {
    return undefined;
  }
  return refreshCodexUsageLimitError({
    ...params,
    source: {
      // Refresh from the native cause, never from our already formatted guidance.
      message: params.promptError.nativeMessage,
      nativeRateLimitReachedType: params.promptError.code,
      codexErrorInfo: "usageLimitExceeded",
      reserveNotice: params.promptError.rateLimitsAtFailure?.rateLimits,
      reserveRefusalOrder: params.promptError.rateLimitsAtFailure?.reserveRefusalOrder,
    },
  });
}

async function refreshCodexUsageLimitError(params: {
  client: CodexAppServerClient;
  source: CodexUsageLimitErrorSource;
  checkpoint?: CodexTurnRateLimitCheckpoint;
  turnRoute?: Pick<CodexThreadRouteReservation, "overlappedNativeTurn">;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CodexUsageLimitErrorResult | undefined> {
  const authHandoff = readCodexAppServerAuthHandoff(params.client);
  const cached = readRecentCodexRateLimitState(params.client);
  const sourceObservation =
    params.source.rateLimitsForProfile ??
    selectCodexTurnAccountObservation(cached, params.checkpoint);
  const priorSpendControlReached =
    sourceObservation?.spendControlReached ??
    cached?.spendControlReached ??
    readCodexAccountSnapshot(params.source.rateLimits)?.spendControlReached;
  const initial = sourceObservation && {
    ...sourceObservation,
    spendControlReached: priorSpendControlReached,
  };
  if (params.source.codexErrorInfo !== "usageLimitExceeded") {
    return undefined;
  }
  // An explicitly typed inline account refusal owns startup even if a Reserve notice was nearby.
  const inlineReserve = resolveCodexTurnReserveBlock([params.source.rateLimits]);
  const inlineReserveRefusal = inlineReserve?.rateLimitReachedType != null;
  const initialReserve = readCodexAccountSnapshot(params.source.rateLimits)?.rateLimitReachedType
    ? []
    : inlineReserveRefusal
      ? [params.source.rateLimits]
      : [params.source.reserveNotice, params.source.rateLimits];
  // A later notice can refine timing but cannot change the failed turn's route.
  const reserveRefused = resolveCodexTurnReserveBlock(initialReserve);
  const hasExactAccountDeadline = resolveObservedAccountReset(initial) !== undefined;
  // Give a direct billing reply a chance without delaying a fallback whose quota is settled.
  const settledOrdinaryQuota =
    hasExactAccountDeadline &&
    !reserveRefused &&
    !isUntimedCodexRateLimitCause(params.source.nativeRateLimitReachedType);
  const accountRead = await readCodexUsageLimitAccountEvidence(
    params,
    settledOrdinaryQuota ? CODEX_SETTLED_QUOTA_BILLING_PROBE_TIMEOUT_MS : undefined,
  );
  const refreshed = accountRead?.observation;
  const latest = readRecentCodexRateLimitState(params.client);
  const initialObservation =
    initial && !hasExactAccountDeadline
      ? (reconcileCodexAccountObservation(latest, initial) ?? initial)
      : initial;
  const spending = resolveObservedSpendingState(refreshed, priorSpendControlReached);
  const completeRefresh =
    refreshed && hasCompleteAccountCoverage(refreshed) ? refreshed : undefined;
  const confirmedCapacity =
    completeRefresh?.fromAccountRead &&
    confirmsMeasuredCodexAccountCapacity(completeRefresh.value, spending);
  const refreshSettles =
    completeRefresh &&
    (confirmedCapacity ||
      resolveObservedAccountReset(completeRefresh, undefined, spending) !== undefined);
  // Even an incomplete refresh may extend an earlier bound, while spending
  // status independently determines whether either meter still gives timing.
  const turnBound = resolveObservedAccountReset(initialObservation, "lower-bound", spending) ?? 0;
  const readBound = resolveObservedAccountReset(refreshed, "lower-bound", spending) ?? 0;
  const keepInitial =
    initialObservation !== undefined &&
    !refreshSettles &&
    (hasExactAccountDeadline
      ? turnBound >= readBound
      : !isUntimedCodexAccountRead(refreshed) && turnBound > readBound);
  const selected = keepInitial ? initialObservation : (refreshed ?? initialObservation);
  // Partial evidence establishes only a lower bound. The same coverage rule
  // gates exact retry guidance and permission to replace a durable hold.
  const now = Date.now();
  const settledObservation =
    selected &&
    !refreshSettles &&
    ((hasExactAccountDeadline
      ? !keepInitial
      : !hasCompleteAccountCoverage(selected) ||
        initialObservation?.minimumResetOnly ||
        refreshed?.minimumResetOnly) ||
      [initialObservation?.value, refreshed?.value].some((value) =>
        readCodexAccountWindows(value).some(({ window }) =>
          isUnresolvedCodexAccountExhaustion(window, now),
        ),
      ))
      ? { ...selected, minimumResetOnly: true as const }
      : selected;
  const reserveCheckpoint =
    (inlineReserveRefusal ? params.source.turnStartReceipt : undefined) ?? params.checkpoint;
  const reserveRead = accountRead?.reserveRead;
  const afterRead = reserveRead?.checkpoint ?? reserveCheckpoint;
  const notices = params.turnRoute?.overlappedNativeTurn ? undefined : latest;
  const turnReserveBlock = reserveRefused
    ? resolveCodexTurnReserveBlock(
        [
          readCodexTurnReserveNotification(notices, afterRead),
          reserveRead?.value,
          reserveRead &&
            readCodexTurnReserveNotification(notices, reserveCheckpoint, afterRead?.order),
          ...initialReserve,
        ],
        reserveRead?.recovered === true ||
          (notices?.reserveRecoveryOrder ?? 0) > (afterRead?.order ?? Infinity),
      )
    : reserveRefused;
  const reserveRefusal = reserveRefused ? (turnReserveBlock ? "blocked" : "recovered") : undefined;
  const reserveResetAt = turnReserveBlock
    ? selectSnapshotBlockingReset(turnReserveBlock, now, undefined, "lower-bound")?.resetsAtMs
    : undefined;
  // Retry prose belongs to the original refusal, not a new deadline or a newer typed refusal.
  const newerRefusal =
    (notices?.reserveEvidence?.rateLimitReachedType?.order ?? 0) >
      (params.source.reserveRefusalOrder ??
        cached?.reserveEvidence?.rateLimitReachedType?.order ??
        0) || reserveRead?.typedRefusal === true;
  const nativeMessage =
    reserveRefused &&
    (newerRefusal ||
      reserveResetAt !==
        selectSnapshotBlockingReset(reserveRefused, now, undefined, "lower-bound")?.resetsAtMs)
      ? undefined
      : reserveResetAt === undefined
        ? params.source.message
        : stripCodexRetryAdvice(params.source.message);
  const message =
    reserveRefusal === "recovered"
      ? "Codex reported that Reserve has recovered. Retry the request."
      : formatCodexUsageLimitErrorMessage({
          ...params.source,
          message: nativeMessage,
          rateLimits:
            settledObservation?.value ?? (params.checkpoint ? undefined : params.source.rateLimits),
          nowMs: now,
          turnReserveBlock,
          knownSpendControlReached: spending,
          rateLimitsAuthoritative: !keepInitial && confirmedCapacity === true,
          minimumResetOnly: settledObservation?.minimumResetOnly,
          creditDepleted: !reserveRefusal && accountRead?.billing?.state === "depleted",
        });
  if (!message) {
    return undefined;
  }
  const promptError = new CodexUsageLimitPromptError(
    message,
    nativeMessage,
    params.source.nativeRateLimitReachedType,
  );
  return {
    message,
    reserveRefusal,
    reserveRetry: reserveRefusal
      ? {
          // Recovery removes the Reserve wait, not the turn's Reserve attribution.
          retryAt: turnReserveBlock ? reserveResetAt : now,
          nativeMessage:
            turnReserveBlock && reserveResetAt === undefined
              ? (nativeMessage ?? undefined)
              : undefined,
        }
      : undefined,
    promptError,
    accountBilling: accountRead?.billing,
    authHandoff,
    rateLimitsForProfile: settledObservation
      ? {
          ...settledObservation,
          spendControlReached: spending,
          ...(!keepInitial && confirmedCapacity ? { confirmedAccountCapacity: true } : {}),
        }
      : undefined,
  };
}

function readTurnQuotaNotice(
  cached: ReturnType<typeof readRecentCodexRateLimitState>,
  checkpoint: CodexTurnRateLimitCheckpoint | undefined,
) {
  if (!checkpoint) {
    return {};
  }
  const ordinary = cached?.accountRefusalNotice;
  const billing = cached?.namedBillingRefusalNotice;
  const latest = billing && billing.order > (ordinary?.order ?? 0) ? billing : ordinary;
  const currentOrdinary = latest?.code && latest.order > checkpoint.order ? latest : undefined;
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
  return { ordinaryCode: currentOrdinary?.code };
}

/** Project only observations from this failed turn, never the display cache. */
export function readCodexTurnRateLimits(
  client: CodexAppServerClient,
  checkpoint: CodexTurnRateLimitCheckpoint | undefined,
  overlappedNativeTurn = false,
): CodexTurnFailureRateLimits | undefined {
  // On overlap, anonymous notices inform account settlement, not this turn's failure.
  if (overlappedNativeTurn) {
    return undefined;
  }
  const cached = readRecentCodexRateLimitState(client);
  const { reserve, ordinaryCode } = readTurnQuotaNotice(cached, checkpoint);
  if (reserve) {
    return {
      rateLimits: { rateLimits: reserve },
      reserveRefusalOrder: cached?.reserveEvidence?.rateLimitReachedType?.order ?? 0,
    };
  }
  if (ordinaryCode) {
    return { rateLimits: { rateLimits: { limitId: "codex", rateLimitReachedType: ordinaryCode } } };
  }
  const account = selectCodexTurnAccountObservation(cached, checkpoint);
  return account && { rateLimits: projectCodexAccountWindows(account.value) };
}

function readCodexTurnStartUsageLimitErrorSource(
  client: CodexAppServerClient,
  error: unknown,
  errorNotification: CodexServerNotification | undefined,
  beforeTurnStart: CodexTurnRateLimitCheckpoint | undefined,
  overlappedNativeTurn = false,
): CodexUsageLimitErrorSource {
  const notificationError = readCodexErrorNotification(errorNotification);
  const errorPayload = readCodexErrorPayload(error);
  const cached = readRecentCodexRateLimitState(client);
  // Explicit RPC failures own their facts; unbound notices only enrich a matching local error.
  const source =
    !(error instanceof CodexAppServerRpcError) &&
    notificationError?.codexErrorInfo != null &&
    errorPayload.codexErrorInfo == null &&
    notificationError.message === errorPayload.message
      ? notificationError
      : errorPayload;
  // The inline quota can have been sampled when startup began. An ordinary
  // observation from after that checkpoint supplies timing, not the error cause.
  const newerAccount = selectCodexTurnAccountObservation(
    cached,
    beforeTurnStart,
    errorPayload.rateLimits,
  );
  const inlineSpendControlReached = readCodexAccountSnapshot(
    errorPayload.rateLimits,
  )?.spendControlReached;
  const settledSpendControlReached =
    source.codexErrorInfo === "usageLimitExceeded" &&
    beforeTurnStart &&
    inlineSpendControlReached !== undefined
      ? rememberCodexSpendControl(client, inlineSpendControlReached, beforeTurnStart)
      : inlineSpendControlReached;
  const inlineAccount =
    !newerAccount &&
    source.codexErrorInfo === "usageLimitExceeded" &&
    errorPayload.rateLimits !== undefined &&
    beforeTurnStart
      ? rememberCodexInlineAccountObservation(client, {
          value: errorPayload.rateLimits,
          observedAt: beforeTurnStart.requestedAt,
          order: beforeTurnStart.order,
          spendControlReached: settledSpendControlReached ?? cached?.spendControlReached,
          reportedSpendControlReached: inlineSpendControlReached,
        })
      : undefined;
  // Inline failures own their code. Without one, only the failed turn's
  // Reserve or ordinary notice can explain the refusal, not the merged cache.
  const { reserve: reserveNotice, ordinaryCode } = overlappedNativeTurn
    ? {}
    : readTurnQuotaNotice(cached, beforeTurnStart);
  const nativeRateLimitReachedType =
    errorPayload.rateLimits !== undefined
      ? readCodexRateLimitReachedType(errorPayload.rateLimits)
      : reserveNotice
        ? readCodexRateLimitReachedType(reserveNotice)
        : ordinaryCode;
  return {
    message: source.message,
    codexErrorInfo: source.codexErrorInfo,
    nativeRateLimitReachedType,
    rateLimits: errorPayload.rateLimits,
    reserveNotice,
    turnStartReceipt: error instanceof CodexAppServerRpcError ? error.turnStartReceipt : undefined,
    rateLimitsForProfile: newerAccount
      ? {
          ...newerAccount,
          spendControlReached: resolveObservedSpendingState(
            newerAccount,
            settledSpendControlReached,
          ),
        }
      : inlineAccount,
  };
}

function readCodexErrorNotification(
  notification: CodexServerNotification | undefined,
): { message?: string; codexErrorInfo?: JsonValue | null } | undefined {
  if (
    notification?.method !== "error" ||
    !isJsonObject(notification.params) ||
    notification.params.willRetry === true
  ) {
    return undefined;
  }
  const error = notification.params.error;
  return isJsonObject(error)
    ? {
        message: readString(error, "message"),
        codexErrorInfo: error.codexErrorInfo,
      }
    : undefined;
}

function readCodexErrorPayload(error: unknown): {
  message?: string;
  codexErrorInfo?: JsonValue | null;
  rateLimits?: JsonValue;
} {
  const message = error instanceof Error ? error.message : undefined;
  if (!error || typeof error !== "object" || !("data" in error)) {
    return { message };
  }
  const data = error.data;
  if (!isJsonObject(data)) {
    return { message };
  }
  const nestedError = isJsonObject(data.error) ? data.error : data;
  const rateLimits = nestedError.rateLimits ?? data.rateLimits;
  return {
    message: readString(nestedError, "message") ?? message,
    codexErrorInfo: nestedError.codexErrorInfo,
    rateLimits,
  };
}
