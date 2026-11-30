import path from "node:path";
import {
  loadAuthProfileStoreWithoutExternalProfilesAsync,
  saveAuthProfileStore,
} from "openclaw/plugin-sdk/agent-runtime";
import { updateAuthProfileStoreWithLock } from "openclaw/plugin-sdk/provider-auth";
import { awaitGateBeforeSettlement } from "openclaw/plugin-sdk/test-fixtures";
import { expect, it } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { turnCompleted } from "./protocol.test-helpers.js";
import { CodexAppServerRpcError } from "./rpc-error.js";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  createStartedThreadHarness,
  createTestParams,
  runCodexAccountUsageAttemptForTest,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";

setupRunAttemptTestHooks();

it.each([
  "selected",
  "positive report",
  "positive partial",
  "read-only",
  "replaced",
  "positive read-only",
  "positive replaced",
] as const)(
  "reports native quota or billing and writes only to the admitted credential: %s",
  async (mode) => {
    const params = createTestParams();
    const positiveOnly = mode.startsWith("positive");
    const partial = mode === "positive partial";
    const replaced = mode.endsWith("replaced");
    const profileId = "openai:work";
    const otherProfileId = "openai:other";
    const credential = {
      type: "oauth",
      provider: "openai",
      access: "placeholder",
      refresh: "placeholder",
      expires: Date.now() + 60_000,
    } as const;
    params.agentDir = path.join(tempDir, "native-billing-" + mode);
    params.authProfileId = profileId;
    params.authProfileStateMode = mode.endsWith("read-only") ? "read-only" : "read-write";
    params.authProfileStore = {
      version: 1,
      profiles: {
        [profileId]: credential,
        [otherProfileId]: { ...credential, access: "other-placeholder" },
      },
    };
    saveAuthProfileStore(params.authProfileStore, params.agentDir);
    const resetAt = Math.floor(Date.now() / 1000) * 1_000 + 50_000;
    const quota = {
      limitId: "codex",
      rateLimitReachedType: "rate_limit_reached",
      ...(positiveOnly && {
        primary: { usedPercent: 100, resetsAt: resetAt / 1_000 },
        secondary: { usedPercent: partial ? 100 : 25 },
      }),
    };
    createStartedThreadHarness(async (method) => {
      if (method === "turn/start") {
        if (replaced) {
          const replacement = { ...credential, access: "replacement-placeholder" };
          params.authProfileStore.profiles[profileId] = replacement;
          await updateAuthProfileStoreWithLock({
            agentDir: params.agentDir,
            profileId,
            updater: (store) => {
              store.profiles[profileId] = replacement;
              return true;
            },
          });
        }
        const message = "You've reached your usage limit.";
        throw new CodexAppServerRpcError(
          {
            code: -32603,
            message,
            data: {
              message,
              codexErrorInfo: "usageLimitExceeded",
              rateLimits: { rateLimits: quota },
            },
          },
          method,
        );
      }
      if (method === "account/rateLimits/read") {
        if (partial) {
          return { rateLimits: quota };
        }
        return {
          rateLimits: {
            limitId: "codex",
            rateLimitReachedType: "workspace_owner_credits_depleted",
          },
        };
      }
      return undefined;
    });
    const close = positiveOnly
      ? undefined
      : await bindProductionHarnessHostCapabilitiesForTest(params);
    try {
      const { promptError } = readAttemptTerminal(await runCodexAppServerAttempt(params));
      expect(promptError).toMatchObject({
        status: 429,
        code: "rate_limit_reached",
        message: expect.stringMatching(partial ? /wait at least/i : /restore workspace credits/i),
      });
      const persisted = await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir);
      expect(persisted.usageStats?.[otherProfileId]).toBeUndefined();
      if (mode === "selected") {
        expect(persisted.usageStats?.[profileId]?.accountBillingUntil).toBeGreaterThan(Date.now());
      } else if (mode === "positive report") {
        expect(persisted.usageStats?.[profileId]).toMatchObject({
          blockedUntil: resetAt,
          blockedSource: "codex_rate_limits",
        });
        expect(persisted.usageStats?.[profileId]?.accountBillingUntil).toBeUndefined();
      } else {
        expect(persisted.usageStats?.[profileId]).toBeUndefined();
      }
      if (replaced) {
        expect(persisted.profiles[profileId]).toMatchObject({ access: "replacement-placeholder" });
      }
    } finally {
      close?.();
    }
  },
);

it("keeps an existing account hold but invalidates its exact reset after untimed exhaustion", async () => {
  const now = Date.now();
  const deadline = now + 6 * 3_600_000;
  const harness = createStartedThreadHarness(async (method) => {
    if (method === "account/rateLimits/read") {
      return {
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 100 },
          secondary: { usedPercent: 100 },
          rateLimitReachedType: "rate_limit_reached",
        },
      };
    }
    return undefined;
  });
  const params = createTestParams();
  params.agentDir = path.join(tempDir, "untimed-existing-quota-agent");
  params.authProfileId = "openai:work";
  params.authProfileStore = {
    version: 1,
    profiles: {
      "openai:work": {
        type: "oauth",
        provider: "openai",
        access: "placeholder",
        refresh: "placeholder",
        expires: now + 60_000,
      },
    },
  };
  saveAuthProfileStore(params.authProfileStore, params.agentDir);
  const run = runCodexAccountUsageAttemptForTest(params);
  await awaitGateBeforeSettlement(
    harness.waitForMethod("turn/start"),
    run,
    "Codex attempt did not start",
  );
  await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      store.usageStats = {
        "openai:work": {
          blockedUntil: deadline,
          blockedReason: "subscription_limit",
          blockedSource: "codex_rate_limits",
          lastAccountQuotaAt: now,
        },
      };
      return true;
    },
  });
  await harness.notify(
    turnCompleted({
      id: "turn-1",
      status: "failed",
      error: { message: "You've reached your usage limit.", codexErrorInfo: "usageLimitExceeded" },
    }),
  );
  const { promptError } = readAttemptTerminal(await run);
  expect(promptError).toMatchObject({
    status: 429,
    message: expect.not.stringContaining("Next reset in"),
  });
  expect(
    harness.requests.filter(({ method }) => method === "account/rateLimits/read"),
  ).toHaveLength(1);
  const persisted = await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir);
  expect(persisted.usageStats?.["openai:work"]).toMatchObject({
    blockedUntil: deadline,
    blockedSource: "codex_rate_limits",
    partialAccountQuota: { floors: [{ until: deadline }], completeAt: now },
  });
});
