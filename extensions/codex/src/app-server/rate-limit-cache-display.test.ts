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
  summarizeCodexAccountUsage,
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

it.each([
  { reached: true, allowance: undefined },
  { reached: false, allowance: true },
  { reached: true, allowance: false },
])(
  "keeps ordinary meters with spending status $reached and allowance $allowance",
  ({ reached, allowance }) => {
    const start = Date.UTC(2026, 10, 29);
    using now = vi.spyOn(Date, "now").mockReturnValue(start);
    const client = clientIdentity();
    rememberCodexRateLimitsRead(client, {
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 20 },
        secondary: { usedPercent: 35 },
        spendControlReached: !reached,
      },
    });
    now.mockReturnValue(start + 40_000);
    rememberCodexRateLimitsRead(client, {
      ...(allowance === undefined ? {} : { ordinaryUsageAllowed: allowance }),
      rateLimits: {
        limitId: "codex",
        planType: "pro",
        credits: { balance: "5" },
        spendControlReached: reached,
      },
    });
    const display = readRecentCodexRateLimits(client, 60_000, "saved-account");
    expect(display).toMatchObject({ rateLimits: { spendControlReached: reached } });
    if (allowance === false) {
      expect(display).toHaveProperty("ordinaryUsageAllowed", false);
    }
    expect(buildCodexAppServerUsageSnapshot(display, { accountDetails: true })).toMatchObject({
      windows: [{ usedPercent: 20 }, { usedPercent: 35 }],
      plan: "pro",
      billing: [{ type: "balance", amount: 5, unit: "credits" }],
    });
    now.mockReturnValue(start + 61_000);
    expect(readRecentCodexRateLimits(client, 60_000, "saved-account")).toBeUndefined();
  },
);

it("updates meterless allowance without reviving the previous refusal or extending meter age", () => {
  const client = clientIdentity();
  const start = Date.UTC(2026, 10, 29);
  using now = vi.spyOn(Date, "now").mockReturnValue(start);
  const saved = () => readRecentCodexRateLimits(client, 60_000, "saved-account");
  rememberCodexRateLimitsRead(client, {
    rateLimits: { limitId: "codex", primary: { usedPercent: 20 }, secondary: { usedPercent: 35 } },
  });
  now.mockReturnValue(start + 40_000);
  rememberCodexRateLimitsRead(client, { ordinaryUsageAllowed: false });
  expect(summarizeCodexAccountUsage(saved())?.blocked).toBe(true);
  const delayed = captureCodexRateLimitCheckpoint();
  rememberCodexRateLimitsRead(client, { ordinaryUsageAllowed: true });
  expect(summarizeCodexAccountUsage(saved())?.blocked).toBe(false);
  rememberCodexRateLimitsRead(client, { ordinaryUsageAllowed: false }, delayed);
  expect(summarizeCodexAccountUsage(saved())?.blocked).toBe(false);
  expect(
    buildCodexAppServerUsageSnapshot(saved()).windows.map((window) => window.usedPercent),
  ).toEqual([20, 35]);
  now.mockReturnValue(start + 61_000);
  expect(saved()).toBeUndefined();
});

it("retains the reason from a typed meterless refusal without refreshing the sample", () => {
  const client = clientIdentity();
  const start = Date.UTC(2026, 10, 29);
  using now = vi.spyOn(Date, "now").mockReturnValue(start);
  rememberCodexRateLimitsRead(client, {
    ordinaryUsageAllowed: true,
    rateLimits: { limitId: "codex", primary: { usedPercent: 20 }, secondary: { usedPercent: 35 } },
  });
  now.mockReturnValue(start + 40_000);
  rememberCodexRateLimitsRead(client, {
    rateLimits: {
      limitId: "codex",
      primary: null,
      secondary: null,
      rateLimitReachedType: "workspace_owner_credits_depleted",
    },
  });
  const saved = readRecentCodexRateLimits(client, 60_000, "saved-account");
  expect(saved).toHaveProperty(
    "rateLimits.rateLimitReachedType",
    "workspace_owner_credits_depleted",
  );
  expect(summarizeCodexAccountUsage(saved)).toMatchObject({ blocked: true });
  expect(
    buildCodexAppServerUsageSnapshot(saved).windows.map((window) => window.usedPercent),
  ).toEqual([20, 35]);
  now.mockReturnValue(start + 61_000);
  expect(readRecentCodexRateLimits(client, 60_000, "saved-account")).toBeUndefined();
});

it("does not revive credits or renew the selected sample after an older measured read", () => {
  const client = clientIdentity();
  const start = Date.UTC(2026, 10, 29);
  using now = vi.spyOn(Date, "now").mockReturnValue(start);
  const meters = { limitId: "codex", primary: { usedPercent: 20 }, secondary: { usedPercent: 35 } };
  rememberCodexRateLimitsRead(client, { rateLimits: { ...meters, credits: { balance: "8" } } });
  const older = captureCodexRateLimitCheckpoint();
  const newer = captureCodexRateLimitCheckpoint();
  rememberCodexRateLimitsRead(client, { rateLimits: { ...meters, credits: null } }, newer);
  now.mockReturnValue(start + 4_000);
  rememberCodexRateLimitsRead(
    client,
    { rateLimits: { ...meters, primary: { usedPercent: 40 }, credits: { balance: "2" } } },
    older,
  );
  const snapshot = buildCodexAppServerUsageSnapshot(
    readRecentCodexRateLimits(client, 60_000, "saved-account"),
    { accountDetails: true },
  );
  expect(snapshot.windows.map((window) => window.usedPercent)).toEqual([20, 35]);
  expect(snapshot.billing ?? []).toEqual([]);
  now.mockReturnValue(start + 61_000);
  expect(readRecentCodexRateLimits(client, 60_000, "saved-account")).toBeUndefined();
  expect(readRecentCodexRateLimits(client, 60_000)).toBeUndefined();
});

it.each([false, true])(
  "keeps sparse and complete read results identical when reversed: %s",
  (reverse) => {
    const client = clientIdentity();
    const start = Date.UTC(2026, 10, 29);
    using now = vi.spyOn(Date, "now").mockReturnValue(start);
    const older = captureCodexRateLimitCheckpoint();
    const newer = captureCodexRateLimitCheckpoint();
    const readComplete = () =>
      rememberCodexRateLimitsRead(
        client,
        {
          rateLimits: {
            limitId: "codex",
            planType: "pro",
            credits: { balance: "7" },
            primary: { usedPercent: 25 },
            secondary: { usedPercent: 40 },
          },
        },
        older,
      );
    const readPartial = () =>
      rememberCodexRateLimitsRead(
        client,
        {
          rateLimits: { limitId: "codex", primary: { usedPercent: 22 }, secondary: null },
        },
        newer,
      );
    const readDisplay = () => readRecentCodexRateLimits(client, 60_000, "saved-account");
    (reverse ? readPartial : readComplete)();
    now.mockReturnValue(start + 4_000);
    (reverse ? readComplete : readPartial)();
    expect(buildCodexAppServerUsageSnapshot(readDisplay(), { accountDetails: true })).toMatchObject(
      {
        plan: "pro",
        billing: [{ type: "balance", amount: 7, unit: "credits" }],
        windows: [{ usedPercent: 22 }, { usedPercent: 40 }],
      },
    );
    now.mockReturnValue(start + 59_000);
    expect(readDisplay()).toBeDefined();
    now.mockReturnValue(start + 61_000);
    expect(readDisplay()).toBeUndefined();
  },
);

it.each(["primary", "secondary"] as const)(
  "uses a fresh %s sample without bringing back the expired sibling",
  (key) => {
    const client = clientIdentity();
    const start = Date.UTC(2026, 10, 29);
    using now = vi.spyOn(Date, "now").mockReturnValue(start);
    const saved = () => readRecentCodexRateLimits(client, 60_000, "saved-account");
    rememberCodexRateLimitsRead(client, {
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 20 },
        secondary: { usedPercent: 35 },
      },
    });
    now.mockReturnValue(start + 61_000);
    expect(saved()).toBeUndefined();
    rememberCodexRateLimitsRead(client, {
      rateLimits: { limitId: "codex", [key]: { usedPercent: 22 } },
    });
    expect(
      buildCodexAppServerUsageSnapshot(saved()).windows.map((window) => window.usedPercent),
    ).toEqual([22]);
    now.mockReturnValue(start + 122_000);
    expect(saved()).toBeUndefined();
  },
);

it("orders windows independently when the newest measured read has only one window", () => {
  const client = clientIdentity();
  const start = Date.UTC(2026, 10, 29);
  using now = vi.spyOn(Date, "now").mockReturnValue(start);
  const [earliest, middle, latest] = Array.from({ length: 3 }, () =>
    captureCodexRateLimitCheckpoint(),
  );
  const remember = (
    checkpoint: typeof latest,
    primary: number | undefined,
    secondary: number | undefined,
  ) => {
    rememberCodexRateLimitsRead(
      client,
      {
        rateLimits: {
          limitId: "codex",
          primary: primary === undefined ? null : { usedPercent: primary },
          secondary: secondary === undefined ? null : { usedPercent: secondary },
        },
      },
      checkpoint,
    );
  };
  const meters = () =>
    buildCodexAppServerUsageSnapshot(
      readRecentCodexRateLimits(client, 60_000, "saved-account"),
    ).windows.map((window) => window.usedPercent);
  remember(latest, 22, undefined);
  expect(meters()).toEqual([22]);
  now.mockReturnValue(start + 4_000);
  remember(earliest, 25, 40);
  expect(meters()).toEqual([22, 40]);
  remember(middle, undefined, 38);
  expect(meters()).toEqual([22, 38]);
  now.mockReturnValue(start + 61_000);
  expect(meters()).toEqual([]);
});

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
  { newerReserve: false, newerAllowance: false },
  { newerReserve: true, newerAllowance: false },
  { newerReserve: false, newerAllowance: true },
])(
  "orders complete Reserve omissions with newer Reserve=$newerReserve and allowance=$newerAllowance",
  ({ newerReserve, newerAllowance }) => {
    const client = clientIdentity();
    const start = Date.UTC(2026, 10, 29);
    using now = vi.spyOn(Date, "now").mockReturnValue(start);
    const codex = {
      limitId: "codex",
      primary: { usedPercent: 20 },
      secondary: { usedPercent: 35 },
    };
    const reserve = (usedPercent: number) => ({
      rateLimits: { limitId: "gpt-reserve", secondary: { usedPercent } },
    });
    rememberCodexRateLimitsRead(client, { rateLimits: codex });
    mergeCodexRateLimitsUpdate(client, reserve(100));
    now.mockReturnValue(start + 61_000);
    const read = captureCodexRateLimitCheckpoint();
    if (newerReserve) {
      mergeCodexRateLimitsUpdate(client, reserve(25));
    }
    if (newerAllowance) {
      rememberCodexRateLimitsRead(client, {
        ordinaryUsageAllowed: true,
        rateLimits: { limitId: "codex" },
      });
    }
    rememberCodexRateLimitsRead(
      client,
      {
        rateLimits: codex,
        rateLimitsByLimitId: {
          codex,
          "gpt-reserve": { limitId: "gpt-reserve", primary: { usedPercent: 45 } },
        },
      },
      read,
    );
    const expectViews = (primary: number) => {
      const saved = readRecentCodexRateLimits(client, 60_000, "saved-account");
      expect(saved).toHaveProperty("rateLimitsByLimitId.gpt-reserve.primary.usedPercent", primary);
      if (newerAllowance) {
        expect(saved).toHaveProperty("ordinaryUsageAllowed", true);
      }
      if (newerReserve) {
        expect(saved).toHaveProperty("rateLimitsByLimitId.gpt-reserve.secondary.usedPercent", 25);
      } else {
        expect(saved).not.toHaveProperty("rateLimitsByLimitId.gpt-reserve.secondary");
      }
      expect(readRecentCodexRateLimits(client)).toHaveProperty(
        "rateLimitsByLimitId.gpt-reserve.secondary.usedPercent",
        newerReserve ? 25 : 100,
      );
    };
    expectViews(45);
    now.mockReturnValue(start + 65_000);
    rememberCodexRateLimitsRead(client, {
      rateLimits: { limitId: "codex" },
      rateLimitsByLimitId: {
        "gpt-reserve": { limitId: "gpt-reserve", primary: { usedPercent: 46 } },
      },
    });
    expectViews(46);
  },
);

it("keeps saved-account updates separate from retained Reserve retry evidence", () => {
  const client = clientIdentity();
  const start = Date.UTC(2026, 10, 29);
  using now = vi.spyOn(Date, "now").mockReturnValue(start);
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { limitId: "gpt-reserve", planType: "team", primary: { usedPercent: 100 } },
  });
  now.mockReturnValue(start + 1_000);
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { limitId: "gpt-reserve", planType: "pro", primary: null },
  });
  const usage = buildCodexAppServerUsageSnapshot(
    readRecentCodexRateLimits(client, 60_000, "saved-account"),
    { accountDetails: true },
  );
  expect(usage.plan).toBe("pro");
  expect(usage.windows).toEqual([]);
  expect(readRecentCodexRateLimits(client, 60_000)).toMatchObject({
    rateLimits: { primary: { usedPercent: 100 } },
  });
  rememberCodexRateLimitsRead(client, {
    rateLimits: { limitId: "gpt-reserve", secondary: { usedPercent: 46 } },
  });
  const afterRead = buildCodexAppServerUsageSnapshot(
    readRecentCodexRateLimits(client, 60_000, "saved-account"),
    { accountDetails: true },
  );
  expect(afterRead.windows.map((window) => window.usedPercent)).toEqual([46]);
  expect(readRecentCodexRateLimits(client, 60_000)).toMatchObject({
    rateLimits: { primary: { usedPercent: 100 }, secondary: { usedPercent: 46 } },
  });
});

it("does not insert an empty Reserve display row from a superseded read", () => {
  const client = clientIdentity();
  const olderRead = captureCodexRateLimitCheckpoint();
  const codex = { limitId: "codex", primary: { usedPercent: 20 }, secondary: { usedPercent: 35 } };
  rememberCodexRateLimitsRead(client, { rateLimits: codex });
  rememberCodexRateLimitsRead(
    client,
    { rateLimits: { limitId: "gpt-reserve", secondary: { usedPercent: 100 } } },
    olderRead,
  );
  const saved = readRecentCodexRateLimits(client, 60_000, "saved-account");
  expect(saved).toEqual({ rateLimits: codex });
});

it("keeps fresh Reserve retry guidance when a complete read omits the entire row", () => {
  const client = clientIdentity();
  const start = Date.UTC(2026, 10, 29);
  using now = vi.spyOn(Date, "now").mockReturnValue(start);
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: {
      limitId: "gpt-reserve",
      primary: { usedPercent: 25, resetsAt: start / 1_000 + 181 },
      secondary: { usedPercent: 100, resetsAt: start / 1_000 + 241 },
    },
  });
  now.mockReturnValue(start + 1_000);
  const codex = { limitId: "codex", primary: { usedPercent: 20 }, secondary: { usedPercent: 35 } };
  rememberCodexRateLimitsRead(client, { rateLimits: codex });
  expect(readRecentCodexRateLimits(client, 60_000, "saved-account")).toEqual({ rateLimits: codex });
  expect(
    formatCodexUsageLimitErrorMessage({
      codexErrorInfo: "usageLimitExceeded",
      rateLimits: readRecentCodexRateLimits(client),
    }),
  ).toContain("Next reset in 4 minutes");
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
