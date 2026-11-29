import { expect, it, vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import {
  captureCodexRateLimitCheckpoint,
  mergeCodexRateLimitsUpdate,
  readRecentCodexRateLimits,
  rememberCodexRateLimitsRead,
} from "./rate-limit-cache.js";
import {
  buildCodexAppServerUsageSnapshot,
  formatCodexUsageLimitErrorMessage,
} from "./rate-limits.js";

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

it("reports fresh Reserve retry guidance without reviving expired ordinary meters", () => {
  const client = clientIdentity();
  const startedAt = Date.UTC(2026, 10, 29);
  const now = vi.spyOn(Date, "now").mockReturnValue(startedAt);
  try {
    rememberCodexRateLimitsRead(client, {
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 100, resetsAt: startedAt / 1_000 + 3600 },
      },
    });
    now.mockReturnValue(startedAt + 600_001);
    const reserve = {
      limitId: "gpt-reserve",
      primary: { usedPercent: 100, resetsAt: startedAt / 1_000 + 900 },
      secondary: { usedPercent: 30, resetsAt: startedAt / 1_000 + 3600 },
    };
    mergeCodexRateLimitsUpdate(client, { rateLimits: reserve });
    const rateLimits = readRecentCodexRateLimits(client);
    expect(rateLimits).toEqual({ rateLimits: reserve });
    expect(
      formatCodexUsageLimitErrorMessage({ codexErrorInfo: "usageLimitExceeded", rateLimits }),
    ).toContain("Next reset in 5 minutes");
    now.mockReturnValue(startedAt + 1_200_001);
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: { limitId: "other", primary: { usedPercent: 30 } },
    });
    expect(readRecentCodexRateLimits(client)).toBeUndefined();
  } finally {
    now.mockRestore();
  }
});

it("omits a stale exhausted Reserve meter from side-question retry guidance", () => {
  const client = clientIdentity();
  const start = Date.UTC(2026, 10, 29);
  using now = vi.spyOn(Date, "now").mockReturnValue(start);
  const row = (
    primary: { usedPercent: number; resetsAt: number },
    secondary: { usedPercent: number; resetsAt: number } | null,
  ) => ({ rateLimits: { limitId: "gpt-reserve", primary, secondary } });
  const secondary = { usedPercent: 100, resetsAt: start / 1_000 + 1200 };
  rememberCodexRateLimitsRead(client, {
    rateLimits: { limitId: "codex", primary: { usedPercent: 40 } },
    rateLimitsByLimitId: {
      "gpt-reserve": row({ usedPercent: 100, resetsAt: start / 1_000 + 900 }, secondary).rateLimits,
    },
  });
  now.mockReturnValue(start + 601_000);
  mergeCodexRateLimitsUpdate(
    client,
    row({ usedPercent: 100, resetsAt: start / 1_000 + 900 }, null),
  );
  expect(readRecentCodexRateLimits(client)).toEqual({
    rateLimits: {
      limitId: "gpt-reserve",
      primary: { usedPercent: 100, resetsAt: start / 1_000 + 900 },
    },
  });
});

it.each([
  { age: 59_000, meters: [100] },
  { age: 61_000, meters: [] },
])("does not renew the saved-account Reserve meter at age $age", ({ age, meters }) => {
  const client = clientIdentity();
  const start = Date.UTC(2026, 10, 29);
  using now = vi.spyOn(Date, "now").mockReturnValue(start);
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { limitId: "gpt-reserve", planType: "team", primary: { usedPercent: 100 } },
  });
  now.mockReturnValue(start + age);
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { limitId: "gpt-reserve", planType: "pro", primary: null },
  });
  const usage = buildCodexAppServerUsageSnapshot(
    readRecentCodexRateLimits(client, 60_000, "saved-account"),
    { accountDetails: true },
  );
  expect(usage.plan).toBe("pro");
  expect(usage.windows.map(({ usedPercent }) => usedPercent)).toEqual(meters);
});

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

it("does not advise another Reserve reset after a complete healthy notice omits the cause", () => {
  const client = clientIdentity();
  const start = Date.UTC(2026, 10, 29);
  using now = vi.spyOn(Date, "now").mockReturnValue(start);
  const recovered = { usedPercent: 25, resetsAt: start / 1_000 + 600 };
  const notice = (row: object) =>
    mergeCodexRateLimitsUpdate(client, { rateLimits: { limitId: "gpt-reserve", ...row } });
  const guidance = () =>
    formatCodexUsageLimitErrorMessage({
      codexErrorInfo: "usageLimitExceeded",
      rateLimits: readRecentCodexRateLimits(client),
    });
  notice({
    primary: { ...recovered, usedPercent: 100 },
    secondary: recovered,
    planType: "pro",
    rateLimitReachedType: "rate_limit_reached",
  });
  expect(guidance()).toContain("Next reset in 10 minutes");
  now.mockReturnValue(start + 1_000);
  notice({ primary: recovered, secondary: recovered });
  const latest = readRecentCodexRateLimits(client);
  expect(latest).toMatchObject({
    rateLimits: { primary: recovered, secondary: recovered, planType: "pro" },
  });
  expect(latest).not.toHaveProperty("rateLimits.rateLimitReachedType", "rate_limit_reached");
  expect(guidance()).not.toMatch(/Next reset|Wait at least/);
});
