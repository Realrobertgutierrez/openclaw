import { afterEach, expect, it, vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import type { JsonValue } from "./protocol.js";
import { refreshCodexUsageLimitPromptError, resolveCodexPromptError } from "./usage-limit-error.js";

afterEach(() => vi.restoreAllMocks());

const allowances = {
  allowed: { ordinaryUsageAllowed: true, rateLimits: { limitId: "codex" } },
  depleted: {
    rateLimits: { limitId: "codex", rateLimitReachedType: "workspace_owner_credits_depleted" },
  },
};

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
