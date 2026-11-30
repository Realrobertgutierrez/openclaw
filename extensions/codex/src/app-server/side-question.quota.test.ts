import "./side-question.test-support.js";
import { useProviderToolSchemaRuntimeForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";
import { mergeCodexRateLimitsUpdate } from "./rate-limit-cache.js";

const {
  createFakeClient,
  getSharedCodexAppServerClientMock,
  runCodexAppServerSideQuestion,
  sideParams,
  useSideQuestionTestSetup,
} = await import("./side-question.test-support.js");

useProviderToolSchemaRuntimeForTest(["openai", "codex"]);
useSideQuestionTestSetup();

it.each([
  { fresh: false, guidance: "OpenClaw could not determine a reset time from Codex." },
  { fresh: true, guidance: "Next reset in 4 minutes" },
])(
  "uses only a current Reserve observation for side-turn guidance (fresh=$fresh)",
  async ({ fresh, guidance }) => {
    const now = Math.floor(Date.now() / 1000) * 1000;
    using _ = vi.spyOn(Date, "now").mockReturnValue(now);
    const client = createFakeClient({
      completeTurn: false,
      onTurnStart: () => {
        if (fresh) {
          reserveNotice(4);
        }
        const error = { message: "Usage limit reached.", codexErrorInfo: "usageLimitExceeded" };
        const threadId = "side-thread";
        const turnId = "turn-1";
        client.emit(
          fresh
            ? { method: "error", params: { threadId, turnId, error, willRetry: false } }
            : {
                method: "turn/completed",
                params: { threadId, turn: { id: turnId, status: "failed", items: [], error } },
              },
        );
      },
    });
    function reserveNotice(minutes: number) {
      mergeCodexRateLimitsUpdate(client, {
        rateLimits: {
          limitId: "gpt-reserve",
          primary: { usedPercent: 25, resetsAt: now / 1000 + (minutes - 1) * 60 },
          secondary: { usedPercent: 100, resetsAt: now / 1000 + minutes * 60 },
        },
      });
    }
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 22 },
        secondary: { usedPercent: 37 },
      },
    });
    reserveNotice(12);
    getSharedCodexAppServerClientMock.mockResolvedValue(client);

    await expect(runCodexAppServerSideQuestion(sideParams())).rejects.toThrow(guidance);
  },
);
