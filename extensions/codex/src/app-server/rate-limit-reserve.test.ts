import { expect, it, vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import { captureCodexRateLimitCheckpoint, mergeCodexRateLimitsUpdate } from "./rate-limit-cache.js";
import {
  readCodexTurnRateLimits,
  refreshCodexUsageLimitPromptError,
  resolveCodexPromptError,
} from "./usage-limit-error.js";

it.each([
  ["an untimed notice", null, "Please try again in 3s."],
  ["an untimed reply", null, "Please try again in 3s."],
  ["a shorter measured reply", 3, "Retry-After: 301s."],
] as const)("discards obsolete Reserve retry advice after %s", async (source, seconds, hint) => {
  using clock = vi.spyOn(Date, "now").mockReturnValue(1_900_000_000_000);
  const now = clock();
  const refusal = { limitId: "gpt-reserve", rateLimitReachedType: "rate_limit_reached" };
  const client = {
    request: async () => {
      const ordinary = { limitId: "codex", primary: { usedPercent: 30 } };
      if (seconds === null) {
        if (source === "an untimed notice") {
          mergeCodexRateLimitsUpdate(client, { rateLimits: refusal });
          return { rateLimits: ordinary };
        }
        return { rateLimitsByLimitId: { codex: ordinary, "gpt-reserve": refusal } };
      }
      return {
        rateLimitsByLimitId: {
          codex: ordinary,
          "gpt-reserve": {
            primary: { usedPercent: 100, resetsAt: now / 1000 + seconds },
            secondary: { usedPercent: 25 },
          },
        },
      };
    },
  } as unknown as CodexAppServerClient;
  const checkpoint = captureCodexRateLimitCheckpoint();
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { ...refusal, primary: { usedPercent: 100, resetsAt: now / 1000 + 300 } },
  });
  const promptError = resolveCodexPromptError(
    {
      message: `Usage limit reached for Reserve. ${hint}`,
      codexErrorInfo: "usageLimitExceeded",
      rateLimits: readCodexTurnRateLimits(client, checkpoint),
    },
    { model: "chat" },
  );

  const refreshed = await refreshCodexUsageLimitPromptError({ client, checkpoint, promptError });
  expect(refreshed?.reserveRefusal).toBe("blocked");
  expect(refreshed?.message).not.toContain(hint);
  expect(refreshed?.promptError).toHaveProperty("nativeMessage", undefined);
  expect(refreshed?.message).toContain(
    seconds === null ? "could not determine a reset time" : "Next reset in 3 seconds",
  );
});
