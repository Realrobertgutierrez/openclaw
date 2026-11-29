import { describe, expect, it } from "vitest";
import type { JsonObject } from "./protocol.js";
import {
  buildCodexAppServerUsageSnapshot,
  confirmsCodexAccountCapacity,
  formatCodexUsageLimitErrorMessage,
  resolveCodexTurnReserveBlock,
  resolveCodexAccountUsageLimitResetAtMs,
  summarizeCodexAccountRateLimits,
  summarizeCodexAccountUsage,
  summarizeCodexRateLimits,
} from "./rate-limits.js";

const nowMs = 1_700_000_000_000;
const nowSeconds = nowMs / 1000;
const window = (
  usedPercent: number,
  resetsAt: number | null,
  windowDurationMins: number | null = 300,
) => ({ usedPercent, windowDurationMins, resetsAt });
const bucket = (overrides: JsonObject = {}) => ({
  limitId: "codex",
  primary: null,
  secondary: null,
  ...overrides,
});
const namedBucket = (overrides: JsonObject = {}) => bucket({ limitName: "Codex", ...overrides });
const byLimitId = (codex: JsonObject, extras: JsonObject = {}) => ({
  rateLimitsByLimitId: { codex, ...extras },
});
const usageError = (params: Parameters<typeof formatCodexUsageLimitErrorMessage>[0]) =>
  formatCodexUsageLimitErrorMessage({
    codexErrorInfo: "usageLimitExceeded",
    ...params,
  });

describe("formatCodexUsageLimitErrorMessage", () => {
  it("does not borrow a healthy weekly reset after the exhausted short window elapsed", () => {
    const rateLimits = {
      rateLimits: bucket({
        primary: window(100, nowSeconds - 10),
        secondary: window(45, nowSeconds + 86_400, 10_080),
      }),
    };
    expect(resolveCodexAccountUsageLimitResetAtMs(rateLimits, nowMs)).toBeUndefined();
    expect(usageError({ rateLimits, nowMs })).not.toContain("Next reset");
  });

  it.each([
    ["workspace_member_usage_limit_reached", 45],
    ["workspace_owner_credits_depleted", 100],
    ["rate_limit_reached", 45],
  ] as const)(
    "does not time %s from an unrelated %i%% usage window",
    (rateLimitReachedType, used) => {
      const rateLimits = {
        rateLimits: bucket({ primary: window(used, nowSeconds + 3_600), rateLimitReachedType }),
      };
      expect(resolveCodexAccountUsageLimitResetAtMs(rateLimits, nowMs)).toBeUndefined();
      expect(usageError({ rateLimits, nowMs })).not.toContain("Next reset");
    },
  );

  it.each([
    ["unmeasured", { resetsAt: nowSeconds + 3600 }],
    ["exhausted past its reset", window(100, nowSeconds - 10)],
  ])("treats a %s secondary meter as unresolved", (_kind, secondary) => {
    const rateLimits = {
      rateLimits: bucket({ primary: window(100, nowSeconds + 120), secondary }),
    };
    expect(resolveCodexAccountUsageLimitResetAtMs(rateLimits, nowMs)).toBeUndefined();
    expect(
      resolveCodexAccountUsageLimitResetAtMs(rateLimits, nowMs, undefined, "lower-bound"),
    ).toBe(nowMs + 120_000);
    const guidance = usageError({ rateLimits, nowMs });
    expect(guidance).toContain("Wait at least 2 minutes; the full reset time is unknown");
    expect(guidance).not.toContain("Next reset in");
  });

  it("does not infer a Codex usage limit from unrelated prose", () => {
    expect(formatCodexUsageLimitErrorMessage({ message: "Workspace usage limit" })).toBeUndefined();
  });

  it.each([
    ["healthy", 0],
    ["exhausted", 100],
  ] as const)(
    "keeps the failed turn's Reserve reset over a %s account-read bucket",
    (_label, usedPercent) => {
      const reserve = (used: number, seconds: number) => ({
        limitId: "gpt-reserve",
        primary: window(used, nowSeconds + seconds),
      });
      const rateLimits = {
        ordinaryUsageAllowed: true,
        ...byLimitId(bucket({ primary: window(45, nowSeconds + 300) }), {
          "gpt-reserve": reserve(usedPercent, 600),
        }),
      };
      const options = { rateLimits, rateLimitsAuthoritative: true, nowMs };
      expect(
        usageError({
          ...options,
          turnReserveBlock: resolveCodexTurnReserveBlock([
            { rateLimits: { limitName: "gpt-reserve", secondary: { usedPercent: 35 } } },
            { rateLimits: reserve(100, 120) },
          ]),
        }),
      ).toContain("Next reset in 2 minutes");
      const capacityMessage = "current account usage does not report an exhausted limit";
      expect(usageError({ ...options, turnReserveBlock: null })).toContain(capacityMessage);
      const recoveredReserve = { ...reserve(25, 120), secondary: window(35, null) };
      expect(
        usageError({
          ...options,
          turnReserveBlock: resolveCodexTurnReserveBlock([recoveredReserve, reserve(100, 120)]),
        }),
      ).toContain(capacityMessage);
      for (const resetsAt of [null, nowSeconds - 1]) {
        const guidance = usageError({
          ...options,
          turnReserveBlock: resolveCodexTurnReserveBlock([
            {
              ...reserve(100, 120),
              primary: window(100, resetsAt),
              secondary: window(100, nowSeconds + 300),
            },
            reserve(100, 120),
          ]),
        });
        expect(guidance).not.toContain(capacityMessage);
        expect(guidance).not.toContain("Next reset in");
        expect(guidance).toContain("Wait at least 5 minutes; the full reset time is unknown");
      }
    },
  );

  it("does not use an ordinary account deadline to time a separate Reserve refusal", () => {
    const rateLimits = {
      rateLimits: bucket({ primary: window(100, nowSeconds + 300), secondary: window(35, null) }),
    };
    const reserve = { limitId: "gpt-reserve", primary: window(100, nowSeconds + 9) };
    const timed = usageError({
      rateLimits,
      nowMs,
      turnReserveBlock: resolveCodexTurnReserveBlock([reserve]),
    });
    expect(timed).toContain("Wait at least 9 seconds; the full reset time is unknown");
    expect(timed).not.toContain("Next reset in");
    expect(timed).not.toContain("5 minutes");
    const untimed = usageError({
      rateLimits,
      nowMs,
      turnReserveBlock: resolveCodexTurnReserveBlock([
        {
          limitId: "gpt-reserve",
          primary: null,
          secondary: null,
          rateLimitReachedType: "rate_limit_reached",
        },
        reserve,
      ]),
    });
    expect(untimed).toContain("could not determine a reset time");
    expect(untimed).not.toContain("Next reset in");
    expect(resolveCodexAccountUsageLimitResetAtMs(rateLimits, nowMs)).toBe(nowMs + 300_000);
  });

  it.each([null, { usedPercent: 35 }])(
    "requires complete healthy Reserve meters to retire an inline refusal (secondary: %j)",
    (secondary) => {
      const limitId = "gpt-reserve";
      const refusal = { limitId, rateLimitReachedType: "rate_limit_reached" };
      const result = resolveCodexTurnReserveBlock([
        { limitId, primary: { usedPercent: 20 }, secondary },
        refusal,
      ]);
      if (secondary) {
        expect(result).toBeNull();
      } else {
        expect(result).toMatchObject(refusal);
      }
    },
  );

  it("treats a returned but unmeasured account window as unknown", () => {
    const rateLimits = {
      rateLimits: bucket({
        primary: window(20, nowSeconds + 120),
        secondary: { resetsAt: nowSeconds + 3600 },
      }),
    };
    expect(confirmsCodexAccountCapacity(rateLimits)).toBe(false);
    expect(confirmsCodexAccountCapacity({ ...rateLimits, ordinaryUsageAllowed: true })).toBe(true);
    expect(usageError({ rateLimits, nowMs, rateLimitsAuthoritative: true })).toContain(
      "OpenClaw could not determine a reset time from Codex.",
    );
  });

  it.each([
    {
      name: "preserves provider retry hints",
      options: {
        message: "You've hit your usage limit; try again at May 11th, 2026 9:00 AM.",
        rateLimits: { rateLimits: bucket({ primary: window(100, null) }) },
        nowMs: Date.UTC(2026, 4, 10, 23),
      },
      expected: /Codex says to try again at May 11th, 2026 9:00 AM/,
      rejected: /could not determine a reset time/,
    },
    {
      name: "preserves the native explanation while replacing stale retry guidance",
      options: {
        message: "Quota exceeded. Check your plan and billing details. Please try again in 6.5s.",
        rateLimits: {
          rateLimits: bucket({
            primary: window(100, nowSeconds + 300),
            secondary: window(100, null),
          }),
        },
        nowMs,
      },
      expected: /Quota exceeded\. Check your plan and billing details\..*Wait at least 5 minutes/,
      rejected: /Try again|5s\./i,
    },
    {
      name: "does not borrow a sibling bucket's reset",
      options: {
        rateLimits: byLimitId(bucket({ primary: window(100, null) }), {
          other: { limitId: "other", primary: window(0, nowSeconds + 3600) },
        }),
        nowMs,
      },
      expected: /could not determine a reset time/,
      rejected: /Next reset|1 hour/,
    },
    {
      name: "reports authoritative unexhausted usage",
      options: {
        message: "Quota exceeded. Check your plan and billing details.",
        rateLimits: {
          rateLimits: bucket({ primary: window(0, null, null), rateLimitReachedType: null }),
        },
        rateLimitsAuthoritative: true,
      },
      expected:
        /current account usage does not report an exhausted limit.*Quota exceeded\. Check your plan and billing details\./,
      rejected: /subscription usage limit|could not determine a reset time/,
    },
    {
      name: "does not infer availability from empty authoritative usage",
      options: {
        rateLimits: { rateLimits: bucket({ rateLimitReachedType: null }) },
        rateLimitsAuthoritative: true,
      },
      expected: /could not determine a reset time/,
      rejected: /current account usage does not report an exhausted limit|Retry the request/,
    },
  ])("$name", ({ options, expected, rejected }) => {
    const message = usageError(options);
    expect(message).toMatch(expected);
    expect(message).not.toMatch(rejected);
  });
});

describe("buildCodexAppServerUsageSnapshot", () => {
  it("includes additional quota groups and precise balances for account rows", () => {
    const payload = byLimitId(
      {
        limitId: "codex",
        planType: "pro",
        primary: window(10, 1_900_000_000),
        credits: { hasCredits: true, balance: "12.75" },
      },
      {
        extra: {
          limitId: "extra",
          limitName: "Extra quota",
          primary: window(75, 1_900_000_000),
        },
      },
    );
    const result = buildCodexAppServerUsageSnapshot(payload, { accountDetails: true });
    expect(result).toMatchObject({
      plan: "pro",
      billing: [{ type: "balance", amount: 12.75, unit: "credits" }],
      windows: [
        { label: "5h", usedPercent: 10, resetAt: 1_900_000_000_000 },
        { label: "5h", groupLabel: "Extra quota", usedPercent: 75 },
      ],
    });
    expect(buildCodexAppServerUsageSnapshot(payload).windows).toHaveLength(1);
  });

  it("uses weekly reset cadence and blocks until all exhausted windows reset", () => {
    const primaryReset = Math.ceil(nowMs / 1000) + 60 * 60;
    const weeklyReset = primaryReset + 7 * 24 * 60 * 60;
    const payload = byLimitId({
      limitId: "codex",
      planType: "plus",
      primary: window(100, primaryReset),
      secondary: window(100, weeklyReset, 24 * 60),
    });

    expect(buildCodexAppServerUsageSnapshot(payload).windows).toEqual([
      { label: "5h", usedPercent: 100, resetAt: primaryReset * 1000 },
      { label: "Week", usedPercent: 100, resetAt: weeklyReset * 1000 },
    ]);
    expect(summarizeCodexAccountUsage(payload, nowMs)?.usageLine).toBe(
      "weekly 100% \u00b7 short-term 100%",
    );
    expect(resolveCodexAccountUsageLimitResetAtMs(payload, nowMs)).toBe(weeklyReset * 1000);
    expect(summarizeCodexRateLimits(payload, nowMs)).toContain("secondary 0% left");
  });

  it("formats unlimited Codex credits without currency wording", () => {
    const result = buildCodexAppServerUsageSnapshot({
      rateLimits: bucket({
        planType: "plus",
        credits: { hasCredits: true, unlimited: true, balance: null },
      }),
    });

    expect(result.plan).toBe("plus (Unlimited credits)");
  });
});

describe("summarizeCodexRateLimits", () => {
  it.each([
    [true, ["Codex is available."]],
    [false, ["Codex is paused by a usage limit.", "Your Codex usage limit is reached."]],
    [null, undefined],
  ] as const)(
    "preserves feature quota guidance separately from account permission %s",
    (ordinaryUsageAllowed, expectedAvailability) => {
      const resetsAt = nowMs / 1000 + 3600;
      const codex = bucket({ primary: window(10, resetsAt), rateLimitReachedType: null });
      const payload = {
        ordinaryUsageAllowed,
        ...byLimitId(codex, {
          extra: bucket({
            limitId: "extra",
            limitName: "Extra quota",
            primary: window(100, resetsAt),
            rateLimitReachedType: null,
          }),
        }),
      };

      expect(summarizeCodexAccountRateLimits(payload, nowMs)).toEqual(expectedAvailability);
      // An extra meter can explain this failure, but gives no reset for the account.
      expect(resolveCodexAccountUsageLimitResetAtMs(payload, nowMs)).toBeUndefined();
      expect(summarizeCodexRateLimits(payload, nowMs)).toContain(
        "Extra quota: primary 0% left ⏱1h",
      );
      const errorMessage = usageError({
        rateLimits: payload,
        rateLimitsAuthoritative: true,
        nowMs,
      });
      expect(errorMessage).toContain("Next reset in 1 hour");
      expect(errorMessage).not.toContain(
        "current account usage does not report an exhausted limit",
      );
    },
  );

  it.each([undefined, true])(
    "does not claim account recovery when spend control is reached (allowed=%s)",
    (ordinaryUsageAllowed) => {
      const rateLimits: JsonObject = {
        ...(ordinaryUsageAllowed === undefined ? {} : { ordinaryUsageAllowed }),
        rateLimits: bucket({ primary: window(45, nowSeconds + 3600), spendControlReached: true }),
      };
      expect(confirmsCodexAccountCapacity(rateLimits)).toBe(false);
      expect(resolveCodexAccountUsageLimitResetAtMs(rateLimits, nowMs)).toBeUndefined();
      expect(usageError({ rateLimits, rateLimitsAuthoritative: true, nowMs })).not.toMatch(
        /does not report an exhausted limit|Next reset/,
      );
    },
  );

  it.each([true, false])(
    "uses the settled spending status %s for both guidance and reset",
    (reached) => {
      const reset = nowSeconds + 120;
      const rateLimits = {
        rateLimits: bucket({ primary: window(100, reset), spendControlReached: !reached }),
      };
      expect(resolveCodexAccountUsageLimitResetAtMs(rateLimits, nowMs, reached)).toBe(
        reached ? undefined : reset * 1_000,
      );
      expect(
        usageError({ rateLimits, knownSpendControlReached: reached, nowMs })?.includes(
          "Next reset in",
        ),
      ).toBe(!reached);
    },
  );

  it("reports a sparse Reserve meter without blocking the ordinary account", () => {
    const payload = {
      rateLimits: {
        limitName: "gpt-reserve",
        primary: window(100, nowSeconds + 3600),
      },
    };
    expect(summarizeCodexRateLimits(payload, nowMs)).toContain(
      "Luna Reserve (separate route): primary 0% left ⏱1h",
    );
    expect(resolveCodexAccountUsageLimitResetAtMs(payload, nowMs)).toBeUndefined();
    expect(summarizeCodexAccountUsage(payload, nowMs)).toBeUndefined();
  });

  it("recovers the top-level ordinary reset when a name-only Reserve meter occupies the codex key", () => {
    const payload = {
      rateLimits: bucket({ primary: window(100, nowSeconds + 110) }),
      ...byLimitId({ limitName: "gpt-reserve", primary: window(100, nowSeconds + 710) }),
    };
    expect(resolveCodexAccountUsageLimitResetAtMs(payload, nowMs)).toBe(nowMs + 110_000);
    expect(summarizeCodexRateLimits(payload, nowMs)).toContain(
      "Luna Reserve (separate route): primary 0% left",
    );
  });

  it("uses the keyed meter identity when an exhausted snapshot has no inner id", () => {
    const payload = byLimitId(
      { primary: window(20, nowSeconds + 3600) },
      {
        codex_other: { primary: window(100, nowSeconds + 7200) },
      },
    );
    expect(resolveCodexAccountUsageLimitResetAtMs(payload, nowMs)).toBeUndefined();
    expect(summarizeCodexRateLimits(payload, nowMs)).toContain("codex other: primary 0% left ⏱2h");
    expect(
      resolveCodexAccountUsageLimitResetAtMs(
        byLimitId({ primary: window(100, nowSeconds + 3600) }),
        nowMs,
      ),
    ).toBe(nowMs + 3_600_000);
  });

  it("ignores empty named buckets instead of showing them as available limits", () => {
    const payload = byLimitId(namedBucket({ primary: window(5, nowSeconds + 3600) }), {
      premium: namedBucket({ limitId: "premium", limitName: "premium" }),
    });

    expect(summarizeCodexRateLimits(payload, nowMs)).toContain("Codex: primary 95% left ⏱1h");
    expect(summarizeCodexRateLimits(payload, nowMs)).not.toContain("premium");
    expect(summarizeCodexAccountUsage(payload, nowMs)?.usageLine).toBe("short-term 5%");
  });

  it("does not render a server-reported usage-limit block as available", () => {
    const payload = {
      rateLimits: namedBucket({
        credits: null,
        rateLimitReachedType: "rate_limit_reached",
      }),
    };

    expect(summarizeCodexRateLimits(payload, nowMs)).toBe("Codex: rate limit reached");
    expect(summarizeCodexAccountUsage(payload, nowMs)).toMatchObject({
      blocked: true,
      blockingReason: "Codex usage limit is reached",
    });
  });

  it("ignores metadata-only Codex buckets", () => {
    expect(summarizeCodexRateLimits(byLimitId(namedBucket({ planType: "plus" })))).toBeUndefined();
  });
});
