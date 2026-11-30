import { afterEach, expect, it, vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import type { JsonValue } from "./protocol.js";
import {
  captureCodexRateLimitCheckpoint,
  rememberCodexRateLimitsRead,
} from "./rate-limit-cache.js";
import { resolveCodexAccountUsageLimitResetAtMs } from "./rate-limits.js";
import { CodexAppServerRpcError } from "./rpc-error.js";
import { createClientHarness } from "./test-support.js";
import {
  refreshCodexUsageLimitPromptError,
  resolveCodexPromptError,
  resolveCodexTurnStartError,
} from "./usage-limit-error.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const allowances = {
  allowed: { ordinaryUsageAllowed: true, rateLimits: { limitId: "codex" } },
  depleted: {
    rateLimits: { limitId: "codex", rateLimitReachedType: "workspace_owner_credits_depleted" },
  },
};

it.each(["codex", "premium"])(
  "keeps the captured %s billing cause when refreshing ordinary quota",
  async (limitId) => {
    const nativeMessage = "You've reached your usage limit.";
    const capacity = {
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 45 },
        secondary: { usedPercent: 20 },
      },
    };
    const request = vi.fn().mockResolvedValue({ ...capacity, ordinaryUsageAllowed: true });
    const client = { request } as unknown as CodexAppServerClient;
    rememberCodexRateLimitsRead(client, capacity);
    const promptError = resolveCodexPromptError(
      {
        message: nativeMessage,
        codexErrorInfo: "usageLimitExceeded",
        rateLimits: { rateLimits: { ...allowances.depleted.rateLimits, limitId } },
      },
      { model: "gpt-5.5" },
    );
    const refreshed = await refreshCodexUsageLimitPromptError({ client, promptError });
    expect(request.mock.calls.map(([method]) => method)).toEqual(["account/rateLimits/read"]);
    expect(refreshed?.promptError).toMatchObject({
      nativeMessage,
      code: "workspace_owner_credits_depleted",
    });
    expect(refreshed?.accountBilling?.state).toBe("allowed");
    expect(refreshed?.billingRefusalScope).toBe(limitId);
    expect(refreshed?.rateLimitsForProfile?.confirmedAccountCapacity).toBe(true);
  },
);

it("clears only the bucket with affirmative billing evidence, not a stock meter", async () => {
  const ordinary = {
    ordinaryUsageAllowed: true,
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 20 },
      secondary: { usedPercent: 25 },
    },
  };
  const client = {
    request: vi
      .fn()
      .mockResolvedValueOnce({
        ...ordinary,
        rateLimitsByLimitId: {
          premium: { limitId: "premium", rateLimitReachedType: "workspace_owner_credits_depleted" },
        },
      })
      .mockResolvedValueOnce(ordinary)
      .mockResolvedValueOnce({
        ...ordinary,
        rateLimitsByLimitId: {
          premium: {
            limitId: "premium",
            rateLimitReachedType: null,
            credits: null,
            primary: { usedPercent: 24 },
          },
        },
      })
      .mockResolvedValueOnce({
        ...ordinary,
        rateLimitsByLimitId: {
          extra: {
            limitId: "extra",
            rateLimitReachedType: null,
            credits: { hasCredits: true, unlimited: false, balance: "8" },
          },
        },
      }),
  } as unknown as CodexAppServerClient;
  const promptError = resolveCodexPromptError(
    { message: "Usage limit reached.", codexErrorInfo: "usageLimitExceeded" },
    { model: "chat" },
  );
  const refresh = () => refreshCodexUsageLimitPromptError({ client, promptError });
  const refreshed = await refresh();
  expect(refreshed?.accountBilling).toMatchObject({
    state: "depleted",
    depletedScopes: ["premium"],
    clearedScopes: ["codex"],
  });
  expect(refreshed?.rateLimitsForProfile?.confirmedAccountCapacity).toBe(true);
  expect(refreshed?.promptError.code).toBeUndefined();
  expect((await refresh())?.accountBilling?.clearedScopes).toEqual(["codex"]);
  expect((await refresh())?.accountBilling?.clearedScopes).toEqual(["codex"]);
  expect((await refresh())?.accountBilling?.clearedScopes).toEqual(["codex", "extra"]);
});

it("accepts a delayed premium clear after newer ordinary allowance", async () => {
  const pending = Promise.withResolvers<JsonValue>();
  const request = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(allowances.allowed);
  const client = { request } as unknown as CodexAppServerClient;
  const promptError = resolveCodexPromptError(
    { message: "Usage limit reached.", codexErrorInfo: "usageLimitExceeded" },
    { model: "chat" },
  );
  const refresh = () => refreshCodexUsageLimitPromptError({ client, promptError });
  const earlier = refresh();
  expect((await refresh())?.accountBilling?.clearedScopes).toEqual(["codex"]);
  pending.resolve({
    rateLimitsByLimitId: {
      premium: { limitId: "premium", rateLimitReachedType: null, credits: { hasCredits: true } },
    },
  });
  expect((await earlier)?.accountBilling?.clearedScopes).toEqual(["premium"]);
});

it("retains the scope of superseded depletion without presenting it as current", async () => {
  const pending = Promise.withResolvers<JsonValue>();
  const request = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({
      rateLimits: { limitId: "premium", rateLimitReachedType: null, credits: { hasCredits: true } },
    });
  const client = { request } as unknown as CodexAppServerClient;
  const promptError = resolveCodexPromptError(
    {
      message: "Usage limit reached.",
      codexErrorInfo: "usageLimitExceeded",
      rateLimits: { rateLimits: { ...allowances.depleted.rateLimits, limitId: "premium" } },
    },
    { model: "chat" },
  );
  const refresh = () => refreshCodexUsageLimitPromptError({ client, promptError });
  const delayed = refresh();
  expect((await refresh())?.accountBilling?.clearedScopes).toEqual(["premium"]);
  pending.resolve({ rateLimits: { ...allowances.depleted.rateLimits, limitId: "premium" } });
  const stale = await delayed;
  expect(stale?.promptError.code).toBe("workspace_owner_credits_depleted");
  expect(stale?.accountBilling).toBeUndefined();
  expect(stale?.supersededBillingScopes).toEqual(["premium"]);
});

it("finishes an exact ordinary quota refusal while the billing probe is still unanswered", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_900_000_000_000);
  const harness = createClientHarness();
  const reset = Date.now() + 300_000;
  const settled = vi.fn();
  const pending = resolveCodexTurnStartError({
    client: harness.client,
    model: "chat",
    rateLimitsBeforeTurnStart: captureCodexRateLimitCheckpoint(),
    error: new CodexAppServerRpcError(
      {
        code: -32603,
        message: "Quota exhausted",
        data: {
          codexErrorInfo: "usageLimitExceeded",
          rateLimits: {
            rateLimits: {
              limitId: "codex",
              rateLimitReachedType: "rate_limit_reached",
              primary: { usedPercent: 100, resetsAt: reset / 1000 },
              secondary: { usedPercent: 35 },
            },
          },
        },
      },
      "turn/start",
    ),
  }).then((result) => {
    settled();
    return result;
  });
  try {
    expect(JSON.parse(await harness.waitForWrite(0))).toMatchObject({
      method: "account/rateLimits/read",
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(settled).toHaveBeenCalledOnce();
    const result = await pending;
    expect(result?.accountBilling).toBeUndefined();
    expect(resolveCodexAccountUsageLimitResetAtMs(result?.rateLimitsForProfile?.value)).toBe(reset);
  } finally {
    harness.client.close();
    await pending;
  }
});

it.each([
  ["allowed", "depleted"],
  ["depleted", "allowed"],
] as const)("keeps the newer %s billing decision over a delayed %s read", async (newer, older) => {
  const now = 1_900_000_000_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  const pending = Promise.withResolvers<JsonValue>();
  const request = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(allowances[newer]);
  const client = { request } as unknown as CodexAppServerClient;
  const promptError = resolveCodexPromptError(
    { codexErrorInfo: "usageLimitExceeded", message: "Usage limit reached." },
    { model: "chat" },
  );
  const delayed = refreshCodexUsageLimitPromptError({ client, promptError });
  const latest = await refreshCodexUsageLimitPromptError({ client, promptError });
  expect(latest?.accountBilling).toMatchObject({ state: newer, observedAt: now });
  pending.resolve(allowances[older]);
  const stale = await delayed;
  expect(stale?.accountBilling).toBeUndefined();
  expect(stale?.message).not.toContain("Workspace credits are depleted");
});
