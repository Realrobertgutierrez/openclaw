import path from "node:path";
import {
  loadAuthProfileStoreWithoutExternalProfilesAsync,
  saveAuthProfileStore,
} from "openclaw/plugin-sdk/agent-runtime";
import { updateAuthProfileStoreWithLock } from "openclaw/plugin-sdk/provider-auth";
import { expect, it } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { CodexAppServerRpcError } from "./rpc-error.js";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  createStartedThreadHarness,
  createTestParams,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";

setupRunAttemptTestHooks();

it.each(["selected", "read-only", "replaced"] as const)(
  "reports native credit depletion and writes only to the admitted credential: %s",
  async (mode) => {
    const params = createTestParams();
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
    params.authProfileStateMode = mode === "read-only" ? "read-only" : "read-write";
    params.authProfileStore = {
      version: 1,
      profiles: {
        [profileId]: credential,
        [otherProfileId]: { ...credential, access: "other-placeholder" },
      },
    };
    saveAuthProfileStore(params.authProfileStore, params.agentDir);
    createStartedThreadHarness(async (method) => {
      if (method === "turn/start") {
        if (mode === "replaced") {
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
              rateLimits: {
                rateLimits: { limitId: "codex", rateLimitReachedType: "rate_limit_reached" },
              },
            },
          },
          method,
        );
      }
      if (method === "account/rateLimits/read") {
        return {
          rateLimits: {
            limitId: "codex",
            rateLimitReachedType: "workspace_owner_credits_depleted",
          },
        };
      }
      return undefined;
    });
    const close = await bindProductionHarnessHostCapabilitiesForTest(params);
    try {
      const { promptError } = readAttemptTerminal(await runCodexAppServerAttempt(params));
      expect(promptError).toMatchObject({
        status: 429,
        code: "rate_limit_reached",
        message: expect.stringMatching(/restore workspace credits/i),
      });
      const persisted = await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir);
      expect(persisted.usageStats?.[otherProfileId]).toBeUndefined();
      if (mode === "selected") {
        expect(persisted.usageStats?.[profileId]?.accountBillingUntil).toBeGreaterThan(Date.now());
      } else {
        expect(persisted.usageStats?.[profileId]).toBeUndefined();
      }
      if (mode === "replaced") {
        expect(persisted.profiles[profileId]).toMatchObject({ access: "replacement-placeholder" });
      }
    } finally {
      close();
    }
  },
);
