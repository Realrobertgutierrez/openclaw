import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createAuthProfileUsageStore,
  whamTestIdentity,
} from "./credential-fixtures.test-support.js";
import { prepareSharedAuthStoreOwnershipForNative } from "./path-resolve.native.js";
import { coerceProfileUsageStats } from "./profile-usage-stats.js";
import type { AuthProfileStore, ProfileUsageStats } from "./types.js";
import { storeMocks } from "./usage-fixture.test-support.js";
import { isProfileInCooldown, maybeReprobeWhamBlockedProfiles } from "./usage.js";
import { testing } from "./usage.test-support.js";

// mock-isolation: replace the lock transport; eligibility and settlement use the production quota owner.
vi.mock(
  "./store-runtime.js",
  async () => (await import("./usage-fixture.test-support.js")).storeMocks,
);
const fetchMock = vi.fn();
const codexId = "openai:default";
const testNow = 1_700_000_000_000;
const accountUntil = testNow + 6 * 3_600_000;
const codexStore = (stats?: ProfileUsageStats) =>
  createAuthProfileUsageStore(stats ? { [codexId]: stats } : undefined);
const blockedStats = (now: number): ProfileUsageStats => ({
  blockedUntil: now + 86_400_000,
  blockedReason: "subscription_limit",
  blockedSource: "wham",
});
const whamWindow = (used_percent: number, reset_after_seconds: number) => ({
  used_percent,
  reset_after_seconds,
});
const whamResponse = (limit_reached: boolean, primary_window?: ReturnType<typeof whamWindow>) => ({
  ...whamTestIdentity,
  rate_limit: { limit_reached, primary_window },
});
function mockWhamResponse(status: number, body: unknown) {
  fetchMock.mockResolvedValueOnce(Response.json(body, { status }));
}
async function atTime(time: number, run: () => Promise<void>) {
  const clock = vi.spyOn(Date, "now").mockReturnValue(time);
  try {
    await run();
  } finally {
    clock.mockRestore();
  }
}
async function reprobe(store: AuthProfileStore, options: { forModel?: string; now?: number } = {}) {
  await maybeReprobeWhamBlockedProfiles({
    store,
    profileIds: [codexId],
    agentDir: "/tmp/quota-owner",
    ...options,
  });
}
function mockCommittedStore(initial: AuthProfileStore) {
  let committed = structuredClone(initial);
  storeMocks.updateAuthProfileStoreWithLock.mockImplementation(async ({ updater }) => {
    const fresh = structuredClone(committed);
    if (updater(fresh)) {
      committed = structuredClone(fresh);
    }
    return fresh;
  });
  storeMocks.loadAuthProfileStoreWithoutExternalProfilesAsync.mockImplementation(async () =>
    structuredClone(committed),
  );
  return () => structuredClone(committed);
}
beforeEach(() => {
  prepareSharedAuthStoreOwnershipForNative();
  fetchMock.mockReset();
  storeMocks.resolvePersistedAuthProfileOwnerAgentDirAsync.mockImplementation(
    async ({ agentDir }) => agentDir,
  );
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  testing.resetWhamReprobeStateForTest();
  vi.unstubAllGlobals();
});

it.each([
  ["acct_test_123", "user-a", true],
  ["other-account", "user-a", false],
  ["acct_test_123", "other-user", false],
  [undefined, "user-a", false],
  ["acct_test_123", undefined, false],
  [undefined, undefined, false],
] as const)(
  "reconciles credits for account %s and user %s",
  async (account_id, user_id, clears) => {
    const now = Date.now();
    const store = codexStore(blockedStats(now));
    mockCommittedStore(store);
    mockWhamResponse(200, {
      ...whamResponse(true, whamWindow(100, 3_600)),
      credits: { has_credits: true },
      account_id,
      user_id,
    });

    await reprobe(store);
    expect(store.usageStats?.[codexId]?.blockedUntil).toBe(clears ? undefined : now + 86_400_000);
  },
);

it.each(["model-a", "model-b"])(
  "respects a model-a upsell on the probed %s without clearing a sibling",
  async (model) => {
    const now = testNow;
    const scoped = {
      until: now + 86_400_000,
      reason: "subscription_limit",
      source: "wham",
    } as const;
    const store = codexStore({ modelCooldowns: { [model]: scoped, "model-c": scoped } });
    mockCommittedStore(store);
    mockWhamResponse(200, {
      ...whamResponse(true, whamWindow(100, 3_600)),
      credits: { has_credits: true },
      rate_limit_upsell: { blocked_model_slug: "model-a" },
    });
    await atTime(now, () => reprobe(store, { forModel: model, now }));
    expect(isProfileInCooldown(store, codexId, now, model)).toBe(model === "model-a");
    expect(isProfileInCooldown(store, codexId, now, "model-c")).toBe(true);
  },
);

it("re-arms only the stale model quota from the latest WHAM snapshot", async () => {
  const now = testNow;
  prepareSharedAuthStoreOwnershipForNative();
  const scoped = {
    until: now + 6 * 86_400_000,
    reason: "subscription_limit",
    source: "wham",
  } as const;
  const store = codexStore({ modelCooldowns: { "gpt-5.5": scoped, sibling: scoped } });
  mockWhamResponse(200, whamResponse(true, whamWindow(100, 3_600)));
  mockCommittedStore(store);
  await atTime(now, () => reprobe(store, { forModel: "gpt-5.5", now }));
  expect(store.usageStats?.[codexId]?.modelCooldowns?.["gpt-5.5"]?.until).toBe(now + 3_600_000);
  expect(store.usageStats?.[codexId]?.modelCooldowns?.sibling).toEqual(scoped);
});

const supplementalOnly = {
  ...whamResponse(false),
  additional_rate_limits: [{ rate_limit: whamResponse(true, whamWindow(100, 3_600)).rate_limit }],
};
it.each([
  ["wham", "has quota", whamResponse(false), undefined],
  ["codex_rate_limits", "has quota", whamResponse(false), undefined],
  [
    "codex_rate_limits",
    "has credits but no measured recovery",
    { ...whamResponse(true, whamWindow(100, 3_600)), credits: { has_credits: true } },
    accountUntil,
  ],
  [
    "wham",
    "has a sooner ordinary reset",
    whamResponse(true, whamWindow(100, 60)),
    testNow + 60_000,
  ],
  [
    "wham",
    "has both a sooner ordinary reset and a longer supplemental reset",
    { ...supplementalOnly, rate_limit: whamResponse(true, whamWindow(100, 60)).rate_limit },
    testNow + 3_600_000,
  ],
  ["wham", "is inconclusive", {}, accountUntil],
  ["wham", "has only an exhausted additional meter", supplementalOnly, accountUntil],
] as const)(
  "rechecks a %s account hold when WHAM %s without clearing independent model waits",
  async (source, _scenario, response, blockedUntil) => {
    const now = testNow;
    const modelId = "gpt-5.5";
    prepareSharedAuthStoreOwnershipForNative();
    const independent = {
      [modelId]: { until: accountUntil, reason: "subscription_limit", source: "wham" },
      "gpt-5.5-mini": { until: accountUntil, reason: "rate_limit" },
    } as const;
    const store = codexStore({
      blockedUntil: accountUntil,
      blockedReason: "subscription_limit",
      blockedSource: source,
      lastProbeAt: now - 600_000,
      modelCooldowns: independent,
    });
    expect(isProfileInCooldown(store, codexId, now, "healthy")).toBe(true);
    mockWhamResponse(200, response);
    mockCommittedStore(store);
    await atTime(now, () => reprobe(store, { forModel: modelId, now }));
    expect(fetchMock).toHaveBeenCalledOnce();
    const stats = store.usageStats?.[codexId];
    expect(stats?.lastProbeAt).toBe(now);
    expect(stats?.blockedUntil).toBe(blockedUntil);
    expect(stats?.modelCooldowns).toEqual(independent);
    expect(isProfileInCooldown(store, codexId, now, "healthy")).toBe(blockedUntil !== undefined);
  },
);

it.each([true, false])(
  "rechecks legacy model quota without clearing its throttle (WHAM: %s)",
  async (wham) => {
    const now = testNow;
    const modelId = "gpt-5.5";
    prepareSharedAuthStoreOwnershipForNative();
    const store = codexStore(
      coerceProfileUsageStats({
        blockedUntil: now + 6 * 86_400_000,
        blockedReason: "subscription_limit",
        blockedSource: wham ? "wham" : "codex_rate_limits",
        blockedScope: "model",
        blockedModel: modelId,
        cooldownModel: modelId,
        cooldownReason: "rate_limit",
        cooldownUntil: now + 7_200_000,
        lastProbeAt: now - 300_000,
      }),
    );
    mockWhamResponse(200, whamResponse(true, whamWindow(100, 3_600)));
    mockCommittedStore(store);
    await atTime(now - 1, () => reprobe(store, { forModel: modelId, now: now - 1 }));
    expect(fetchMock).not.toHaveBeenCalled();
    await atTime(now, () => reprobe(store, { forModel: modelId, now }));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(store.usageStats?.[codexId]?.modelCooldowns?.[modelId]?.until).toBe(now + 3_600_000);
    expect(isProfileInCooldown(store, codexId, now, "healthy")).toBe(false);

    const next = now + 300_000;
    mockWhamResponse(200, whamResponse(false));
    await atTime(next, () => reprobe(store, { forModel: modelId, now: next }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(store.usageStats?.[codexId]?.modelCooldowns?.[modelId]).toEqual({
      reason: "rate_limit",
      until: now + 7_200_000,
    });
    expect(isProfileInCooldown(store, codexId, next, modelId)).toBe(true);
  },
);

it.each(["account then model", "concurrent models"] as const)(
  "lets separate WHAM targets settle independently: %s",
  async (scenario) => {
    const now = testNow;
    const first = "gpt-5.5";
    const second = "gpt-5.5-mini";
    const legacy = { until: accountUntil, reason: "subscription_limit", source: "wham" } as const;
    const unrelated = { until: accountUntil, reason: "rate_limit" } as const;
    prepareSharedAuthStoreOwnershipForNative();
    const store = codexStore({
      ...(scenario === "account then model" ? blockedStats(now) : {}),
      modelCooldowns: { [first]: legacy, [second]: legacy, other: unrelated },
    });
    mockWhamResponse(200, whamResponse(false));
    mockWhamResponse(200, whamResponse(false));
    const readCommitted = mockCommittedStore(store);
    const stats = () => readCommitted().usageStats?.[codexId];
    await atTime(now, async () => {
      if (scenario === "account then model") {
        await reprobe(store, { forModel: first, now });
        expect(stats()?.blockedUntil).toBeUndefined();
        expect(stats()?.modelCooldowns?.[first]).toEqual(legacy);
        await reprobe(store, { forModel: first, now });
        expect(stats()?.modelCooldowns?.[second]).toEqual(legacy);
      } else {
        const peers = [first, first, second].map((forModel) => ({
          forModel,
          view: readCommitted(),
        }));
        await Promise.all(peers.map(({ forModel, view }) => reprobe(view, { forModel, now })));
        for (const { forModel, view } of peers) {
          expect(view.usageStats?.[codexId]?.modelCooldowns?.[forModel]).toBeUndefined();
        }
        expect(stats()?.modelCooldowns?.[second]).toBeUndefined();
      }
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(stats()?.modelCooldowns?.[first]).toBeUndefined();
    expect(stats()?.modelCooldowns?.other).toEqual(unrelated);
  },
);

it("keeps a model's five-minute probe interval after reloading its usage", async () => {
  const first = "gpt-5.5",
    now = testNow;
  prepareSharedAuthStoreOwnershipForNative();
  const store = codexStore({
    modelCooldowns: {
      [first]: {
        until: accountUntil,
        reason: "subscription_limit",
        source: "wham",
      },
    },
  });
  mockWhamResponse(200, whamResponse(true, whamWindow(100, 3600)));
  const readCommitted = mockCommittedStore(store);
  await atTime(now, () => reprobe(store, { forModel: first, now }));
  const restored = codexStore(coerceProfileUsageStats(readCommitted().usageStats?.[codexId]));
  mockCommittedStore(restored);
  await atTime(now + 60_000, () => reprobe(restored, { forModel: first, now: now + 60_000 }));
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(restored.usageStats?.[codexId]?.modelCooldowns?.[first]?.until).toBe(now + 3_600_000);
});
