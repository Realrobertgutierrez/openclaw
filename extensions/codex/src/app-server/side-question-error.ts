import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
import { readRecentCodexRateLimits } from "./rate-limit-cache.js";
import { formatCodexUsageLimitErrorMessage, resolveCodexTurnReserveBlock } from "./rate-limits.js";

export function formatCodexSideQuestionError(
  params: JsonObject,
  client: CodexAppServerClient,
  rateLimitsAtFailure: JsonValue | undefined,
): Error {
  const error = isJsonObject(params.error) ? params.error : undefined;
  const message =
    formatCodexUsageLimitErrorMessage({
      message: error ? readString(error, "message") : undefined,
      codexErrorInfo: error?.codexErrorInfo,
      rateLimits: readRecentCodexRateLimits(client),
      // A recent account snapshot can explain ordinary usage, but only this
      // turn's evidence can attribute its refusal to Reserve.
      turnReserveBlock: resolveCodexTurnReserveBlock([rateLimitsAtFailure]),
    }) ??
    (error ? (readString(error, "message") ?? readString(error, "error")) : undefined) ??
    readString(params, "message") ??
    "Codex /btw side thread failed.";
  return new Error(formatErrorMessage(message));
}
