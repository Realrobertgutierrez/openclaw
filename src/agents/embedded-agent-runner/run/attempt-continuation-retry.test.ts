import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createPluginMetadataSnapshotFixture } from "../../../plugins/plugin-metadata.test-support.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { clearPreparedEmbeddedAgentSettings } from "../../agent-project-settings-prepared.js";
import { recordNativeRateLimitFailure } from "../../harness/errors.js";
import { makeEmbeddedRunnerAttempt } from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { createAttemptContinuationRetryCount } from "./attempt-continuation-retry.js";

it.each([2_000, 0, undefined])(
  "freezes the configured delay cap (%s) for native route refusals only",
  async (cap) => {
    await withOpenClawTestState({ label: "native-route-retry" }, async (state) => {
      const agentDir = state.agentDir("main");
      const settings = path.join(agentDir, "settings.json");
      const sessionId = state.root;
      const writeCap = (maxRetryDelayMs: number | undefined) =>
        fs.writeFile(settings, JSON.stringify({ retry: { provider: { maxRetryDelayMs } } }));
      await fs.mkdir(agentDir, { recursive: true });
      await writeCap(cap);
      const owner = createAttemptContinuationRetryCount(
        {},
        {
          pluginHarnessOwnsTransport: true,
          pluginMetadataSnapshot: createPluginMetadataSnapshotFixture(),
        },
        { sessionId, agentDir },
        () => {},
      );
      try {
        owner.capability.prepareContinuationRetryCount?.({ cwd: state.workspaceDir });
        await writeCap(9_000);
        for (const kind of ["route", "account"] as const) {
          const error = new Error("Synthetic native refusal");
          recordNativeRateLimitFailure(error, { kind });
          const attempt = makeEmbeddedRunnerAttempt({
            terminal: { kind: "failed", source: "prompt", error },
            providerRetryMaxDelayMs: 4_000,
          });
          owner.applyTo(attempt);
          expect(attempt.providerRetryMaxDelayMs).toBe(kind === "route" ? (cap ?? 4_000) : 4_000);
        }
      } finally {
        clearPreparedEmbeddedAgentSettings([sessionId]);
      }
    });
  },
);
