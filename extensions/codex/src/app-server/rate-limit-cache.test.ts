import { afterEach, expect, it, vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import type { JsonObject } from "./protocol.js";
import {
  captureCodexRateLimitCheckpoint,
  mergeCodexRateLimitsUpdate,
  readRecentCodexRateLimitState,
  readRecentCodexRateLimits,
  rememberCodexRateLimitsRead,
} from "./rate-limit-cache.js";
import { resolveCodexAccountUsageLimitResetAtMs, summarizeCodexRateLimits } from "./rate-limits.js";
import { CodexAppServerRpcError } from "./rpc-error.js";
import {
  readCodexTurnRateLimits,
  refreshCodexUsageLimitPromptError,
  resolveCodexPromptError,
  resolveCodexTurnStartError,
} from "./usage-limit-error.js";

function clientIdentity(): CodexAppServerClient {
  return {} as unknown as CodexAppServerClient;
}

const unavailable = {
  limitId: null,
  limitName: null,
  secondary: null,
  credits: null,
  individualLimit: null,
  planType: null,
  rateLimitReachedType: null,
};
const account = {
  credits: { balance: "5" },
  individualLimit: { remainingPercent: 68 },
  planType: "pro",
};
const snapshot = (limitId: string | null, usedPercent: number) => ({
  ...unavailable,
  limitId,
  primary: { usedPercent },
});

afterEach(() => vi.restoreAllMocks());
it("shares snapshots across module copies while isolating clients and expiring old reads", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(100);
  const first = clientIdentity();
  const second = clientIdentity();
  const checkpoint = captureCodexRateLimitCheckpoint();
  const firstSnapshot = { rateLimits: { limitId: "codex", primary: { usedPercent: 40 } } };
  rememberCodexRateLimitsRead(first, firstSnapshot);
  now.mockReturnValue(200);
  rememberCodexRateLimitsRead(second, { rateLimits: { limitId: "codex_other" } });
  vi.resetModules();
  const copy = await import("./rate-limit-cache.js");
  expect(
    copy.selectCodexTurnAccountObservation(copy.readRecentCodexRateLimitState(first), checkpoint)
      ?.value,
  ).toEqual(firstSnapshot);
  expect(
    copy.selectCodexTurnAccountObservation(copy.readRecentCodexRateLimitState(second), checkpoint),
  ).toBeUndefined();

  now.mockReturnValue(600_099);
  expect([first, second].map((client) => readRecentCodexRateLimits(client))).toEqual([
    firstSnapshot,
    { rateLimits: { limitId: "codex_other" } },
  ]);
  now.mockReturnValue(600_100);
  expect(copy.readRecentCodexRateLimits(first)).toBeUndefined();
  expect(copy.readRecentCodexRateLimits(second)).toEqual({
    rateLimits: { limitId: "codex_other" },
  });
});

it("merges sparse rolling updates without clearing account metadata", () => {
  const client = clientIdentity();
  const codexSnapshot = {
    ...snapshot("codex", 10),
    ...account,
    limitName: "Codex",
    primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1000 },
    secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: 2000 },
    rateLimitReachedType: "rate_limit_reached",
  };
  const otherSnapshot = {
    ...snapshot("codex_other", 30),
    limitName: "Other",
    planType: "pro",
  };
  rememberCodexRateLimitsRead(client, {
    rateLimits: codexSnapshot,
    rateLimitsByLimitId: { codex: codexSnapshot, codex_other: otherSnapshot },
  });

  for (const [limitId, usedPercent] of [
    [null, 90],
    ["codex_other", 75],
  ] as const) {
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: snapshot(limitId, usedPercent),
    });
  }
  const mergedCodexSnapshot = { ...snapshot("codex", 90), ...account };
  expect(readRecentCodexRateLimits(client)).toEqual({
    rateLimits: mergedCodexSnapshot,
    rateLimitsByLimitId: {
      codex: mergedCodexSnapshot,
      codex_other: { ...snapshot("codex_other", 75), ...account },
    },
  });
});

it("retains explicit ordinary spending status across sparse reads and notifications", () => {
  const client = clientIdentity();
  const status = () => readRecentCodexRateLimitState(client)?.spendControlReached;
  const quota = (spendControlReached: boolean | null, limitId = "codex") => ({
    rateLimits: { ...snapshot(limitId, 45), spendControlReached },
  });
  rememberCodexRateLimitsRead(client, quota(true));
  mergeCodexRateLimitsUpdate(client, quota(null));
  rememberCodexRateLimitsRead(client, quota(null));
  mergeCodexRateLimitsUpdate(client, quota(false, "gpt-reserve"));
  expect(status()).toBe(true);
  // Some builds report only the spending bit, without an ID or window data.
  const clear = rememberCodexRateLimitsRead(client, {
    rateLimits: { spendControlReached: false },
  });
  expect(clear?.reportedSpendControlReached).toBe(false);
  mergeCodexRateLimitsUpdate(client, quota(null));
  expect(status()).toBe(false);
  expect(readRecentCodexRateLimitState(client)?.accountObservation).toMatchObject({
    spendControlReached: false,
    reportedSpendControlReached: undefined,
  });
  const sparse = rememberCodexRateLimitsRead(client, quota(null));
  expect(sparse).toMatchObject({
    spendControlReached: false,
    reportedSpendControlReached: undefined,
  });
});

it("keeps independent meters for display when a newer notice owns the reset", () => {
  const now = 1_900_000_000_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  const client = clientIdentity();
  const checkpoint = captureCodexRateLimitCheckpoint();
  const window = (seconds: number) => ({ usedPercent: 100, resetsAt: now / 1000 + seconds });
  const notice = { rateLimits: { limitId: "codex", primary: window(300), secondary: null } };
  const codex = { limitId: "codex", primary: window(120), secondary: { usedPercent: 25 } };
  mergeCodexRateLimitsUpdate(client, notice);
  const result = rememberCodexRateLimitsRead(
    client,
    {
      rateLimits: codex,
      rateLimitsByLimitId: {
        codex,
        "gpt-reserve": { limitId: "gpt-reserve", primary: { usedPercent: 30 } },
      },
    },
    checkpoint,
  );
  expect(result).toMatchObject({ value: notice, observedAt: now });
  expect(rememberCodexRateLimitsRead(client, undefined, checkpoint)).toEqual(result);
  expect(readRecentCodexRateLimitState(client)?.accountObservation).toEqual(result);
  const display = readRecentCodexRateLimits(client);
  expect(resolveCodexAccountUsageLimitResetAtMs(display, now)).toBe(now + 300_000);
  expect(summarizeCodexRateLimits(display, now)).toContain("secondary 75% left");
  expect(summarizeCodexRateLimits(display, now)).toContain(
    "Luna Reserve (separate route): primary 70% left",
  );
});

it.each([true, false])(
  "keeps inline spending status %s across sparse quota replies",
  async (reached) => {
    const now = 1_900_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const client = Object.assign(clientIdentity(), {
      request: vi.fn().mockResolvedValue({
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 100, resetsAt: now / 1_000 + 120 },
        },
      }),
    });
    rememberCodexRateLimitsRead(client, { rateLimits: { spendControlReached: !reached } });

    const message = "You've reached your usage limit.";
    for (const rateLimits of [{ spendControlReached: reached }, undefined]) {
      const failure = await resolveCodexTurnStartError({
        client,
        model: "chat",
        error: new CodexAppServerRpcError(
          {
            code: -32603,
            message,
            data: {
              message,
              codexErrorInfo: "usageLimitExceeded",
              ...(rateLimits ? { rateLimits } : {}),
            },
          },
          "turn/start",
        ),
        rateLimitsBeforeTurnStart: captureCodexRateLimitCheckpoint(),
      });
      expect(failure?.message).toContain(message);
      expect(failure?.message).not.toContain("Next reset");
      expect(failure?.message.includes("Wait at least 2 minutes")).toBe(!reached);
      expect(failure?.rateLimitsForProfile?.spendControlReached).toBe(reached);
    }
  },
);

it.each([
  ["spending-only", true, { spendControlReached: false }],
  ["same-tick spending-only", true, { spendControlReached: false }],
  [
    "metadata-only",
    false,
    { ...unavailable, spendControlReached: null, primary: null, planType: "pro" },
  ],
] as const)(
  "keeps quota timing from an in-flight read after a %s notification",
  (kind, initial, notification) => {
    const now = 1_900_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const client = clientIdentity();
    rememberCodexRateLimitsRead(client, {
      rateLimits: { ...snapshot("codex", 45), spendControlReached: initial },
    });
    const checkpoint = captureCodexRateLimitCheckpoint();
    clock.mockReturnValue(now + Number(kind !== "same-tick spending-only"));
    mergeCodexRateLimitsUpdate(client, { rateLimits: notification });
    expect(readRecentCodexRateLimitState(client)?.accountObservation?.value).toHaveProperty(
      "rateLimits.primary.usedPercent",
      45,
    );
    const resetsAt = now / 1_000 + 120;
    const read = rememberCodexRateLimitsRead(
      client,
      {
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 100, resetsAt },
          ...(kind === "same-tick spending-only" ? { spendControlReached: true } : {}),
        },
      },
      checkpoint,
    );
    expect(read?.spendControlReached).toBe(false);
    expect(
      resolveCodexAccountUsageLimitResetAtMs(read?.value, now, read?.spendControlReached),
    ).toBe(resetsAt * 1_000);
  },
);

it("retains an explicit read spending cap when a newer window omits spending status", () => {
  const now = 1_900_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const client = clientIdentity();
  rememberCodexRateLimitsRead(client, { rateLimits: { spendControlReached: false } });
  const checkpoint = captureCodexRateLimitCheckpoint();
  clock.mockReturnValue(now + 1);
  const resetsAt = now / 1_000 + 120;
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt } },
  });
  const observation = rememberCodexRateLimitsRead(
    client,
    {
      rateLimits: { limitId: "codex", spendControlReached: true, primary: { usedPercent: 20 } },
    },
    checkpoint,
  );
  expect(observation?.spendControlReached).toBe(true);
  expect(observation?.reportedSpendControlReached).toBe(true);
  expect(readRecentCodexRateLimitState(client)?.spendControlReached).toBe(true);
  expect(resolveCodexAccountUsageLimitResetAtMs(observation?.value, now)).toBe(resetsAt * 1_000);
});

it.each([
  [
    "unmeasured secondary",
    "notice",
    { primary: { usedPercent: 20 }, secondary: { resetsAt: 1_900_003_600 } },
  ],
  ["untimed exhaustion", "notice", { secondary: { usedPercent: 100 } }],
  ["omitted secondary", "notice", { primary: { usedPercent: 100, resetsAt: 1_900_000_040 } }],
  [
    "null secondary",
    "notice",
    { primary: { usedPercent: 100, resetsAt: 1_900_000_040 }, secondary: null },
  ],
  [
    "partly timed exhaustion",
    "notice",
    { primary: { usedPercent: 100, resetsAt: 1_900_000_040 }, secondary: { usedPercent: 100 } },
  ],
  ["expired exhaustion", "notice", { secondary: { usedPercent: 100, resetsAt: 1_899_999_999 } }],
  [
    "untimed typed refusal",
    "notice",
    { primary: { usedPercent: 20 }, rateLimitReachedType: "rate_limit_reached" },
  ],
  ["untimed exhaustion", "read", { secondary: { usedPercent: 100 } }],
] as const)("keeps a measured reset over a newer %s %s", (_scenario, source, incomplete) => {
  const now = 1_900_000_000_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  const client = clientIdentity();
  const checkpoint = captureCodexRateLimitCheckpoint();
  const resetsAt = now / 1_000 + 120;
  const sparse = { rateLimits: { limitId: "codex", ...incomplete } };
  if (source === "notice") {
    mergeCodexRateLimitsUpdate(client, sparse);
  } else {
    rememberCodexRateLimitsRead(client, sparse);
  }
  const observation = rememberCodexRateLimitsRead(
    client,
    {
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 20 },
        secondary: { usedPercent: 100, resetsAt },
      },
    },
    checkpoint,
  );
  expect(resolveCodexAccountUsageLimitResetAtMs(observation?.value, now)).toBe(resetsAt * 1_000);
});

it.each([
  "untimed inline",
  "timed inline",
  "timed notification",
  "cleared cause",
  "reset-only notice",
] as const)("keeps startup quota separate from sparse notices: %s", async (scenario) => {
  const now = 1_900_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const client = Object.assign(clientIdentity(), {
    request: vi.fn().mockRejectedValue(new Error("quota read unavailable")),
  });
  const checkpoint = captureCodexRateLimitCheckpoint();
  clock.mockReturnValue(now + 1);
  const resetsAt = now / 1_000 + 120;
  if (scenario === "timed notification") {
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt } },
    });
  }
  if (scenario === "reset-only notice") {
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: { limitId: "codex", primary: { resetsAt: resetsAt + 3600 } },
    });
  }
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { limitId: "codex", rateLimitReachedType: "workspace_owner_credits_depleted" },
  });
  if (scenario === "cleared cause") {
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: { limitId: "codex", rateLimitReachedType: null, planType: "pro" },
    });
  }
  const message = "You've reached your usage limit. Try again in 30 seconds.";
  const failure = await resolveCodexTurnStartError({
    client,
    model: "chat",
    error: new CodexAppServerRpcError(
      {
        code: -32603,
        message,
        data: {
          message,
          codexErrorInfo: "usageLimitExceeded",
          ...(scenario !== "cleared cause"
            ? {
                rateLimits: {
                  rateLimits: {
                    limitId: "codex",
                    primary: {
                      usedPercent: 100,
                      ...(scenario === "timed inline" || scenario === "reset-only notice"
                        ? { resetsAt }
                        : {}),
                    },
                  },
                },
              }
            : {}),
        },
      },
      "turn/start",
    ),
    rateLimitsBeforeTurnStart: checkpoint,
  });
  const timed = scenario !== "untimed inline" && scenario !== "cleared cause";
  expect(failure?.message).toContain("You've reached your usage limit.");
  expect(failure?.message.includes("Try again in 30 seconds.")).toBe(!timed);
  expect(failure?.promptError).toMatchObject({ status: 429, code: undefined });
  expect(failure?.message.includes("Wait at least 2 minutes")).toBe(timed);
  expect(failure?.message).not.toContain("Next reset in");
  expect(resolveCodexAccountUsageLimitResetAtMs(failure?.rateLimitsForProfile?.value, now)).toBe(
    timed ? resetsAt * 1_000 : undefined,
  );
  expect(readRecentCodexRateLimits(client)).toHaveProperty(
    "rateLimits.rateLimitReachedType",
    scenario === "cleared cause" ? null : "workspace_owner_credits_depleted",
  );
});

it.each([
  [false, true, "before"],
  [false, false, "before"],
  [true, true, "before"],
  [true, false, "before"],
  [true, false, "successive"],
  [true, false, "disjoint during read"],
  [true, false, "before checkpoint"],
  [true, false, "untimed secondary"],
  [false, false, "omitted untimed secondary"],
  [false, true, "omitted untimed secondary"],
  [true, true, "newer bound during read"],
  [true, false, "spending cap reply"],
  [false, false, "stronger partial without sibling"],
  [false, false, "cold same meter"],
  [true, false, "spending notice during failed read"],
  [true, false, "spending clearance during failed read"],
  [false, false, "untimed notice before error"],
  [false, false, "untimed notice during failed read"],
  [false, false, "untimed then stronger failed read"],
  [false, true, "untimed before complete recovery"],
] as const)(
  "uses a complete account read or keeps the timed notice when partial (warm: %s, complete: %s, ordering: %s)",
  async (warm, complete, ordering) => {
    const now = 1_900_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const earlier = ordering === "before checkpoint";
    const untimed = ordering === "untimed secondary";
    const omitted = ordering === "omitted untimed secondary";
    const newer = ordering === "newer bound during read";
    const clearsCap = ordering === "spending clearance during failed read";
    const failedRead = ordering === "spending notice during failed read" || clearsCap;
    const cap = ordering === "spending cap reply" || (failedRead && !clearsCap);
    const stronger = ordering === "stronger partial without sibling";
    const strongerDuringRead = ordering === "untimed then stronger failed read";
    const recovered = ordering === "untimed before complete recovery";
    const untimedBeforeError =
      ordering === "untimed notice before error" || strongerDuringRead || recovered;
    const untimedDuringRead = ordering === "untimed notice during failed read";
    const minimum = !complete || newer;
    const untimedNotice = { rateLimits: { limitId: "codex", secondary: { usedPercent: 100 } } };
    const primary = { usedPercent: 100, resetsAt: now / 1_000 + (earlier ? 180 : 300) };
    const notice = { rateLimits: { limitId: "codex", primary } };
    const partlyTimed = { rateLimits: { ...notice.rateLimits, secondary: { usedPercent: 100 } } };
    const earlierMeasured = {
      rateLimits: { ...notice.rateLimits, secondary: { usedPercent: 20 } },
    };
    const strongerNotice = {
      rateLimits: { ...notice.rateLimits, primary: { ...primary, resetsAt: now / 1_000 + 360 } },
    };
    const spendOnly = { rateLimits: { spendControlReached: !clearsCap } };
    const reply = {
      rateLimits: {
        limitId: "codex",
        ...(complete
          ? {
              primary: { usedPercent: 20 },
              secondary: { usedPercent: 100, resetsAt: now / 1_000 + 120 },
            }
          : { primary: null }),
      },
    };
    const client = Object.assign(clientIdentity(), {
      request: vi.fn(async () => {
        if (untimed) {
          return partlyTimed;
        }
        if (untimedDuringRead || strongerDuringRead) {
          mergeCodexRateLimitsUpdate(client, strongerDuringRead ? strongerNotice : untimedNotice);
          throw new Error("account rate-limit read timed out");
        }
        if (recovered) {
          return { rateLimits: { ...reply.rateLimits, secondary: { usedPercent: 35 } } };
        }
        if (failedRead) {
          mergeCodexRateLimitsUpdate(client, spendOnly);
          throw new Error("account rate-limit read timed out");
        }
        if (cap) {
          return spendOnly;
        }
        if (newer) {
          mergeCodexRateLimitsUpdate(client, notice);
          return reply;
        }
        if (ordering !== "disjoint during read") {
          return reply;
        }
        mergeCodexRateLimitsUpdate(client, notice);
        return {
          rateLimits: {
            limitId: "codex",
            secondary: { usedPercent: 100, resetsAt: now / 1_000 + 40 },
          },
        };
      }),
    });
    if (warm) {
      rememberCodexRateLimitsRead(client, {
        rateLimits: {
          limitId: "codex",
          ...(clearsCap ? { spendControlReached: true } : {}),
          primary: { usedPercent: 20 },
          secondary: { usedPercent: 100, resetsAt: now / 1_000 + 120 },
        },
      });
    }
    if (earlier) {
      mergeCodexRateLimitsUpdate(client, {
        rateLimits: { ...notice.rateLimits, primary: { ...primary, resetsAt: now / 1_000 + 300 } },
      });
    }
    const checkpoint = captureCodexRateLimitCheckpoint();
    clock.mockReturnValue(now + 1);
    if (untimedBeforeError) {
      mergeCodexRateLimitsUpdate(client, earlierMeasured);
      mergeCodexRateLimitsUpdate(client, untimedNotice);
    } else if (omitted) {
      mergeCodexRateLimitsUpdate(client, partlyTimed);
      mergeCodexRateLimitsUpdate(client, {
        rateLimits: { limitId: "codex", primary: { usedPercent: 20 } },
      });
    } else if (stronger) {
      mergeCodexRateLimitsUpdate(client, partlyTimed);
      mergeCodexRateLimitsUpdate(client, strongerNotice);
    } else if (!untimed && !newer && ordering !== "disjoint during read") {
      mergeCodexRateLimitsUpdate(client, notice);
    }
    if (ordering === "cold same meter") {
      mergeCodexRateLimitsUpdate(client, {
        rateLimits: { ...notice.rateLimits, primary: { ...primary, resetsAt: now / 1_000 + 120 } },
      });
    }
    if (ordering === "successive") {
      mergeCodexRateLimitsUpdate(client, {
        rateLimits: {
          limitId: "codex",
          secondary: { usedPercent: 100, resetsAt: now / 1_000 + 180 },
        },
      });
    }
    const error = new CodexAppServerRpcError(
      {
        code: -32603,
        message: "Quota exhausted. Please try again in 30 seconds.",
        data: { codexErrorInfo: "usageLimitExceeded" },
      },
      "turn/start",
    );
    const result = await resolveCodexTurnStartError({
      client,
      error,
      model: "chat",
      rateLimitsBeforeTurnStart: checkpoint,
    });
    expect(client.request).toHaveBeenCalledOnce();
    if (recovered) {
      expect(result?.message).toContain("does not report an exhausted limit");
      expect(result?.rateLimitsForProfile?.confirmedAccountCapacity).toBe(true);
      expect(result?.rateLimitsForProfile?.minimumResetOnly).toBeUndefined();
      return;
    }
    if (cap) {
      expect(result?.message).not.toContain("Next reset in");
      expect(result?.rateLimitsForProfile).toMatchObject({
        value: spendOnly,
        spendControlReached: true,
      });
      return;
    }
    if (omitted && !complete) {
      // Newer capacity for the primary invalidates its old timing, not the untimed sibling.
      expect(result?.message).not.toMatch(
        /Next reset in|Wait at least|does not report an exhausted limit/,
      );
      expect(result?.rateLimitsForProfile).toMatchObject({
        value: untimedNotice,
        minimumResetOnly: true,
      });
      expect(result?.rateLimitsForProfile?.confirmedAccountCapacity).toBeUndefined();
      return;
    }
    expect(result?.message).toContain(
      minimum
        ? `Wait at least ${stronger || strongerDuringRead ? 6 : earlier ? 3 : 5} minutes`
        : `Next reset in ${complete && !newer ? 2 : earlier ? 3 : 5} minutes`,
    );
    if (minimum) {
      expect(result?.message).not.toContain("30 seconds");
      expect(result?.message).not.toContain("Next reset in");
    }
    expect(result?.rateLimitsForProfile?.value).toEqual(
      stronger || strongerDuringRead
        ? strongerNotice
        : untimedBeforeError
          ? earlierMeasured
          : untimedDuringRead
            ? notice
            : untimed
              ? partlyTimed
              : complete && !newer
                ? reply
                : notice,
    );
    expect(result?.rateLimitsForProfile?.confirmedAccountCapacity).toBeUndefined();
    if (clearsCap) {
      expect(result?.rateLimitsForProfile?.spendControlReached).toBe(false);
    }
    if (untimedDuringRead || strongerDuringRead) {
      expect(result?.rateLimitsForProfile?.minimumResetOnly).toBe(true);
      expect(result?.message).not.toContain("Next reset in");
    }
  },
);

it.each([
  "separate meters",
  "inline exhaustion",
  "inline before primary notice",
  "untimed inline on warm cache",
  "longer inline secondary",
  "untimed sparse read on warm cache",
  "sparse capacity notice",
] as const)("settles only evidenced account quota after %s", async (scenario) => {
  const now = 1_900_000_000_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  const primary = { usedPercent: 100, resetsAt: now / 1000 + 300 };
  const longerSecondary = scenario === "longer inline secondary";
  const inlineBeforeNotice = scenario === "inline before primary notice" || longerSecondary;
  const warmInline = scenario === "untimed inline on warm cache";
  const warmRead = scenario === "untimed sparse read on warm cache";
  const untimed = { usedPercent: 100 };
  const bound = {
    rateLimits: { limitId: "codex", primary: { ...primary, resetsAt: now / 1000 + 360 } },
  };
  const client = Object.assign(clientIdentity(), {
    request: vi.fn(async () => {
      if (scenario === "sparse capacity notice") {
        mergeCodexRateLimitsUpdate(client, { rateLimits: { primary: { usedPercent: 20 } } });
        throw new Error("account rate-limit read timed out");
      }
      if (inlineBeforeNotice) {
        throw new Error("account rate-limit read timed out");
      }
      if (warmRead) {
        return { rateLimits: { limitId: "codex", secondary: untimed } };
      }
      return scenario === "inline exhaustion" || warmInline
        ? bound
        : { rateLimits: { planType: "pro" } };
    }),
  });
  if (warmInline || warmRead) {
    rememberCodexRateLimitsRead(client, {
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 20 },
        secondary: { usedPercent: 100, resetsAt: now / 1000 + 120 },
      },
    });
  }
  const checkpoint = captureCodexRateLimitCheckpoint();
  if (scenario === "separate meters") {
    const notices: JsonObject[] = [
      { primary: untimed },
      { secondary: untimed },
      { secondary: { ...untimed, resetsAt: now / 1000 + 120 } },
    ];
    for (const rateLimits of notices) {
      mergeCodexRateLimitsUpdate(client, { rateLimits });
    }
  }
  if (inlineBeforeNotice || warmRead) {
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: {
        limitId: "codex",
        primary: longerSecondary ? { ...primary, resetsAt: now / 1000 + 120 } : primary,
      },
    });
  }
  const result = await resolveCodexTurnStartError({
    client,
    model: "chat",
    rateLimitsBeforeTurnStart: checkpoint,
    error: new CodexAppServerRpcError(
      {
        code: -32603,
        message: "Quota exhausted.",
        data: {
          codexErrorInfo: "usageLimitExceeded",
          ...(scenario === "inline exhaustion" || inlineBeforeNotice || warmInline
            ? {
                rateLimits: {
                  rateLimits: {
                    limitId: "codex",
                    ...(warmInline ? {} : { primary: longerSecondary ? untimed : primary }),
                    secondary: longerSecondary ? primary : untimed,
                  },
                },
              }
            : {}),
        },
      },
      "turn/start",
    ),
  });
  expect(client.request).toHaveBeenCalledOnce();
  expect(result?.message).not.toMatch(/Next reset in|does not report an exhausted limit/);
  expect(result?.rateLimitsForProfile?.confirmedAccountCapacity).toBeUndefined();
  if (scenario === "sparse capacity notice") {
    expect(result?.message).toContain("could not determine a reset time");
  } else {
    const minutes = scenario === "separate meters" ? 2 : inlineBeforeNotice || warmRead ? 5 : 6;
    expect(result?.message).toContain("Wait at least " + minutes + " minutes");
    expect(result?.rateLimitsForProfile?.minimumResetOnly).toBe(true);
  }
});

function streamedQuotaFailure(
  client: CodexAppServerClient,
  checkpoint: ReturnType<typeof captureCodexRateLimitCheckpoint>,
  message = "You've reached your usage limit.",
) {
  return resolveCodexPromptError(
    {
      message,
      codexErrorInfo: "usageLimitExceeded",
      rateLimitsAtFailure: readCodexTurnRateLimits(client, checkpoint),
    },
    { model: "chat" },
  );
}

it.each(["prior turn", "before failure", "after failure", "during account read"])(
  "settles a streamed refusal using only the failed turn's Reserve notice: %s",
  async (arrival) => {
    const now = 1_900_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const reserve = {
      rateLimits: {
        limitId: "gpt-reserve",
        primary: { usedPercent: 100, resetsAt: now / 1_000 + 120 },
      },
    };
    const identity = clientIdentity();
    const client = Object.assign(identity, {
      request: vi.fn(async () => {
        if (arrival === "during account read") {
          mergeCodexRateLimitsUpdate(identity, reserve);
        }
        return {
          rateLimits: {
            limitId: "codex",
            rateLimitReachedType: "workspace_owner_credits_depleted",
          },
        };
      }),
    });
    if (arrival === "prior turn") {
      mergeCodexRateLimitsUpdate(client, reserve);
    }
    const checkpoint = captureCodexRateLimitCheckpoint();
    if (arrival === "before failure") {
      mergeCodexRateLimitsUpdate(client, reserve);
    }
    const promptError = streamedQuotaFailure(client, checkpoint);
    expect(promptError).toMatchObject({ status: 429, code: undefined });
    if (arrival === "after failure") {
      mergeCodexRateLimitsUpdate(client, reserve);
    }
    const settled = await refreshCodexUsageLimitPromptError({ client, promptError, checkpoint });
    expect(settled?.rateLimitsForProfile?.value).toHaveProperty(
      "rateLimits.rateLimitReachedType",
      "workspace_owner_credits_depleted",
    );
    expect(settled?.promptError).toMatchObject({ status: 429, code: undefined });
    expect(settled?.reserveRefusal).toBe(arrival === "before failure" ? "blocked" : undefined);
  },
);

it("uses the complete read time when a newer capacity notice agrees", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  const client = clientIdentity();
  const checkpoint = captureCodexRateLimitCheckpoint();
  clock.mockReturnValue(200);
  const secondary = { usedPercent: 35 };
  const notice = { rateLimits: { ...snapshot("codex", 20), secondary } };
  mergeCodexRateLimitsUpdate(client, notice);
  const reply = { rateLimits: { ...snapshot("codex", 40), secondary } };
  clock.mockReturnValue(300);
  expect(rememberCodexRateLimitsRead(client, reply, checkpoint)).toMatchObject({
    value: notice,
    observedAt: 100,
    fromAccountRead: true,
    completeAccountCoverage: true,
  });
  expect(
    rememberCodexRateLimitsRead(client, undefined, checkpoint)?.fromAccountRead,
  ).toBeUndefined();
});

it.each([
  ["metadata-only update", {}, true],
  ["healthy primary alone", { primary: { usedPercent: 20 } }, true],
  ["measurement without a reset", { primary: { usedPercent: 100, resetsAt: null } }, false],
  [
    "typed refusal without meters",
    { rateLimitReachedType: "rate_limit_reached", primary: null, secondary: null },
    false,
  ],
  [
    "typed refusal with only a healthy meter",
    { rateLimitReachedType: "rate_limit_reached", primary: { usedPercent: 20 }, secondary: null },
    false,
  ],
] as const)(
  "uses the latest current-turn Reserve timing after a %s",
  async (_label, update, retainsReset) => {
    const now = 1_900_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const identity = clientIdentity();
    const client = Object.assign(identity, {
      request: vi.fn(async () => {
        mergeCodexRateLimitsUpdate(identity, {
          rateLimits: { limitId: "gpt-reserve", planType: "pro", ...update },
        });
        return {
          ordinaryUsageAllowed: true,
          rateLimits: { limitId: "codex", primary: { usedPercent: 45 } },
        };
      }),
    });
    const checkpoint = captureCodexRateLimitCheckpoint();
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: {
        limitId: "gpt-reserve",
        primary: { usedPercent: 100, resetsAt: now / 1_000 + 120 },
      },
    });
    const native = streamedQuotaFailure(client, checkpoint);
    const failure = await refreshCodexUsageLimitPromptError({
      client,
      promptError: native,
      checkpoint,
    });
    expect(failure?.reserveRefusal).toBe("blocked");
    expect(failure?.promptError).toMatchObject({ status: 429, code: undefined });
    if (!retainsReset) {
      expect(failure?.message).not.toMatch(
        /Next reset in|current account usage does not report an exhausted limit/,
      );
      expect(failure?.message).toContain("could not determine a reset time");
    } else {
      expect(failure?.message).toContain("Wait at least 2 minutes; the full reset time is unknown");
      expect(failure?.message).not.toContain("Next reset in");
    }
    expect(
      resolveCodexAccountUsageLimitResetAtMs(failure?.rateLimitsForProfile?.value, now),
    ).toBeUndefined();
  },
);

const healthyReserve = { primary: { usedPercent: 20 }, secondary: { usedPercent: 35 } };
it.each([
  ["metadata only", {}, true, "notice"],
  ["one healthy meter", { primary: { usedPercent: 20 }, secondary: null }, true, "notice"],
  ["both meters healthy", healthyReserve, false, "notice"],
  ["one healthy meter in read", { primary: { usedPercent: 20 } }, true, "read"],
  [
    "longer measured refusal in read",
    { primary: { usedPercent: 100, resetsAt: 1_900_021_600 } },
    true,
    "read",
  ],
  [
    "shorter measured refusal in read",
    { primary: { usedPercent: 100, resetsAt: 1_900_000_003 }, secondary: { usedPercent: 25 } },
    true,
    "read",
  ],
  ["both meters healthy in read", healthyReserve, false, "read"],
  ["a newer refusal than the healthy read", healthyReserve, true, "stale-read"],
] as const)(
  "settles a typed Reserve refusal after %s",
  async (_label, update, stillBlocked, lane) => {
    const now = 1_900_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const reset = now + 120_000;
    const client = Object.assign(clientIdentity(), {
      request: vi.fn(async () => {
        if (lane === "stale-read") {
          mergeCodexRateLimitsUpdate(client, {
            rateLimits: { limitId: "gpt-reserve", rateLimitReachedType: "rate_limit_reached" },
          });
        }
        const ordinary = {
          limitId: "codex",
          primary: { usedPercent: 100, resetsAt: reset / 1_000 },
          secondary: { usedPercent: 35 },
        };
        return {
          rateLimits: ordinary,
          ...(lane !== "notice" && {
            rateLimitsByLimitId: { codex: ordinary, "gpt-reserve": update },
          }),
        };
      }),
    });
    const checkpoint = captureCodexRateLimitCheckpoint();
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: {
        limitId: "gpt-reserve",
        rateLimitReachedType: "rate_limit_reached",
        ...(_label === "shorter measured refusal in read" && {
          primary: { usedPercent: 100, resetsAt: now / 1_000 + 120 },
        }),
      },
    });
    const promptError = streamedQuotaFailure(
      client,
      checkpoint,
      "Usage limit reached for Reserve. Please try again in 301s.",
    );
    if (lane === "notice") {
      mergeCodexRateLimitsUpdate(client, { rateLimits: { limitId: "gpt-reserve", ...update } });
    }
    const result = await refreshCodexUsageLimitPromptError({
      client,
      checkpoint,
      promptError,
    });
    expect(result?.reserveRefusal).toBe(stillBlocked ? "blocked" : "recovered");
    if (_label === "longer measured refusal in read") {
      expect(result?.message).toContain("Wait at least 6 hours");
    }
    if (_label === "shorter measured refusal in read") {
      expect(result?.message).toContain("Next reset in 3 seconds");
      expect(result?.message).not.toContain("301s");
    }
    if (_label === "metadata only") {
      expect(result?.message).toContain("Codex says to try again in 301s");
    }
    expect(resolveCodexAccountUsageLimitResetAtMs(result?.rateLimitsForProfile?.value, now)).toBe(
      reset,
    );
    expect(result?.promptError).toMatchObject({ status: 429, code: "rate_limit_reached" });
  },
);

it("keeps read availability across supplemental updates, but not a newer ordinary observation", () => {
  const client = clientIdentity();
  const now = 1_900_000_000_000;
  const resetsAt = now / 1_000 + 120;
  rememberCodexRateLimitsRead(client, {
    ordinaryUsageAllowed: true,
    rateLimits: snapshot("codex", 45),
  });
  mergeCodexRateLimitsUpdate(client, { rateLimits: snapshot("gpt-reserve", 100) });
  expect(readRecentCodexRateLimits(client)).toHaveProperty("ordinaryUsageAllowed", true);
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { ...snapshot("codex", 100), primary: { usedPercent: 100, resetsAt } },
  });
  expect(resolveCodexAccountUsageLimitResetAtMs(readRecentCodexRateLimits(client), now)).toBe(
    resetsAt * 1_000,
  );
});

it("does not copy a name-only Reserve window into a sparse ordinary update", () => {
  const client = clientIdentity();
  const now = 1_900_000_000_000;
  rememberCodexRateLimitsRead(client, {
    rateLimits: { limitId: "codex", primary: { usedPercent: 45 } },
    rateLimitsByLimitId: {
      codex: {
        limitName: "gpt-reserve",
        primary: { usedPercent: 100, resetsAt: now / 1000 + 120 },
      },
    },
  });
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { limitId: "codex", spendControlReached: false },
  });
  expect(
    resolveCodexAccountUsageLimitResetAtMs(readRecentCodexRateLimits(client), now),
  ).toBeUndefined();
});

it("keeps ordinary exhaustion when a sparse Reserve notification follows it", () => {
  const client = clientIdentity();
  const now = 1_900_000_000_000;
  const ordinaryReset = now / 1_000 + 120;
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: {
      ...snapshot("codex", 100),
      primary: { usedPercent: 100, resetsAt: ordinaryReset },
    },
  });
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: {
      ...snapshot(null, 100),
      limitName: "gpt-reserve",
      primary: { usedPercent: 100, resetsAt: ordinaryReset + 600 },
    },
  });
  const state = readRecentCodexRateLimitState(client);
  expect(resolveCodexAccountUsageLimitResetAtMs(state?.accountObservation?.value, now)).toBe(
    ordinaryReset * 1_000,
  );
  expect(state?.value).toHaveProperty(
    ["rateLimitsByLimitId", "gpt-reserve", "primary", "resetsAt"],
    ordinaryReset + 600,
  );
});
