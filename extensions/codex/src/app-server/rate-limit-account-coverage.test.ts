import { afterEach, expect, it, vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import type { JsonObject } from "./protocol.js";
import {
  captureCodexRateLimitCheckpoint,
  mergeCodexRateLimitsUpdate,
  readRecentCodexRateLimitState,
  rememberCodexRateLimitsRead,
} from "./rate-limit-cache.js";
import {
  buildCodexAppServerUsageSnapshot,
  resolveCodexAccountUsageLimitResetAtMs,
  summarizeCodexAccountRateLimits,
} from "./rate-limits.js";
import { CodexAppServerRpcError } from "./rpc-error.js";
import {
  readCodexTurnRateLimits,
  refreshCodexUsageLimitPromptError,
  resolveCodexPromptError,
  resolveCodexTurnStartError,
} from "./usage-limit-error.js";

const snapshot = (limitId: string, usedPercent: number) => ({
  limitId,
  primary: { usedPercent },
  secondary: null,
});

afterEach(() => vi.restoreAllMocks());

it("does not treat the raw cache as streamed retry guidance", async () => {
  const now = 1_900_000_000_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  const client = {
    request: vi
      .fn()
      .mockResolvedValueOnce({
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 45 },
          secondary: { usedPercent: 20 },
        },
      })
      .mockResolvedValue({ ordinaryUsageAllowed: true }),
  } as unknown as CodexAppServerClient;
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: {
      limitId: "gpt-reserve",
      primary: { usedPercent: 100, resetsAt: now / 1_000 + 600 },
    },
  });
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: {
      limitId: "gpt-reserve",
      rateLimitReachedType: "rate_limit_reached",
      primary: null,
      secondary: null,
    },
  });
  const checkpoint = captureCodexRateLimitCheckpoint();
  const native = resolveCodexPromptError(
    { message: "You've reached your usage limit.", codexErrorInfo: "usageLimitExceeded" },
    { model: "chat" },
  );
  const available = await refreshCodexUsageLimitPromptError({
    client,
    promptError: native,
    checkpoint,
  });
  expect(available?.message).toContain("current account usage does not report an exhausted limit");
  expect(available?.reserveRefusal).toBeUndefined();
  const reset = now + 120_000;
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 100, resetsAt: reset / 1_000 },
      secondary: { usedPercent: 20 },
    },
  });
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { limitId: "codex", rateLimitReachedType: "workspace_owner_credits_depleted" },
  });
  const exhausted = await refreshCodexUsageLimitPromptError({
    client,
    promptError: native,
    checkpoint,
  });
  expect(exhausted?.message).toContain("Next reset in 2 minutes");
  expect(resolveCodexAccountUsageLimitResetAtMs(exhausted?.rateLimitsForProfile?.value, now)).toBe(
    reset,
  );
  expect(exhausted?.promptError).toMatchObject({ code: undefined });
});

it("keeps a measured quota notice across a different turn's billing-only read", async () => {
  const now = 1_900_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const ordinary = {
    limitId: "codex",
    primary: { usedPercent: 20 },
    secondary: { usedPercent: 35 },
  };
  const client = {
    request: vi
      .fn()
      .mockResolvedValueOnce({
        ordinaryUsageAllowed: true,
        rateLimits: { limitId: "codex", planType: "pro", credits: { balance: "8" } },
      })
      .mockRejectedValueOnce(new Error("quota read unavailable")),
  } as unknown as CodexAppServerClient;
  rememberCodexRateLimitsRead(client, { rateLimits: ordinary });
  const first = captureCodexRateLimitCheckpoint();
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { ...ordinary, primary: { usedPercent: 100, resetsAt: now / 1000 + 300 } },
  });
  clock.mockReturnValue(now + 1);
  const second = captureCodexRateLimitCheckpoint();
  const promptError = resolveCodexPromptError(
    { message: "Usage limit reached.", codexErrorInfo: "usageLimitExceeded" },
    { model: "chat" },
  );
  const billing = await refreshCodexUsageLimitPromptError({
    client,
    promptError,
    checkpoint: second,
  });
  expect(billing?.accountBilling).toMatchObject({ state: "allowed", observedAt: now + 1 });
  expect(billing?.rateLimitsForProfile?.confirmedAccountCapacity).toBeUndefined();
  const display = readRecentCodexRateLimitState(client);
  expect(display?.updatedAtMs).toBe(now);
  expect(buildCodexAppServerUsageSnapshot(display?.value, { accountDetails: true })).toMatchObject({
    windows: [{ usedPercent: 100, resetAt: now + 300_000 }, { usedPercent: 35 }],
    plan: "pro",
    billing: [{ type: "balance", amount: 8, unit: "credits" }],
  });
  const quota = await refreshCodexUsageLimitPromptError({ client, promptError, checkpoint: first });
  expect(quota?.message).toContain("Next reset in 5 minutes");
  expect(resolveCodexAccountUsageLimitResetAtMs(quota?.rateLimitsForProfile?.value, now)).toBe(
    now + 300_000,
  );
});

it("does not replace newer displayed credit details with an older meterless allowance", () => {
  const client = {} as CodexAppServerClient;
  const older = captureCodexRateLimitCheckpoint();
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 20 },
      secondary: { usedPercent: 35 },
      credits: { balance: "8" },
    },
  });
  rememberCodexRateLimitsRead(
    client,
    {
      ordinaryUsageAllowed: true,
      rateLimits: { limitId: "codex", credits: { balance: "2" } },
    },
    older,
  );
  const value = readRecentCodexRateLimitState(client)?.value;
  expect(buildCodexAppServerUsageSnapshot(value, { accountDetails: true })).toMatchObject({
    windows: [{ usedPercent: 20 }, { usedPercent: 35 }],
    billing: [{ type: "balance", amount: 8, unit: "credits" }],
  });
});

it("keeps newer allowance metadata when an older reply contributes measured windows", () => {
  const client = {} as CodexAppServerClient;
  const ordinary = {
    limitId: "codex",
    primary: { usedPercent: 10 },
    secondary: { usedPercent: 25 },
  };
  rememberCodexRateLimitsRead(client, { rateLimits: ordinary });
  const pending = captureCodexRateLimitCheckpoint();
  rememberCodexRateLimitsRead(client, {
    ordinaryUsageAllowed: true,
    rateLimits: { limitId: "codex", credits: { balance: "8" } },
  });
  rememberCodexRateLimitsRead(
    client,
    {
      rateLimits: {
        ...ordinary,
        primary: { usedPercent: 20 },
        secondary: { usedPercent: 35 },
        credits: { balance: "2" },
      },
    },
    pending,
  );
  const value = readRecentCodexRateLimitState(client)?.value;
  expect(buildCodexAppServerUsageSnapshot(value, { accountDetails: true })).toMatchObject({
    windows: [{ usedPercent: 20 }, { usedPercent: 35 }],
    billing: [{ type: "balance", amount: 8, unit: "credits" }],
  });
});

it("only redates metadata fields actually sent with newer meters", () => {
  const client = {} as CodexAppServerClient;
  const ordinary = {
    limitId: "codex",
    primary: { usedPercent: 10 },
    secondary: { usedPercent: 25 },
  };
  rememberCodexRateLimitsRead(client, {
    rateLimits: {
      ...ordinary,
      credits: { balance: "2" },
      individualLimit: { remainingPercent: 68 },
    },
  });
  const pending = captureCodexRateLimitCheckpoint();
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: {
      ...ordinary,
      primary: { usedPercent: 20 },
      secondary: { usedPercent: 35 },
      planType: "pro",
    },
  });
  rememberCodexRateLimitsRead(
    client,
    {
      rateLimits: {
        ...ordinary,
        credits: { balance: "8" },
        individualLimit: { remainingPercent: 52 },
        planType: "team",
      },
    },
    pending,
  );
  const value = readRecentCodexRateLimitState(client)?.value;
  expect(value).toMatchObject({ rateLimits: { individualLimit: { remainingPercent: 52 } } });
  expect(buildCodexAppServerUsageSnapshot(value, { accountDetails: true })).toMatchObject({
    windows: [{ usedPercent: 20 }, { usedPercent: 35 }],
    billing: [{ type: "balance", amount: 8, unit: "credits" }],
    plan: "pro",
  });
});

it("adds account billing details without dropping a cached Reserve meter", () => {
  const client = {} as CodexAppServerClient;
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { limitId: "gpt-reserve", primary: { usedPercent: 35 } },
  });
  rememberCodexRateLimitsRead(client, {
    ordinaryUsageAllowed: true,
    rateLimits: { limitId: "codex", credits: { balance: "8" } },
  });
  const value = readRecentCodexRateLimitState(client)?.value;
  expect(buildCodexAppServerUsageSnapshot(value, { accountDetails: true })).toMatchObject({
    windows: [{ usedPercent: 35, groupLabel: expect.stringMatching(/Reserve/) }],
    billing: [{ type: "balance", amount: 8, unit: "credits" }],
  });
});

it("keeps a name-only Reserve row when a meterless read adds ordinary credits", () => {
  const client = {} as CodexAppServerClient;
  rememberCodexRateLimitsRead(client, {
    rateLimits: { limitId: "codex", primary: { usedPercent: 20 } },
    rateLimitsByLimitId: {
      codex: { limitName: "gpt-reserve", primary: { usedPercent: 35 } },
    },
  });
  rememberCodexRateLimitsRead(client, {
    ordinaryUsageAllowed: true,
    rateLimits: { limitId: "codex", credits: { balance: "8" } },
  });
  const value = readRecentCodexRateLimitState(client)?.value;
  expect(buildCodexAppServerUsageSnapshot(value, { accountDetails: true })).toMatchObject({
    windows: [
      { usedPercent: 20 },
      { usedPercent: 35, groupLabel: expect.stringMatching(/Reserve/) },
    ],
    billing: [{ type: "balance", amount: 8, unit: "credits" }],
  });
});

it("keeps ordinary meters when a billing allowance also updates Reserve", () => {
  const client = {} as CodexAppServerClient;
  rememberCodexRateLimitsRead(client, { rateLimits: snapshot("codex", 20) });
  const credits = { limitId: "codex", credits: { balance: "8" } };
  rememberCodexRateLimitsRead(client, {
    ordinaryUsageAllowed: true,
    rateLimits: credits,
    rateLimitsByLimitId: { codex: credits, "gpt-reserve": snapshot("gpt-reserve", 35) },
  });
  expect(
    buildCodexAppServerUsageSnapshot(readRecentCodexRateLimitState(client)?.value, {
      accountDetails: true,
    }),
  ).toMatchObject({
    windows: [
      { usedPercent: 20 },
      { usedPercent: 35, groupLabel: expect.stringMatching(/Reserve/) },
    ],
    billing: [{ type: "balance", amount: 8, unit: "credits" }],
  });
});

it.each([undefined, 45])(
  "keeps independent Reserve and credits when ordinary capacity is stale (newer Reserve: %s)",
  (newerReserve) => {
    const client = {} as CodexAppServerClient;
    const resetsAt = Math.ceil(Date.now() / 1000) + 300;
    const capacity = {
      limitId: "codex",
      primary: { usedPercent: 20 },
      secondary: { usedPercent: 25 },
    };
    rememberCodexRateLimitsRead(client, { rateLimits: { ...capacity, credits: { balance: "2" } } });
    const pending = captureCodexRateLimitCheckpoint();
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: {
        ...capacity,
        primary: { usedPercent: 100, resetsAt },
        secondary: { usedPercent: 35 },
        rateLimitReachedType: "rate_limit_reached",
      },
    });
    if (newerReserve !== undefined) {
      mergeCodexRateLimitsUpdate(client, { rateLimits: snapshot("gpt-reserve", newerReserve) });
    }
    const settled = rememberCodexRateLimitsRead(
      client,
      {
        ordinaryUsageAllowed: true,
        rateLimits: { ...capacity, credits: { balance: "8" } },
        rateLimitsByLimitId: { "gpt-reserve": snapshot("gpt-reserve", 30) },
      },
      pending,
    );
    expect(resolveCodexAccountUsageLimitResetAtMs(settled?.value)).toBe(resetsAt * 1000);
    const value = readRecentCodexRateLimitState(client)?.value;
    expect(buildCodexAppServerUsageSnapshot(value, { accountDetails: true })).toMatchObject({
      windows: [
        { usedPercent: 100, resetAt: resetsAt * 1000 },
        { usedPercent: 35 },
        { usedPercent: newerReserve ?? 30, groupLabel: expect.stringMatching(/Reserve/) },
      ],
      billing: [{ type: "balance", amount: 8, unit: "credits" }],
    });
  },
);

it.each(["enveloped", "bare", "keyed"] as const)(
  "projects %s cold startup refusal meters after a meterless allowance",
  async (shape) => {
    const now = 1_900_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const client = {
      request: vi.fn().mockResolvedValue({
        ordinaryUsageAllowed: true,
        rateLimits: { limitId: "codex", planType: "pro", credits: { balance: "8" } },
      }),
    } as unknown as CodexAppServerClient;
    const checkpoint = captureCodexRateLimitCheckpoint();
    const ordinary = {
      limitId: "codex",
      rateLimitReachedType: "rate_limit_reached",
      primary: { usedPercent: 100, resetsAt: now / 1000 + 300 },
      secondary: { usedPercent: 35 },
    };
    const rateLimits: JsonObject =
      shape === "bare"
        ? ordinary
        : shape === "keyed"
          ? { rateLimitsByLimitId: { codex: ordinary } }
          : { rateLimits: ordinary };
    const result = await resolveCodexTurnStartError({
      client,
      model: "chat",
      rateLimitsBeforeTurnStart: checkpoint,
      error: new CodexAppServerRpcError(
        {
          code: -32603,
          message: "Usage limit reached.",
          data: { codexErrorInfo: "usageLimitExceeded", rateLimits },
        },
        "turn/start",
      ),
    });
    expect(result?.rateLimitsForProfile?.confirmedAccountCapacity).toBeUndefined();
    expect(resolveCodexAccountUsageLimitResetAtMs(result?.rateLimitsForProfile?.value, now)).toBe(
      now + 300_000,
    );
    const value = readRecentCodexRateLimitState(client)?.value;
    expect(buildCodexAppServerUsageSnapshot(value, { accountDetails: true })).toMatchObject({
      windows: [{ usedPercent: 100, resetAt: now + 300_000 }, { usedPercent: 35 }],
      plan: "pro",
      billing: [{ type: "balance", amount: 8, unit: "credits" }],
    });
  },
);

it.each(["earlier notice", "inline refusal", "current notice", "newest Reserve"] as const)(
  "keeps startup and streamed refusal scope in receipt order: %s",
  async (billingSource) => {
    const client = {
      request: vi.fn().mockRejectedValue(new Error("quota read unavailable")),
    } as unknown as CodexAppServerClient;
    const billing = {
      rateLimits: { limitId: "codex", rateLimitReachedType: "workspace_owner_credits_depleted" },
    };
    const reserve = {
      rateLimits: { limitId: "gpt-reserve", rateLimitReachedType: "rate_limit_reached" },
    };
    if (billingSource === "earlier notice") {
      mergeCodexRateLimitsUpdate(client, billing);
    }
    const checkpoint = captureCodexRateLimitCheckpoint();
    if (billingSource === "newest Reserve") {
      mergeCodexRateLimitsUpdate(client, billing);
    }
    mergeCodexRateLimitsUpdate(client, reserve);
    if (billingSource === "current notice") {
      mergeCodexRateLimitsUpdate(client, billing);
    }
    const result = await resolveCodexTurnStartError({
      client,
      model: "chat",
      rateLimitsBeforeTurnStart: checkpoint,
      error: new CodexAppServerRpcError(
        {
          code: -32603,
          message: "You've reached your usage limit.",
          data: {
            codexErrorInfo: "usageLimitExceeded",
            ...(billingSource === "inline refusal" ? { rateLimits: billing } : {}),
          },
        },
        "turn/start",
      ),
    });
    const reserveOwnsFailure =
      billingSource === "earlier notice" || billingSource === "newest Reserve";
    const code = reserveOwnsFailure
      ? reserve.rateLimits.rateLimitReachedType
      : billing.rateLimits.rateLimitReachedType;
    expect(result?.promptError).toMatchObject({ code });
    expect(result?.reserveRefusal).toBe(reserveOwnsFailure ? "blocked" : undefined);
    if (billingSource !== "inline refusal") {
      const promptError = resolveCodexPromptError(
        {
          codexErrorInfo: "usageLimitExceeded",
          rateLimitsAtFailure: readCodexTurnRateLimits(client, checkpoint),
        },
        { model: "chat" },
      );
      const streamed = await refreshCodexUsageLimitPromptError({ client, promptError, checkpoint });
      expect(streamed?.promptError).toMatchObject({ code });
      expect(streamed?.reserveRefusal).toBe(reserveOwnsFailure ? "blocked" : undefined);
    }
  },
);

it.each([
  { scenario: "billing depletion", billing: "depleted", seconds: 120 },
  {
    scenario: "ordinary billing depletion",
    billing: "depleted",
    seconds: 120,
    ordinaryFailure: true,
  },
  { scenario: "billing allowance", billing: "allowed", seconds: 120 },
  {
    scenario: "billing allowance without a current meter",
    billing: "allowed",
    cold: true,
    minimum: true,
  },
  { scenario: "partial shorter meter", meterSeconds: 30, seconds: 120 },
  { scenario: "partial longer meter", meterSeconds: 300, seconds: 300, minimum: true },
  {
    scenario: "tied meter with exhausted sibling",
    meterSeconds: 120,
    untimedSibling: true,
    seconds: 120,
    minimum: true,
  },
  { scenario: "complete corrected meter", meterSeconds: 30, complete: true, seconds: 30 },
  { scenario: "complete healthy meters", complete: true, recovered: true },
  { scenario: "sparse spending cap", spendingCap: true },
])(
  "settles $scenario without conflating account restrictions and turn routing",
  async ({
    billing,
    ordinaryFailure = false,
    cold,
    meterSeconds,
    complete,
    seconds,
    minimum,
    recovered,
    spendingCap,
    untimedSibling,
  }) => {
    const now = 1_900_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const ordinary = {
      limitId: "codex",
      primary: { usedPercent: 20 },
      secondary: { usedPercent: 35 },
    };
    const request = vi.fn(async () => {
      if (spendingCap) {
        return { rateLimits: { limitId: "codex", spendControlReached: true } };
      }
      if (recovered) {
        return { rateLimits: ordinary };
      }
      if (meterSeconds !== undefined) {
        return {
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 100, resetsAt: now / 1000 + meterSeconds },
            ...(untimedSibling
              ? { secondary: { usedPercent: 100 } }
              : complete
                ? { secondary: ordinary.secondary }
                : {}),
          },
        };
      }
      return billing === "allowed"
        ? { ordinaryUsageAllowed: true, rateLimits: { limitId: "codex" } }
        : {
            rateLimits: {
              limitId: "codex",
              rateLimitReachedType: "workspace_owner_credits_depleted",
            },
          };
    });
    const client = { request } as unknown as CodexAppServerClient;
    rememberCodexRateLimitsRead(client, { rateLimits: ordinary });
    const checkpoint = captureCodexRateLimitCheckpoint();
    const reset = now / 1000 + 120;
    if (!cold) {
      mergeCodexRateLimitsUpdate(client, {
        rateLimits: { ...ordinary, primary: { usedPercent: 100, resetsAt: reset } },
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
            rateLimits: {
              rateLimits: {
                limitId: ordinaryFailure ? "codex" : "gpt-reserve",
                rateLimitReachedType: "rate_limit_reached",
              },
            },
          },
        },
        "turn/start",
      ),
    });
    expect(request).toHaveBeenCalledExactlyOnceWith(
      "account/rateLimits/read",
      undefined,
      expect.anything(),
    );
    if (billing) {
      expect(result?.accountBilling).toMatchObject({ state: billing, observedAt: now });
    } else {
      expect(result?.accountBilling).toBeUndefined();
    }
    expect(result?.reserveRefusal).toBe(ordinaryFailure ? undefined : "blocked");
    expect(result?.promptError).toHaveProperty("code", "rate_limit_reached");
    if (billing === "depleted") {
      expect(result?.message?.includes("restore workspace credits")).toBe(ordinaryFailure);
      if (ordinaryFailure) {
        expect(result?.message).toContain("Next reset in 2 minutes");
      }
    }
    const quota = result?.rateLimitsForProfile;
    expect(quota?.confirmedAccountCapacity).toBe(recovered);
    expect(quota?.spendControlReached).toBe(spendingCap);
    expect(quota?.minimumResetOnly).toBe(minimum);
    expect(
      resolveCodexAccountUsageLimitResetAtMs(
        quota?.value,
        now,
        quota?.spendControlReached,
        "lower-bound",
      ),
    ).toBe(seconds === undefined ? undefined : now + seconds * 1000);
  },
);

it.each([
  "untimed exhaustion",
  "explicit denial",
  "typed meterless denial",
  "typed meterless denial with older timing",
  "typed denial with a healthy sibling and older timing",
  "explicit allowance",
  "typed billing cause",
  "typed billing notice",
  "typed billing notice with timed sibling",
  "ordinary refusal notice",
  "spending cap behind billing notice",
] as const)("settles an older reply against a newer observation: %s", async (qualifier) => {
  const now = 1_900_000_000_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  const capacity = {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 20 },
      secondary: { usedPercent: 35 },
    },
  };
  const held = Promise.withResolvers<typeof capacity>();
  const denial = qualifier.includes("denial");
  const healthySibling = qualifier.includes("healthy sibling");
  const olderTiming = qualifier.endsWith("older timing");
  const allowance = qualifier === "explicit allowance";
  const spendingCap = qualifier === "spending cap behind billing notice";
  const noticeCause =
    qualifier === "ordinary refusal notice"
      ? "rate_limit_reached"
      : qualifier.startsWith("typed billing notice") || spendingCap
        ? "workspace_owner_credits_depleted"
        : undefined;
  const timedSibling = qualifier === "typed billing notice with timed sibling";
  const newerReply = denial
    ? qualifier === "explicit denial"
      ? { ordinaryUsageAllowed: false }
      : {
          rateLimits: {
            limitId: "codex",
            rateLimitReachedType: "rate_limit_reached",
            primary: null,
            secondary: healthySibling ? { usedPercent: 35 } : null,
          },
        }
    : qualifier === "untimed exhaustion"
      ? { rateLimits: { limitId: "codex", secondary: { usedPercent: 100 } } }
      : allowance
        ? { ordinaryUsageAllowed: true, ...capacity }
        : {
            rateLimits: {
              limitId: "codex",
              primary: { usedPercent: 100, resetsAt: now / 1_000 + 300 },
              rateLimitReachedType: "workspace_owner_credits_depleted",
            },
          };
  const client = {
    request: vi
      .fn()
      .mockImplementationOnce(() => held.promise)
      .mockResolvedValueOnce(noticeCause ? capacity : newerReply)
      .mockResolvedValueOnce({
        rateLimits: { ...capacity.rateLimits, spendControlReached: false },
      }),
  } as unknown as CodexAppServerClient;
  if (denial && !olderTiming) {
    rememberCodexRateLimitsRead(client, {
      rateLimits: {
        ...capacity.rateLimits,
        primary: { usedPercent: 100, resetsAt: now / 1_000 + 300 },
      },
    });
  }
  const promptError = resolveCodexPromptError(
    { message: "You've reached your usage limit.", codexErrorInfo: "usageLimitExceeded" },
    { model: "chat" },
  );
  const older = refreshCodexUsageLimitPromptError({ client, promptError });
  if (noticeCause) {
    if (timedSibling) {
      mergeCodexRateLimitsUpdate(client, {
        rateLimits: {
          limitId: "codex",
          secondary: { usedPercent: 100, resetsAt: now / 1_000 + 300 },
        },
      });
    }
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: { limitId: "codex", rateLimitReachedType: noticeCause },
    });
  } else {
    const newer = await refreshCodexUsageLimitPromptError({ client, promptError });
    expect(newer?.rateLimitsForProfile?.confirmedAccountCapacity).toBe(
      allowance ? true : undefined,
    );
  }
  const capped = { rateLimits: { ...capacity.rateLimits, spendControlReached: true } };
  const timed = {
    rateLimits: {
      ...capacity.rateLimits,
      primary: { usedPercent: 100, resetsAt: now / 1_000 + 300 },
    },
  };
  held.resolve(olderTiming ? timed : spendingCap ? capped : capacity);
  const settled = await older;
  expect(settled?.message).not.toContain("Next reset in");
  if (timedSibling || olderTiming) {
    expect(settled?.message).toContain("Wait at least 5 minutes; the full reset time is unknown.");
  } else {
    expect(settled?.message).not.toContain("Wait at least");
  }
  expect(settled?.rateLimitsForProfile?.confirmedAccountCapacity).toBe(
    allowance ? true : undefined,
  );
  if (olderTiming) {
    const observation = settled?.rateLimitsForProfile;
    expect(observation?.minimumResetOnly).toBe(true);
    expect(observation?.value).toHaveProperty(
      "rateLimits.rateLimitReachedType",
      "rate_limit_reached",
    );
    expect(
      resolveCodexAccountUsageLimitResetAtMs(observation?.value, now, false, "lower-bound"),
    ).toBe(now + 300_000);
  } else if (denial) {
    expect(settled?.rateLimitsForProfile?.value).toEqual(newerReply);
    expect(
      resolveCodexAccountUsageLimitResetAtMs(settled?.rateLimitsForProfile?.value, now),
    ).toBeUndefined();
    const recovered = await refreshCodexUsageLimitPromptError({ client, promptError });
    expect(recovered?.rateLimitsForProfile?.confirmedAccountCapacity).toBe(true);
  }
  if (noticeCause) {
    const later = await refreshCodexUsageLimitPromptError({ client, promptError });
    expect(later?.rateLimitsForProfile?.confirmedAccountCapacity).toBe(
      spendingCap ? undefined : true,
    );
    if (spendingCap) {
      const recovered = await refreshCodexUsageLimitPromptError({ client, promptError });
      expect(recovered?.rateLimitsForProfile?.confirmedAccountCapacity).toBe(true);
    }
  }
  if (allowance) {
    expect(summarizeCodexAccountRateLimits(readRecentCodexRateLimitState(client)?.value)).toEqual([
      "Codex is available.",
    ]);
  }
});

it.each(["split notices", "before refusal", "after receipt", "during refresh"] as const)(
  "only retires an inline Reserve refusal on a later complete notice: %s",
  async (scenario) => {
    const identity = {} as CodexAppServerClient;
    const notice = (meters: {
      primary?: { usedPercent: number };
      secondary?: { usedPercent: number };
    }) =>
      mergeCodexRateLimitsUpdate(identity, { rateLimits: { limitId: "gpt-reserve", ...meters } });
    const primary = { usedPercent: 20 };
    const secondary = { usedPercent: 35 };
    const client = Object.assign(identity, {
      request: vi.fn(async () => {
        if (scenario === "split notices") {
          notice({ primary });
          notice({ secondary });
        } else if (scenario === "during refresh") {
          notice({ primary, secondary });
        }
        return {
          rateLimits: {
            limitId: "codex",
            rateLimitReachedType: "workspace_owner_credits_depleted",
          },
        };
      }),
    });
    const refusal = { limitId: "gpt-reserve", rateLimitReachedType: "rate_limit_reached" };
    const checkpoint = captureCodexRateLimitCheckpoint();
    if (scenario === "before refusal") {
      notice({ primary, secondary });
    }
    const error = new CodexAppServerRpcError(
      {
        code: -32603,
        message: "Try again in 1 second.",
        data: {
          codexErrorInfo: "usageLimitExceeded",
          rateLimits: { rateLimits: refusal },
        },
      },
      "turn/start",
    );
    if (scenario === "after receipt") {
      notice({ primary, secondary });
    }
    const result = await resolveCodexTurnStartError({
      client,
      model: "chat",
      rateLimitsBeforeTurnStart: checkpoint,
      error,
    });
    expect(result?.promptError).toMatchObject({ code: "rate_limit_reached" });
    expect(result?.reserveRefusal).toBe(
      scenario === "split notices" || scenario === "before refusal" ? "blocked" : "recovered",
    );
  },
);

it.each([
  "untimed exhaustion",
  "missing secondary",
  "missing secondary after inline hold",
  "longer measured primary",
  "measured recovery",
  "sparse null after timed primary notice",
  "cold native single-meter reply",
  "null secondary after warm two-meter capacity",
  "sparse timed notice after warm two-meter capacity and failed read",
  "sparse timed notice contradicted during failed read",
  "sparse timed notice contradicted by successful partial read",
  "sparse timed notice followed by untimed credit depletion",
  "sparse timed notice followed by untimed credit depletion with current timed Reserve",
  "sparse timed notice followed by untimed credit depletion with current untimed Reserve",
  "older capacity reply",
  "older capacity reply after past-due exhaustion",
  "older capacity reply after exhaustion expires in flight",
  "newer healthy notice before stale exhaustion",
  "newer confirmed recovery",
  "explicit allowance",
])("only settles an account hold with sufficient read evidence: %s", async (scenario) => {
  const now = 1_900_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const identity = {} as CodexAppServerClient;
  const olderCapacity = scenario.startsWith("older capacity reply");
  const healthyNotice = scenario === "newer healthy notice before stale exhaustion";
  const pastDue = scenario.endsWith("past-due exhaustion");
  const expiresInFlight = scenario.endsWith("expires in flight");
  const failedSparseNotice = scenario.startsWith("sparse timed notice");
  const depletedCredits = scenario.includes("followed by untimed credit depletion");
  const reserveBlocked = scenario.endsWith("Reserve");
  const untimedReserve = scenario.endsWith("untimed Reserve");
  const warmTwoMeter =
    failedSparseNotice || scenario === "null secondary after warm two-meter capacity";
  const prior = {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: warmTwoMeter ? 30 : 100, resetsAt: now / 1_000 + 40 },
      secondary:
        scenario === "sparse null after timed primary notice"
          ? null
          : { usedPercent: warmTwoMeter ? 45 : 100, resetsAt: now / 1_000 + 120 },
    },
  };
  if (scenario === "missing secondary after inline hold") {
    const startError = await resolveCodexTurnStartError({
      client: identity,
      model: "chat",
      error: new CodexAppServerRpcError(
        {
          code: -32603,
          message: "Quota exhausted",
          data: { error: { codexErrorInfo: "usageLimitExceeded", rateLimits: prior } },
        },
        "turn/start",
      ),
      rateLimitsBeforeTurnStart: captureCodexRateLimitCheckpoint(),
    });
    expect(
      resolveCodexAccountUsageLimitResetAtMs(startError?.rateLimitsForProfile?.value, now),
    ).toBe(now + 120_000);
  } else if (scenario === "sparse null after timed primary notice") {
    mergeCodexRateLimitsUpdate(identity, prior);
  } else if (scenario !== "cold native single-meter reply") {
    rememberCodexRateLimitsRead(identity, prior);
  }
  clock.mockReturnValue(now + 1_000);
  const checkpoint = captureCodexRateLimitCheckpoint();
  if (warmTwoMeter) {
    mergeCodexRateLimitsUpdate(identity, {
      rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: now / 1000 + 120 } },
    });
  }
  if (reserveBlocked) {
    mergeCodexRateLimitsUpdate(identity, {
      rateLimits: {
        limitId: "gpt-reserve",
        primary: {
          usedPercent: 100,
          resetsAt: untimedReserve ? null : now / 1000 + 9,
        },
      },
    });
  }
  const client = Object.assign(identity, {
    request: vi.fn(async () => {
      if (depletedCredits) {
        return {
          rateLimits: {
            limitId: "codex",
            rateLimitReachedType: "workspace_owner_credits_depleted",
          },
        };
      }
      if (scenario === "sparse timed notice contradicted by successful partial read") {
        return { rateLimits: snapshot("codex", 20) };
      }
      if (failedSparseNotice) {
        if (scenario === "sparse timed notice contradicted during failed read") {
          mergeCodexRateLimitsUpdate(identity, { rateLimits: snapshot("codex", 20) });
        }
        throw new Error("account rate-limit read timed out");
      }
      if (scenario === "missing secondary") {
        mergeCodexRateLimitsUpdate(identity, { rateLimits: snapshot("codex", 20) });
      }
      if (olderCapacity || scenario === "newer confirmed recovery") {
        mergeCodexRateLimitsUpdate(identity, {
          rateLimits: {
            limitId: "codex",
            secondary: {
              usedPercent: 100,
              ...(pastDue || expiresInFlight
                ? { resetsAt: now / 1_000 + (expiresInFlight ? 2 : 0) }
                : {}),
            },
          },
        });
      }
      if (healthyNotice) {
        mergeCodexRateLimitsUpdate(identity, { rateLimits: snapshot("codex", 20) });
        return {
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 100, resetsAt: now / 1_000 + 300 },
            secondary: { usedPercent: 35 },
          },
        };
      }
      if (expiresInFlight) {
        clock.mockReturnValue(now + 2_001);
      }
      const reply = {
        ...(scenario === "explicit allowance" ? { ordinaryUsageAllowed: true } : {}),
        rateLimits: {
          ...snapshot("codex", 20),
          ...(scenario === "untimed exhaustion"
            ? {
                primary: { usedPercent: 100, resetsAt: now / 1_000 + 40 },
                secondary: { usedPercent: 100 },
              }
            : scenario === "measured recovery" ||
                olderCapacity ||
                scenario === "newer confirmed recovery"
              ? { secondary: { usedPercent: 35 } }
              : scenario === "longer measured primary"
                ? { primary: { usedPercent: 100, resetsAt: now / 1_000 + 300 } }
                : {}),
        },
      };
      if (scenario === "newer confirmed recovery") {
        mergeCodexRateLimitsUpdate(identity, reply);
      }
      return reply;
    }),
  });
  const promptError = resolveCodexPromptError(
    {
      message: "You've reached your usage limit.",
      codexErrorInfo: "usageLimitExceeded",
      rateLimitsAtFailure: reserveBlocked ? readCodexTurnRateLimits(client, checkpoint) : undefined,
    },
    { model: "chat" },
  );
  const settled = await refreshCodexUsageLimitPromptError({
    client,
    promptError,
    checkpoint: failedSparseNotice ? checkpoint : undefined,
  });
  const recovered = scenario === "measured recovery" || scenario === "newer confirmed recovery";
  if (scenario === "explicit allowance") {
    expect(settled?.accountBilling).toMatchObject({ state: "allowed", observedAt: now + 1_000 });
  }
  expect(settled?.rateLimitsForProfile?.confirmedAccountCapacity).toBe(
    recovered ? true : undefined,
  );
  const extended = scenario === "longer measured primary";
  const retained = scenario === "sparse timed notice after warm two-meter capacity and failed read";
  expect(
    resolveCodexAccountUsageLimitResetAtMs(settled?.rateLimitsForProfile?.value, Date.now()),
  ).toBe(extended ? now + 300_000 : retained ? now + 120_000 : undefined);
  if (reserveBlocked && !untimedReserve) {
    expect(settled?.message).toContain("Wait at least 8 seconds; the full reset time is unknown");
    expect(settled?.message).not.toContain("Next reset in");
  } else {
    expect(settled?.message).not.toContain("Next reset in");
  }
  if (depletedCredits) {
    expect(settled?.reserveRefusal).toBe(reserveBlocked ? "blocked" : undefined);
    expect(settled?.promptError).toHaveProperty("code", undefined);
    expect(settled?.message).not.toContain("does not report an exhausted limit");
    if (!reserveBlocked || untimedReserve) {
      expect(settled?.message).not.toContain("Wait at least");
    }
  }
  if (failedSparseNotice) {
    expect(settled?.message?.includes("Wait at least 2 minutes")).toBe(retained);
  }
  if (extended) {
    expect(settled?.message).toContain("Wait at least 5 minutes");
    expect(readRecentCodexRateLimitState(client)?.accountObservation?.value).toEqual(prior);
  }
  expect(settled?.message?.includes("does not report an exhausted limit")).toBe(recovered);
});
