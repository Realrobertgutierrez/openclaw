import { expect, it, vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import { captureCodexRateLimitCheckpoint, mergeCodexRateLimitsUpdate } from "./rate-limit-cache.js";
import {
  readCodexTurnRateLimits,
  refreshCodexUsageLimitPromptError,
  resolveCodexPromptError,
} from "./usage-limit-error.js";

it.each([
  ["an untimed typed notice before the read", null, "Please try again in 301s."],
  ["an unchanged measured refusal", 3, "Retry-After: 301s."],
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
      if (
        source === "an untimed typed notice before the read" ||
        source === "an unchanged measured refusal"
      ) {
        return { rateLimits: ordinary };
      }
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
    rateLimits:
      source === "an untimed typed notice before the read"
        ? refusal
        : {
            ...refusal,
            primary: {
              usedPercent: 100,
              resetsAt: now / 1000 + (source === "an unchanged measured refusal" ? 3 : 300),
            },
            secondary: { usedPercent: 25 },
          },
  });
  const promptError = resolveCodexPromptError(
    {
      message: `Usage limit reached for Reserve. ${hint}`,
      codexErrorInfo: "usageLimitExceeded",
      rateLimitsAtFailure: readCodexTurnRateLimits(client, checkpoint),
    },
    { model: "chat" },
  );

  if (source === "an untimed typed notice before the read") {
    mergeCodexRateLimitsUpdate(client, { rateLimits: refusal });
  }
  const refreshed = await refreshCodexUsageLimitPromptError({ client, checkpoint, promptError });
  expect(refreshed?.reserveRefusal).toBe("blocked");
  expect(refreshed?.message).not.toContain(hint);
  expect(refreshed?.promptError).toHaveProperty(
    "nativeMessage",
    source === "an unchanged measured refusal" ? "Usage limit reached for Reserve." : undefined,
  );
  expect(refreshed?.reserveRetry?.nativeMessage).toBeUndefined();
  expect(refreshed?.reserveRetry?.retryAt).toBe(seconds === null ? undefined : now + 3_000);
  expect(refreshed?.message).toContain(
    seconds === null ? "could not determine a reset time" : "Next reset in 3 seconds",
  );
});

it.each([false, true])(
  "requires a typed Reserve notice to supersede an ordinary billing refusal: %s",
  async (typed) => {
    using clock = vi.spyOn(Date, "now").mockReturnValue(1_900_000_000_000);
    const now = clock();
    const client = {
      request: vi.fn(async () => ({ rateLimits: { limitId: "codex" } })),
    } as unknown as CodexAppServerClient;
    const checkpoint = captureCodexRateLimitCheckpoint();
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: { limitId: "codex", rateLimitReachedType: "workspace_owner_credits_depleted" },
    });
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: {
        limitId: "gpt-reserve",
        primary: { usedPercent: 100, resetsAt: now / 1000 + 3 },
        ...(typed && { rateLimitReachedType: "rate_limit_reached" }),
      },
    });
    const promptError = resolveCodexPromptError(
      {
        message: "Usage limit reached",
        codexErrorInfo: "usageLimitExceeded",
        rateLimitsAtFailure: readCodexTurnRateLimits(client, checkpoint),
      },
      { model: "chat" },
    );
    const refreshed = await refreshCodexUsageLimitPromptError({ client, checkpoint, promptError });
    expect(refreshed?.promptError.code).toBe(
      typed ? "rate_limit_reached" : "workspace_owner_credits_depleted",
    );
    expect(refreshed?.reserveRetry?.retryAt).toBe(typed ? now + 3_000 : undefined);
  },
);
