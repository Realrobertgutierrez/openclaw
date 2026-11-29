import path from "node:path";
import {
  loadAuthProfileStoreWithoutExternalProfilesAsync,
  saveAuthProfileStore,
} from "openclaw/plugin-sdk/agent-runtime";
import { expect, it } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { CodexAppServerRpcError } from "./rpc-error.js";
import {
  createStartedThreadHarness,
  createTestParams,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";

setupRunAttemptTestHooks();

it("reports native credit depletion without writing a read-only profile", async () => {
  createStartedThreadHarness(async (method) => {
    if (method === "turn/start") {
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
        rateLimits: { limitId: "codex", rateLimitReachedType: "workspace_owner_credits_depleted" },
      };
    }
    return undefined;
  });
  const params = createTestParams();
  const profileId = "openai:work";
  params.agentDir = path.join(tempDir, "read-only-native-billing");
  params.authProfileId = profileId;
  params.authProfileStateMode = "read-only";
  params.authProfileStore = {
    version: 1,
    profiles: {
      [profileId]: {
        type: "oauth",
        provider: "openai",
        access: "placeholder",
        refresh: "placeholder",
        expires: Date.now() + 60_000,
      },
    },
  };
  saveAuthProfileStore(params.authProfileStore, params.agentDir);
  const { promptError } = readAttemptTerminal(await runCodexAppServerAttempt(params));
  expect(promptError).toMatchObject({
    status: 429,
    code: "rate_limit_reached",
    message: expect.stringMatching(/restore workspace credits/i),
  });
  const persisted = await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir);
  expect(persisted.usageStats?.[profileId]).toBeUndefined();
});
