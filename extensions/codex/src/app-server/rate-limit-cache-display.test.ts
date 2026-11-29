import { expect, it } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import {
  captureCodexRateLimitCheckpoint,
  mergeCodexRateLimitsUpdate,
  readRecentCodexRateLimits,
  rememberCodexRateLimitsRead,
} from "./rate-limit-cache.js";
import { buildCodexAppServerUsageSnapshot } from "./rate-limits.js";

function clientIdentity(): CodexAppServerClient {
  return {} as CodexAppServerClient;
}

it.each([false, true])(
  "reconciles each Reserve field independently of a rejected ordinary reply: %s",
  (rejectOrdinary) => {
    const client = clientIdentity();
    const read = captureCodexRateLimitCheckpoint();
    if (rejectOrdinary) {
      mergeCodexRateLimitsUpdate(client, {
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 100 },
          rateLimitReachedType: "rate_limit_reached",
        },
      });
    }
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: {
        limitId: "gpt-reserve",
        planType: "pro",
        primary: null,
        secondary: { usedPercent: 15 },
      },
    });
    rememberCodexRateLimitsRead(
      client,
      {
        ordinaryUsageAllowed: true,
        rateLimitsByLimitId: {
          codex: { limitId: "codex", primary: { usedPercent: 20 }, secondary: { usedPercent: 25 } },
          "gpt-reserve": {
            limitId: "gpt-reserve",
            planType: "team",
            primary: { usedPercent: 40 },
            secondary: { usedPercent: 70 },
          },
        },
      },
      read,
    );
    expect(readRecentCodexRateLimits(client)).toMatchObject({
      rateLimitsByLimitId: {
        codex: { primary: { usedPercent: rejectOrdinary ? 100 : 20 } },
        "gpt-reserve": {
          planType: "pro",
          primary: { usedPercent: 40 },
          secondary: { usedPercent: 15 },
        },
      },
    });
  },
);

it("keeps a repeated plan observation newer than a delayed different plan", () => {
  const client = clientIdentity();
  const reply = (planType: string) => ({
    ordinaryUsageAllowed: true,
    rateLimits: { limitId: "codex", planType },
  });
  rememberCodexRateLimitsRead(client, reply("pro"));
  const older = captureCodexRateLimitCheckpoint();
  const newer = captureCodexRateLimitCheckpoint();
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 100 },
      rateLimitReachedType: "rate_limit_reached",
    },
  });
  rememberCodexRateLimitsRead(client, reply("pro"), newer);
  rememberCodexRateLimitsRead(client, reply("team"), older);
  const value = readRecentCodexRateLimits(client);
  expect(buildCodexAppServerUsageSnapshot(value, { accountDetails: true })).toMatchObject({
    plan: "pro",
    windows: [{ usedPercent: 100 }],
  });
});
