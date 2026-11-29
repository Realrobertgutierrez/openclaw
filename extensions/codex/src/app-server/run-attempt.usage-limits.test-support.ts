import path from "node:path";
import { AgentHarnessModelRequestPolicyError } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  loadAuthProfileStoreWithoutExternalProfilesAsync,
  markAuthProfileBlockedUntil,
  saveAuthProfileStore,
} from "openclaw/plugin-sdk/agent-runtime";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { createMockPluginRegistry } from "openclaw/plugin-sdk/plugin-test-runtime";
import { updateAuthProfileStoreWithLock } from "openclaw/plugin-sdk/provider-auth";
import { awaitGateBeforeSettlement } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import type { JsonValue } from "./protocol.js";
import { turnCompleted } from "./protocol.test-helpers.js";
import {
  captureCodexRateLimitCheckpoint,
  rememberCodexRateLimitsRead,
} from "./rate-limit-cache.js";
import { CodexAppServerRpcError } from "./rpc-error.js";
import {
  createTestParams,
  createStartedThreadHarness,
  rateLimitsUpdated,
  runCodexAppServerAttempt,
  tempDir,
} from "./run-attempt-test-harness.js";
import { refreshCodexUsageLimitPromptError, resolveCodexPromptError } from "./usage-limit-error.js";

type Harness = ReturnType<typeof createStartedThreadHarness>;
type Result = Awaited<ReturnType<typeof runCodexAppServerAttempt>>;

function expectUsageLimitPromptError(result: Result): Error & { status: 429 } {
  const value = readAttemptTerminal(result).promptError;
  expect(value).toBeInstanceOf(Error);
  expect(value).toMatchObject({ status: 429 });
  return value as Error & { status: 429 };
}

function createUsageParams(agentDirectory?: string) {
  return Object.assign(createTestParams(), {
    ...(agentDirectory ? { agentDir: path.join(tempDir, agentDirectory) } : {}),
    authProfileId: "openai:work",
    authProfileStore: {
      version: 1,
      profiles: {
        "openai:work": {
          type: "oauth",
          provider: "openai",
          access: "placeholder",
          refresh: "placeholder",
          expires: Date.now() + 60_000,
        },
      },
    },
  } satisfies Partial<ReturnType<typeof createTestParams>>);
}

const usageError = {
  message: "You've reached your usage limit.",
  codexErrorInfo: "usageLimitExceeded",
};
function exhaustedLimit(resetsAt: number, limitId = "codex", windowDurationMins = 300) {
  return {
    limitId,
    primary: { usedPercent: 100, windowDurationMins, resetsAt },
    rateLimitReachedType: "rate_limit_reached",
  };
}
function throwUsageError(rateLimits?: JsonValue): never {
  const data = rateLimits === undefined ? usageError : { ...usageError, rateLimits };
  throw new CodexAppServerRpcError(
    { code: -32603, message: usageError.message, data },
    "turn/start",
  );
}
async function waitForRequest(
  harness: Harness,
  run: ReturnType<typeof runCodexAppServerAttempt>,
  method: string,
) {
  await awaitGateBeforeSettlement(
    harness.waitForMethod(method),
    run,
    `Codex attempt settled before ${method}`,
  );
}
function expectRateRead(harness: Harness, called: boolean) {
  expect(harness.requests.some(({ method }) => method === "account/rateLimits/read")).toBe(called);
}
function expectResetError(result: Result) {
  const error = expectUsageLimitPromptError(result);
  expect(error.message).toContain("Codex reported a usage or quota limit.");
  expect(error.message).toContain("Next reset in");
  return error;
}

export function registerCodexUsageLimitTests() {
  describe("runCodexAppServerAttempt usage limits", () => {
    it.each(["startup", "streamed"] as const)(
      "preserves the native quota cause through %s failure and unavailable account usage",
      async (phase) => {
        const error = {
          message: "Quota exceeded. Check your plan and billing details.",
          codexErrorInfo: "usageLimitExceeded",
        };
        const harness = createStartedThreadHarness(async (method) => {
          if (method === "turn/start" && phase === "startup") {
            throw Object.assign(new Error(error.message), { data: { error } });
          }
          if (method === "account/rateLimits/read") {
            throw new Error("account rate limits are unavailable for API key auth");
          }
          return undefined;
        });
        const params = createUsageParams();
        const run = runCodexAppServerAttempt(params);
        if (phase === "streamed") {
          await waitForRequest(harness, run, "turn/start");
          await harness.notify(turnCompleted({ id: "turn-1", status: "failed", error }));
        }
        const message = expectUsageLimitPromptError(await run).message;
        expect(message.split(error.message)).toHaveLength(2);
        expect(message).not.toMatch(/subscription usage limit|Next reset|Wait until/);
        expect(params.authProfileStore.usageStats?.["openai:work"]?.blockedUntil).toBeUndefined();
        expectRateRead(harness, true);
      },
    );

    it("keeps a confirmed denial through native finalization, history rows, and lifecycle events", async () => {
      const harness = createStartedThreadHarness(async () => undefined);
      const params = createUsageParams("model-policy-denial-agent");
      saveAuthProfileStore(params.authProfileStore, params.agentDir);
      const onAgentEvent = vi.fn();
      const run = runCodexAppServerAttempt({ ...params, onAgentEvent });
      await waitForRequest(harness, run, "turn/start");
      await harness.notify(rateLimitsUpdated(Math.ceil(Date.now() / 1000) + 120));
      await harness.notify({
        method: "item/agentMessage/delta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "message-1",
          delta: "Partial reply",
        },
      });
      const message =
        'unexpected status 403 Forbidden: {"error":"middleware_denied","reason_code":"request_credential_denied","layer":"l7","detail":"PRIVATE-BODY"}, request id: PRIVATE-ID';
      await harness.notify({
        method: "error",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          willRetry: false,
          error: { message, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 403 } } },
        },
      });
      await harness.notify(turnCompleted({ id: "turn-1", status: "failed", error: { message } }));
      const { lastAssistant } = await run;
      const expected =
        "The deployment rejected this model request. Ask the administrator to check the model access policy and request settings.";
      expect(lastAssistant).toMatchObject({
        stopReason: "error",
        errorCode: "model_request_policy_denied",
        errorMessage: expected,
      });
      expect(onAgentEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          stream: "lifecycle",
          data: expect.objectContaining({
            error: expected,
            errorObservation: expect.objectContaining({
              httpStatus: 403,
              providerErrorCode: "model_request_policy_denied",
            }),
          }),
        }),
      );
      expect(params.authProfileStore.usageStats?.["openai:work"]?.blockedUntil).toBeUndefined();
      expect(JSON.stringify(lastAssistant)).not.toContain("PRIVATE");
    });

    it.each([
      "incomplete",
      "retry",
      "other-turn",
      "notification-only",
      "rpc-overload",
      "rpc-invalid",
    ] as const)("uses coherent startup facts from %s", async (source) => {
      const willRetry = source === "retry";
      const notificationOnly = source === "notification-only";
      const rpcCode =
        source === "rpc-overload" ? -32001 : source === "rpc-invalid" ? -32602 : undefined;
      const message =
        'unexpected status 403 Forbidden: {"error":"middleware_denied","reason_code":"request_credential_denied","layer":"l7"}';
      // Identical text must not let a prior notice replace an explicit RPC rejection.
      const rpcMessage = source === "rpc-invalid" ? message : "ordinary RPC refusal";
      const harness: Harness = createStartedThreadHarness(async (method) => {
        if (method === "turn/start") {
          await harness.notify({
            method: "error",
            params: {
              threadId: "thread-1",
              turnId: source === "other-turn" || rpcCode !== undefined ? "previous-turn" : "turn-1",
              willRetry,
              error: {
                message,
                ...(source !== "incomplete"
                  ? { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 403 } } }
                  : {}),
              },
            },
          });
          if (rpcCode !== undefined) {
            throw new CodexAppServerRpcError({ code: rpcCode, message: rpcMessage }, "turn/start");
          }
          if (notificationOnly) {
            throw new Error(message);
          }
          throw Object.assign(new Error("ordinary RPC refusal"), {
            data: {
              error: {
                message: "ordinary RPC refusal",
                codexErrorInfo: {
                  httpConnectionFailed: { httpStatusCode: source === "incomplete" ? 403 : 401 },
                },
              },
            },
          });
        }
        return undefined;
      });
      const run = runCodexAppServerAttempt(createUsageParams());
      if (rpcCode !== undefined) {
        await expect(run).rejects.toMatchObject({ code: rpcCode, message: rpcMessage });
        return;
      }
      const result = await run;
      expect(readAttemptTerminal(result).promptError).toMatchObject({
        status: source === "incomplete" || notificationOnly ? 403 : 401,
      });
      expect(
        readAttemptTerminal(result).promptError instanceof AgentHarnessModelRequestPolicyError,
      ).toBe(notificationOnly);
      if (!notificationOnly) {
        expect(readAttemptTerminal(result).promptError).toMatchObject({
          message: "ordinary RPC refusal",
        });
      }
    });

    it.each([
      { codexErrorInfo: "rateLimitExceeded", status: 429 },
      { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, status: 429 },
      { codexErrorInfo: "serverOverloaded", status: 503 },
    ])(
      "preserves native startup provider facts: $codexErrorInfo",
      async ({ codexErrorInfo, status }) => {
        const message = "The model is not available.";
        const harness = createStartedThreadHarness(async (method) => {
          if (method === "turn/start") {
            throw Object.assign(new Error(message), {
              data: { error: { message, codexErrorInfo } },
            });
          }
          return undefined;
        });

        const params = createUsageParams();
        const result = await runCodexAppServerAttempt(params);
        expect(readAttemptTerminal(result).promptErrorSource).toBe("prompt");
        expect(readAttemptTerminal(result).promptError).toMatchObject({ message, status });
        expect(params.authProfileStore.usageStats?.["openai:work"]?.blockedUntil).toBeUndefined();
        expectRateRead(harness, false);
        expect(result.replayMetadata.replaySafe).toBe(true);
      },
    );

    it.each(["primary", "unrelated", "primary before inline quota"] as const)(
      "preserves reset details with a %s startup update",
      async (source) => {
        const resetsAt = Math.ceil(Date.now() / 1000) + 120;
        const primary = source !== "unrelated";
        const unrelated = {
          method: "account/rateLimits/updated",
          params: { rateLimits: exhaustedLimit(resetsAt + 60, "codex_other", 60) },
        };
        const harness: Harness = createStartedThreadHarness(async (method) => {
          if (method === "turn/start") {
            await harness.notify(primary ? rateLimitsUpdated(resetsAt, 20) : unrelated);
            if (source === "primary before inline quota") {
              throwUsageError({ rateLimits: exhaustedLimit(resetsAt + 5_400) });
            }
            throwUsageError();
          }
          return undefined;
        });
        if (!primary) {
          rememberCodexRateLimitsRead(harness.client, { rateLimits: exhaustedLimit(resetsAt) });
        }
        const params = createUsageParams(
          primary ? "startup-" + source.replaceAll(" ", "-") : undefined,
        );
        if (primary) {
          saveAuthProfileStore(params.authProfileStore, params.agentDir);
        }
        const result = await runCodexAppServerAttempt(params);
        if (primary) {
          expect(readAttemptTerminal(result).promptErrorSource).toBe("prompt");
          const error = expectResetError(result);
          expect(error.message).toContain(usageError.message);
          expectRateRead(harness, false);
          const persisted = await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir);
          expect(persisted.usageStats?.["openai:work"]).toMatchObject({
            blockedUntil: resetsAt * 1000,
            blockedSource: "codex_rate_limits",
          });
        } else {
          expect(expectUsageLimitPromptError(result).message).not.toContain("Next reset in");
          expect(params.authProfileStore.usageStats?.["openai:work"]?.blockedUntil).toBeUndefined();
        }
      },
    );

    it("keeps an inline spending cap when a timed ordinary read omits spending status", async () => {
      const now = Date.now();
      const resetsAt = Math.ceil(now / 1_000) + 120;
      const originalHold = now + 75 * 60_000;
      const params = createUsageParams("startup-inline-spending");
      saveAuthProfileStore(params.authProfileStore, params.agentDir);
      createStartedThreadHarness(async (method) => {
        if (method === "turn/start") {
          throwUsageError({ rateLimits: { limitId: "codex", spendControlReached: true } });
        }
        if (method === "account/rateLimits/read") {
          await updateAuthProfileStoreWithLock({
            agentDir: params.agentDir,
            profileId: "openai:work",
            updater: (store) => {
              store.usageStats ??= {};
              store.usageStats["openai:work"] = {
                blockedUntil: originalHold,
                blockedReason: "subscription_limit",
                blockedSource: "codex_rate_limits",
                lastAccountQuotaAt: now - 1000,
              };
              return true;
            },
          });
          return rateLimitsUpdated(resetsAt).params;
        }
        return undefined;
      });
      const failure = expectUsageLimitPromptError(await runCodexAppServerAttempt(params));
      expect(failure.message).not.toContain("Next reset");
      const persisted = await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir);
      expect(persisted.usageStats?.["openai:work"]?.blockedUntil).toBe(originalHold);
    });

    it("keeps the captured streamed billing cause when refreshing ordinary quota", async () => {
      const billing = "workspace_owner_credits_depleted";
      const capacity = { rateLimits: { limitId: "codex", primary: { usedPercent: 45 } } };
      const harness = createStartedThreadHarness(async (method) =>
        method === "account/rateLimits/read"
          ? { ...capacity, ordinaryUsageAllowed: true }
          : undefined,
      );
      const projected = resolveCodexPromptError(
        {
          ...usageError,
          rateLimits: { rateLimits: { limitId: "codex", rateLimitReachedType: billing } },
        },
        { model: "gpt-5.5" },
      );
      rememberCodexRateLimitsRead(harness.client, capacity);
      const refreshed = await refreshCodexUsageLimitPromptError({
        client: harness.client,
        promptError: projected,
      });
      expectRateRead(harness, true);
      expect(refreshed?.promptError).toMatchObject({
        nativeMessage: usageError.message,
        code: billing,
      });
      expect(refreshed?.rateLimitsForProfile?.confirmedAccountCapacity).toBe(true);
    });

    it("does not turn inline Reserve exhaustion into an account reset after a capacity refresh", async () => {
      const now = Math.floor(Date.now() / 1000);
      const ordinary = {
        limitId: "codex",
        primary: { usedPercent: 45, windowDurationMins: 300, resetsAt: now + 180 },
      };
      const harness: Harness = createStartedThreadHarness(async (method) => {
        if (method === "turn/start") {
          await harness.notify({
            method: "account/rateLimits/updated",
            params: { rateLimits: ordinary },
          });
          throwUsageError({ rateLimits: exhaustedLimit(now + 710, "gpt-reserve") });
        }
        return method === "account/rateLimits/read"
          ? { ordinaryUsageAllowed: true, rateLimits: ordinary }
          : undefined;
      });
      const params = createUsageParams("startup-inline-reserve");
      const error = expectUsageLimitPromptError(await runCodexAppServerAttempt(params));
      expect(error.message).toContain("Wait at least 12 minutes; the full reset time is unknown");
      expect(error.message).not.toContain("Next reset in");
      expect(error.message).toContain(usageError.message);
      expectRateRead(harness, true);
      expect(params.authProfileStore.usageStats?.["openai:work"]?.blockedUntil).toBeUndefined();
    });

    it.each(["startup", "streamed"] as const)(
      "reads ordinary account quota after a Reserve-only %s failure",
      async (phase) => {
        const resetsAt = Math.ceil(Date.now() / 1000) + 110;
        const reserve = {
          method: "account/rateLimits/updated",
          params: {
            rateLimits: {
              limitName: "gpt-reserve",
              primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: resetsAt + 600 },
              secondary: { usedPercent: 35 },
            },
          },
        };
        const harness: Harness = createStartedThreadHarness(async (method) => {
          if (method === "turn/start" && phase === "startup") {
            await harness.notify(reserve);
            throwUsageError();
          }
          if (method === "account/rateLimits/read") {
            return { rateLimits: { ...exhaustedLimit(resetsAt), secondary: { usedPercent: 45 } } };
          }
          return undefined;
        });
        const params = createUsageParams("reserve-only-usage-limit-agent");
        saveAuthProfileStore(params.authProfileStore, params.agentDir);
        const run = runCodexAppServerAttempt(params);
        if (phase === "streamed") {
          await waitForRequest(harness, run, "turn/start");
          await harness.notify(reserve);
          await harness.notify(
            turnCompleted({ id: "turn-1", status: "failed", error: usageError }),
          );
        }
        const error = expectResetError(await run);
        expectRateRead(harness, true);
        expect(error.message).toContain("Next reset in 12 minutes");
        const persisted = await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir);
        expect(persisted.usageStats?.["openai:work"]).toMatchObject({
          blockedUntil: resetsAt * 1000,
          blockedSource: "codex_rate_limits",
        });
        expect(persisted.usageStats?.["openai:work"]?.modelCooldowns).toBeUndefined();
      },
    );

    it.each(["ordinary", "Reserve"] as const)(
      "uses fresh account capacity with a cached %s reset",
      async (meter) => {
        const reserve = meter === "Reserve";
        const resetsAt = Math.ceil(Date.now() / 1000) + 110;
        const current = { limitId: "codex", primary: { usedPercent: 45, resetsAt } };
        const harness = createStartedThreadHarness(async (method) => {
          if (method === "account/rateLimits/read") {
            return { ordinaryUsageAllowed: true, rateLimits: current };
          }
          return undefined;
        });
        const params = createUsageParams("fresh-account-guidance-agent");
        saveAuthProfileStore(params.authProfileStore, params.agentDir);
        const run = runCodexAppServerAttempt(params);
        await waitForRequest(harness, run, "turn/start");
        await harness.notify({
          method: "account/rateLimits/updated",
          params: {
            rateLimits: reserve
              ? { limitName: "gpt-reserve", primary: { usedPercent: 100, resetsAt } }
              : current,
          },
        });
        await harness.notify(turnCompleted({ id: "turn-1", status: "failed", error: usageError }));
        const { message } = expectUsageLimitPromptError(await run);
        expectRateRead(harness, true);
        if (reserve) {
          expect(message).toContain("Wait at least 2 minutes; the full reset time is unknown");
        } else {
          expect(message).toContain("current account usage does not report an exhausted limit");
          expect(message).not.toContain("Next reset in");
        }
        const persisted = await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir);
        expect(persisted.usageStats?.["openai:work"]?.blockedUntil).toBeUndefined();
      },
    );

    it.each([true, null])(
      "does not block a refreshed account with ordinary permission %s and 100%% usage",
      async (ordinaryUsageAllowed) => {
        const resetsAt = Math.ceil(Date.now() / 1000) + 120;
        const harness = createStartedThreadHarness(async (method) => {
          if (method === "turn/start") {
            throwUsageError();
          }
          if (method === "account/rateLimits/read") {
            return {
              ordinaryUsageAllowed,
              rateLimits: {
                ...exhaustedLimit(resetsAt),
                secondary: null,
                rateLimitReachedType: null,
              },
            };
          }
          return undefined;
        });
        const params = createUsageParams("available-usage-limit-agent");
        saveAuthProfileStore(params.authProfileStore, params.agentDir);

        const run = runCodexAppServerAttempt(params);
        await waitForRequest(harness, run, "account/rateLimits/read");

        const result = await run;
        expect(readAttemptTerminal(result).promptErrorSource).toBe("prompt");
        const promptError = expectUsageLimitPromptError(result);
        if (ordinaryUsageAllowed === null) {
          expect(promptError.message).toContain("could not determine a reset time");
          expect(promptError.message).not.toContain("Next reset");
          expect(promptError.message).not.toContain("does not report an exhausted limit");
        } else {
          expect(promptError.message).toContain(
            "current account usage does not report an exhausted limit",
          );
          expect(promptError.message).not.toContain("subscription usage limit");
          expect(promptError.message).not.toContain("could not determine a reset time");
        }
        expect(params.authProfileStore.usageStats?.["openai:work"]?.blockedUntil).toBeUndefined();
      },
    );

    it("refreshes Codex account rate limits when a failed turn omits reset details", async () => {
      const resetsAt = Math.ceil(Date.now() / 1000) + 110;
      const harness = createStartedThreadHarness(async (method) => {
        if (method === "account/rateLimits/read") {
          return rateLimitsUpdated(resetsAt).params;
        }
        return undefined;
      });

      const params = createUsageParams("streamed-usage-limit-agent");
      saveAuthProfileStore(params.authProfileStore, params.agentDir);
      const run = runCodexAppServerAttempt(params);
      await waitForRequest(harness, run, "turn/start");
      await harness.notify(turnCompleted({ id: "turn-1", status: "failed", error: usageError }));

      const error = expectUsageLimitPromptError(await run);
      expect(error.message).toContain("Wait at least 2 minutes; the full reset time is unknown");
      expect(params.authProfileStore.usageStats?.["openai:work"]?.blockedUntil).toBe(
        resetsAt * 1000,
      );
      expectRateRead(harness, true);
    });

    it.each(["startup", "streamed"] as const)(
      "refreshes after earlier-turn exhaustion arrives late in %s",
      async (phase) => {
        const earlierRead = captureCodexRateLimitCheckpoint();
        const resetsAt = Math.ceil(earlierRead.requestedAt / 1000) + 120;
        const settleOldRead = () =>
          rememberCodexRateLimitsRead(
            harness.client,
            rateLimitsUpdated(resetsAt).params,
            earlierRead,
          );
        const harness: Harness = createStartedThreadHarness(async (method) => {
          if (method === "turn/start" && phase === "startup") {
            settleOldRead();
            throwUsageError();
          }
          if (method === "account/rateLimits/read") {
            return {
              ordinaryUsageAllowed: true,
              rateLimits: { limitId: "codex", primary: { usedPercent: 1, resetsAt } },
            };
          }
          return undefined;
        });
        const params = createUsageParams("late-previous-native-quota-" + phase);
        saveAuthProfileStore(params.authProfileStore, params.agentDir);
        const run = runCodexAppServerAttempt(params);
        if (phase === "streamed") {
          await waitForRequest(harness, run, "turn/start");
          settleOldRead();
          await harness.notify(
            turnCompleted({ id: "turn-1", status: "failed", error: usageError }),
          );
        }
        const error = expectUsageLimitPromptError(await run);
        expectRateRead(harness, true);
        expect(error.message).toContain("current account usage does not report an exhausted limit");
        const persisted = await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir);
        expect(persisted.usageStats?.["openai:work"]?.blockedUntil).toBeUndefined();
      },
    );

    it.each([
      "startup hook",
      "delayed startup reply",
      "streamed supplemental update",
      "streamed refresh",
    ] as const)(
      "keeps newer confirmed ordinary capacity over exhausted quota during a %s",
      async (phase) => {
        const startup = phase === "startup hook" || phase === "delayed startup reply";
        const resetsAt = Math.ceil(Date.now() / 1000) + 120;
        const params = createUsageParams("overlapping-native-usage-agent");
        saveAuthProfileStore(params.authProfileStore, params.agentDir);
        const profileId = "openai:work";
        const clock = vi.spyOn(Date, "now");
        const commitOrdinaryCapacity = async () => {
          const at = Date.now() + 1_000;
          clock.mockReturnValue(at);
          await markAuthProfileBlockedUntil({
            store: params.authProfileStore,
            agentDir: params.agentDir,
            profileId,
            blockedUntil: null,
            source: "codex_rate_limits",
            observedAt: at,
          });
          return at;
        };
        let capacityAt: number | undefined;
        if (phase === "startup hook") {
          initializeGlobalHookRunner(
            createMockPluginRegistry([
              {
                hookName: "agent_end",
                handler: async () => {
                  capacityAt = await commitOrdinaryCapacity();
                },
              },
            ]),
          );
        }
        const harness = createStartedThreadHarness(async (method) => {
          if (method === "turn/start" && startup) {
            const exhausted = rateLimitsUpdated(resetsAt, 20).params;
            if (phase === "delayed startup reply") {
              capacityAt = await commitOrdinaryCapacity();
            }
            throw Object.assign(new Error(usageError.message), {
              data: { ...usageError, rateLimits: exhausted },
            });
          }
          if (method === "account/rateLimits/read" && phase === "streamed refresh") {
            const exhausted = rateLimitsUpdated(resetsAt, 20).params;
            capacityAt = await commitOrdinaryCapacity();
            return exhausted;
          }
          return undefined;
        });
        try {
          const run = runCodexAppServerAttempt(params);
          if (!startup) {
            await waitForRequest(harness, run, "turn/start");
            if (phase === "streamed supplemental update") {
              await harness.notify(rateLimitsUpdated(resetsAt, 20));
              capacityAt = await commitOrdinaryCapacity();
              await harness.notify({
                method: "account/rateLimits/updated",
                params: { rateLimits: exhaustedLimit(resetsAt + 60, "codex_other") },
              });
            }
            await harness.notify(
              turnCompleted({ id: "turn-1", status: "failed", error: usageError }),
            );
          }
          expectResetError(await run);
          expectRateRead(harness, phase === "streamed refresh");
          expect(capacityAt).toBeTypeOf("number");
          const persisted = await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir);
          expect(persisted.usageStats?.[profileId]).toEqual({
            lastAccountQuotaAt: capacityAt,
          });
        } finally {
          clock.mockRestore();
        }
      },
    );

    it.each([
      { error: usageError, blocked: true },
      {
        error: {
          message: "Too many requests; please retry later.",
          codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
        },
        blocked: false,
      },
    ])(
      "blocks only native usage exhaustion with trusted in-turn limits: $blocked",
      async ({ error, blocked }) => {
        const resetsAt = Math.ceil(Date.now() / 1000) + 120;
        const harness = createStartedThreadHarness(async () => undefined);
        const params = createUsageParams("trusted-streamed-usage-limit-agent");
        saveAuthProfileStore(params.authProfileStore, params.agentDir);

        const run = runCodexAppServerAttempt(params);
        await waitForRequest(harness, run, "turn/start");
        await harness.notify(rateLimitsUpdated(resetsAt, 20));
        await harness.notify(turnCompleted({ id: "turn-1", status: "failed", error }));

        expect(expectUsageLimitPromptError(await run).message).toContain(
          blocked ? "Next reset in" : error.message,
        );
        expect(params.authProfileStore.usageStats?.["openai:work"]?.blockedUntil).toBe(
          blocked ? resetsAt * 1000 : undefined,
        );
        expectRateRead(harness, false);
      },
    );
  });
}
