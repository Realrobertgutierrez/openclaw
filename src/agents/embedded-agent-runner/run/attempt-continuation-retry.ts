import { prepareAgentContinuationRetrySettings } from "../../agent-project-settings-prepared.js";
import { readNativeRateLimitFailure } from "../../harness/errors.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

type RetrySettingsInput = Parameters<typeof prepareAgentContinuationRetrySettings>[0];

/** Capture one native owner's admitted local settings before execution, then project once. */
export function createAttemptContinuationRetryCount(
  params: { config?: RetrySettingsInput["cfg"] },
  runtime: Pick<RetrySettingsInput, "pluginMetadataSnapshot"> & {
    pluginHarnessOwnsTransport: boolean;
  },
  scope: Pick<RetrySettingsInput, "sessionId" | "agentDir">,
  assertActive: () => void,
) {
  let settings: ReturnType<typeof prepareAgentContinuationRetrySettings> | undefined;
  let preparedCwd: string | undefined;
  const prepareContinuationRetryCount = ({ cwd }: { cwd: string }) => {
    assertActive();
    if (preparedCwd !== undefined) {
      if (preparedCwd !== cwd) {
        throw new Error("Native execution cwd changed after continuation retry preparation");
      }
      return;
    }
    // Freeze absence too: in-turn settings edits cannot change this attempt's budget.
    settings = prepareAgentContinuationRetrySettings({
      ...scope,
      cwd,
      cfg: params.config,
      pluginMetadataSnapshot: runtime.pluginMetadataSnapshot,
    });
    preparedCwd = cwd;
  };
  return {
    capability: runtime.pluginHarnessOwnsTransport ? { prepareContinuationRetryCount } : {},
    applyTo: (attempt: EmbeddedRunAttemptResult) => {
      if (settings?.maxRetries !== undefined) {
        attempt.providerRetryMaxRetries = settings.maxRetries;
      }
      // The host waits for a typed native route refusal (such as Codex Reserve).
      // This cap does not change native request pacing or other native outcomes.
      if (
        settings?.maxRetryDelayMs !== undefined &&
        attempt.terminal.kind === "failed" &&
        readNativeRateLimitFailure(attempt.terminal.error)?.kind === "route"
      ) {
        attempt.providerRetryMaxDelayMs = settings.maxRetryDelayMs;
      }
    },
  };
}
