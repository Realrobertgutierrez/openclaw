import { MAX_DATE_TIMESTAMP_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { setLoggerOverride } from "../../logging/logger.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  createApiKeyCredential,
  createAuthProfileUsageStore as makeStore,
} from "./credential-fixtures.test-support.js";
import {
  markOAuthRefreshFailureSettled,
  OAuthRefreshFailureError,
} from "./oauth-refresh-failure.js";
import { createFailedOAuthRefreshFence, createOAuthRefreshFence } from "./oauth-refresh-marker.js";
import * as oauth from "./oauth.js";
import { prepareSharedAuthStoreOwnershipForNative } from "./path-resolve.native.js";
import { coerceProfileUsageStats } from "./profile-usage-stats.js";
import type { AuthProfileStore, ProfileUsageStats } from "./types.js";
import {
  mockLockedUpdateForStore,
  mockLockedUpdatesForStore,
  resetAuthProfileUsageMocks,
  storeMocks,
  usageMocks,
} from "./usage-fixture.test-support.js";
import {
  isProfileInCooldown,
  markAuthProfileBlockedUntil,
  markAuthProfileFailure,
  maybeReprobeWhamBlockedProfiles,
  reconcileAuthProfileQuotaBlocks,
  resolveProfilesUnavailableReason,
} from "./usage.js";
import { testing as authProfileUsageTesting } from "./usage.test-support.js";

const codexId = "openai:default";
const anthropicId = "anthropic:default";
const copilotId = "github-copilot:github";
const testNow = 1_700_000_000_000;
type FailureReason = Parameters<typeof markAuthProfileFailure>[0]["reason"];
const codexStore = (stats?: ProfileUsageStats) =>
  makeStore(stats === undefined ? undefined : { [codexId]: stats });
const blockedStats = (now: number): ProfileUsageStats => ({
  blockedUntil: now + 86_400_000,
  blockedReason: "subscription_limit",
  blockedSource: "wham",
});
function oauthProfile(store: AuthProfileStore, profileId = codexId) {
  const profile = store.profiles[profileId];
  if (profile?.type !== "oauth") {
    throw new Error("expected OAuth fixture");
  }
  return profile;
}
function resolvedCredential(credential: ReturnType<typeof oauthProfile>, profileId = codexId) {
  return {
    apiKey: credential.access,
    provider: "openai",
    profileId,
    profileType: "oauth" as const,
    credential,
    readCurrentCredential: null,
  };
}
const whamWindow = (used_percent: number, reset_after_seconds: number) => ({
  used_percent,
  reset_after_seconds,
});
const whamResponse = (
  limit_reached: boolean,
  primary_window?: ReturnType<typeof whamWindow>,
  secondary_window?: ReturnType<typeof whamWindow>,
) => ({
  rate_limit: { limit_reached, primary_window, secondary_window },
});
function expiredQuota(now: number, stats = blockedStats(now)) {
  const store = codexStore(stats);
  const profile = oauthProfile(store);
  const expires = profile.expires;
  profile.expires = now - 1;
  return {
    store,
    profile,
    expires,
    refreshed: { ...profile, access: "refreshed-access", expires: now + 3_600_000 },
  };
}
async function reprobe(
  store: AuthProfileStore,
  options: Partial<Omit<Parameters<typeof maybeReprobeWhamBlockedProfiles>[0], "store">> = {},
) {
  await maybeReprobeWhamBlockedProfiles({
    profileIds: [codexId],
    agentDir: "/tmp/quota-owner",
    ...options,
    store,
  });
}
const fetchMock = vi.hoisted(() => vi.fn());
const resolveApiKeyForProfileMock = vi.hoisted(() =>
  vi.fn<typeof import("./oauth.js").resolveApiKeyForProfile>(),
);

let resolveApiKeyForProfileSpy: MockInstance<typeof oauth.resolveApiKeyForProfile> | undefined;

// mock-isolation: Exercise quota planning and the real reducer without persistence workers.
vi.mock("./usage-write.js", async () => ({
  withAuthProfileUsage: (await import("./usage-fixture.test-support.js")).usageMocks
    .withAuthProfileUsage,
}));
// mock-isolation: Keep native auth-store I/O outside the in-memory quota fixture.
vi.mock(
  "./store-runtime.js",
  async () => (await import("./usage-fixture.test-support.js")).storeMocks,
);

beforeEach(() => {
  for (const mock of [...Object.values(storeMocks), fetchMock, resolveApiKeyForProfileMock]) {
    mock.mockReset();
  }
  storeMocks.resolvePersistedAuthProfileOwnerAgentDirAsync.mockImplementation(
    async (params: { agentDir?: string }) => params.agentDir,
  );
  resetAuthProfileUsageMocks();
  // Vitest can bypass manual factories during concurrent lazy imports. Keep both
  // quota operations on the same mocked export without serializing their work.
  resolveApiKeyForProfileSpy = vi
    .spyOn(oauth, "resolveApiKeyForProfile")
    .mockImplementation(resolveApiKeyForProfileMock);
  vi.stubGlobal("fetch", fetchMock);
  storeMocks.updateAuthProfileStoreWithLock.mockResolvedValue({ version: 1, profiles: {} });
});

afterEach(() => {
  resolveApiKeyForProfileSpy?.mockRestore();
  resolveApiKeyForProfileSpy = undefined;
  authProfileUsageTesting.resetWhamReprobeStateForTest();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function atTime(time: number, run: () => Promise<void>) {
  const clock = vi.spyOn(Date, "now").mockReturnValue(time);
  try {
    await run();
  } finally {
    clock.mockRestore();
  }
}
async function markFailureAt(store: AuthProfileStore, reason: FailureReason, time: number) {
  mockLockedUpdateForStore(store);
  await atTime(time, () => markAuthProfileFailure({ store, profileId: anthropicId, reason }));
}

describe("failure retry windows (#23516)", () => {
  it.each([
    [2_000, 2_000],
    [172_800_000, 172_800_000],
    [undefined, undefined],
    [0, undefined],
    [Infinity, undefined],
    [Number.MAX_SAFE_INTEGER, undefined],
  ])(
    "cools a rate limit down only for usable provider timing %s",
    async (retryAfterMs, expected) => {
      const store = makeStore(undefined);
      await atTime(testNow, () =>
        markAuthProfileFailure({
          store,
          profileId: anthropicId,
          reason: "rate_limit",
          retryAfterMs,
        }),
      );
      expect(store.usageStats?.[anthropicId]).toEqual({
        lastRateLimitAt: testNow,
        ...(expected === undefined
          ? {}
          : { cooldownUntil: testNow + expected, cooldownReason: "rate_limit" }),
      });
    },
  );

  it("keeps rate limits out of the counters that time other failures", async () => {
    const store = makeStore(undefined);
    await markFailureAt(store, "rate_limit", testNow);
    await markFailureAt(store, "rate_limit", testNow + 1);
    await markFailureAt(store, "auth", testNow + 2);
    expect(store.usageStats?.[anthropicId]).toMatchObject({
      cooldownReason: "auth",
      cooldownUntil: testNow + 2 + 30_000,
      errorCount: 1,
      failureCounts: { auth: 1 },
      lastRateLimitAt: testNow + 1,
    });
  });

  it.each([
    ["keeps active disabledUntil", 20 * 60 * 60 * 1000, 5, 20 * 60 * 60 * 1000],
    ["recomputes expired disabledUntil", -60_000, 2, 10 * 60 * 1000],
  ] as const)("%s on retry", async (_name, offset, failures, expected) => {
    const now = 1_000_000;
    const store = makeStore({
      [anthropicId]: {
        disabledUntil: now + offset,
        disabledReason: "billing",
        errorCount: 5,
        failureCounts: { billing: failures },
        lastFailureAt: now - 60_000,
      },
    });
    await markFailureAt(store, "billing", now);
    expect(store.usageStats?.[anthropicId]?.disabledUntil).toBe(now + expected);
  });

  it.each([
    ["cooldownUntil", "auth"],
    ["disabledUntil", "billing"],
  ] as const)("keeps recomputed %s inside the valid Date range", async (field, reason) => {
    const store = makeStore({});
    await markFailureAt(store, reason, MAX_DATE_TIMESTAMP_MS);
    expect(store.usageStats?.[anthropicId]?.[field]).toBe(MAX_DATE_TIMESTAMP_MS);
  });

  it.each(["timeout", "model_not_found", "overloaded"] as const)(
    "records no local cooldown or WHAM probe for %s, leaving the model and its fallbacks usable (#116464)",
    async (reason) => {
      const stats = { lastUsed: testNow - 1_000 };
      const store = makeStore({ [anthropicId]: { ...stats }, [codexId]: { ...stats } });
      for (const profileId of [anthropicId, codexId]) {
        await atTime(testNow, () =>
          markAuthProfileFailure({ store, profileId, reason, modelId: "missing-model" }),
        );
      }
      expect(store.usageStats).toEqual({ [anthropicId]: stats, [codexId]: stats });
      expect(usageMocks.withAuthProfileUsage).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

describe("markAuthProfileBlockedUntil", () => {
  const model = "gpt-5.4";
  const sibling = "gpt-5.4-mini";
  const now = Date.parse("2026-05-30T18:00:00.000Z");
  const block = (until: number) => ({
    until,
    reason: "subscription_limit" as const,
    source: "codex_rate_limits" as const,
  });
  async function blockAt(store: AuthProfileStore, blockedUntil: number, modelId?: string) {
    mockLockedUpdateForStore(store);
    await atTime(now, () =>
      markAuthProfileBlockedUntil({
        store,
        profileId: codexId,
        blockedUntil,
        source: "codex_rate_limits",
        modelId,
      }),
    );
  }
  const inCooldown = (store: AuthProfileStore, at: number, models: string[]) =>
    models.map((id) => isProfileInCooldown(store, codexId, at, id));

  it("keeps model blocks independent, never shortened, and expiring on their own resets", async () => {
    const store = codexStore();
    await blockAt(store, now + 60_000, model);
    await blockAt(store, now + 120_000, sibling);
    await blockAt(store, now + 30_000, sibling);
    const recorded = (wait: number) => ({ ...block(now + wait), observedAt: now });
    expect(store.usageStats?.[codexId]).toEqual({
      modelCooldowns: { [model]: recorded(60_000), [sibling]: recorded(120_000) },
      lastFailureAt: now,
    });
    expect(inCooldown(store, now, [model, sibling, "gpt-5.5"])).toEqual([true, true, false]);
    expect(inCooldown(store, now + 60_000, [model, sibling])).toEqual([false, true]);
  });

  it("adds a model block without narrowing or clearing profile-wide state", async () => {
    const profileWide = {
      blockedUntil: now + 120_000,
      blockedReason: "subscription_limit" as const,
      blockedSource: "wham" as const,
      cooldownUntil: now + 30_000,
      cooldownReason: "auth" as const,
      cooldownClassification: "wham_token_expired" as const,
    };
    const store = codexStore({ ...profileWide });
    await blockAt(store, now + 60_000, model);
    expect(store.usageStats?.[codexId]).toMatchObject({
      ...profileWide,
      modelCooldowns: { [model]: block(now + 60_000) },
    });
    expect(inCooldown(store, now + 60_000, [model, sibling])).toEqual([true, true]);
  });

  it("blocks the whole profile when the observation names no model", async () => {
    const store = codexStore({ modelCooldowns: { [model]: block(now + 300_000) } });
    await blockAt(store, now + 60_000);
    expect(store.usageStats?.[codexId]).toMatchObject({
      blockedUntil: now + 60_000,
      blockedReason: "subscription_limit",
      blockedSource: "codex_rate_limits",
      modelCooldowns: { [model]: block(now + 300_000) },
    });
    expect(inCooldown(store, now, [sibling])).toEqual([true]);
    expect(inCooldown(store, now + 60_000, [model, sibling])).toEqual([true, false]);
  });

  it.each([false, true])("settles quota with a saved credential (API key: %s)", async (apiKey) => {
    const blockedUntil = now + 60_000;
    const store = codexStore({
      modelCooldowns: { [model]: block(blockedUntil) },
      blockedUntil,
      blockedSource: "codex_rate_limits",
      blockedReason: "subscription_limit",
      lastAccountQuotaAt: now - 2000,
    });
    if (apiKey) {
      store.profiles[codexId] = { type: "api_key", provider: "openai", key: "test" };
    }
    const record = (reset: number | null, observedAt: number) => {
      mockLockedUpdateForStore(store);
      return atTime(now, () =>
        markAuthProfileBlockedUntil({
          store,
          profileId: codexId,
          source: "codex_rate_limits",
          blockedUntil: reset,
          observedAt,
        }),
      );
    };
    await record(null, now - 3000);
    expect(inCooldown(store, now, [model, sibling])).toEqual([true, true]);
    await record(null, now);
    await record(blockedUntil, now - 1000);
    expect(inCooldown(store, now, [model, sibling])).toEqual([true, false]);
    expect(store.usageStats?.[codexId]).toMatchObject({
      lastAccountQuotaAt: now,
      modelCooldowns: { [model]: block(blockedUntil) },
    });
    await record(blockedUntil, now + 1);
    expect(inCooldown(store, now, [model, sibling])).toEqual([true, true]);
  });

  it.each([null, 60_000])(
    "does not update a replacement credential using native quota from the old one (reset delay=%s)",
    async (resetDelay) => {
      const hold = {
        blockedUntil: now + 90 * 60_000,
        blockedReason: "subscription_limit",
        blockedSource: "wham",
      } as const;
      const observed = codexStore(hold);
      const replacement = codexStore(hold);
      oauthProfile(replacement).accountId = "different-account";
      mockLockedUpdateForStore(replacement);
      await atTime(now, () =>
        markAuthProfileBlockedUntil({
          store: observed,
          profileId: codexId,
          source: "codex_rate_limits",
          blockedUntil: resetDelay === null ? null : now + resetDelay,
          observedAt: now,
        }),
      );
      expect(observed.usageStats?.[codexId]).toEqual(hold);
    },
  );

  it("ignores blocked-until updates outside the valid Date range", async () => {
    const store = makeStore({});
    mockLockedUpdateForStore(store);
    await markAuthProfileBlockedUntil({
      store,
      profileId: codexId,
      blockedUntil: Number.MAX_SAFE_INTEGER,
      source: "codex_rate_limits",
    });
    expect(store.usageStats).toEqual({});
    expect(storeMocks.saveAuthProfileStore).not.toHaveBeenCalled();
  });
});

it("does not persist unverifiable failures for API-key profiles", async () => {
  const store = makeStore(undefined);
  store.profiles["azure-foundry:default"] = createApiKeyCredential("azure-foundry", "test-key");

  for (const profileId of ["azure-foundry:default", "openai:api-key"]) {
    await markAuthProfileFailure({ store, profileId, reason: "no_error_details" });
  }

  expect(store.usageStats).toBeUndefined();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(usageMocks.withAuthProfileUsage).not.toHaveBeenCalled();
  expect(storeMocks.saveAuthProfileStore).not.toHaveBeenCalled();
});

it("drops bookkeeping without an unlocked full-store save", async () => {
  const store = makeStore(undefined);
  const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
  usageMocks.record.mockResolvedValueOnce(null);
  setLoggerOverride({ level: "silent", consoleLevel: "warn" });
  try {
    await markAuthProfileFailure({ store, profileId: anthropicId, reason: "rate_limit" });
    expect(store.usageStats).toBeUndefined();
    expect(storeMocks.saveAuthProfileStore).not.toHaveBeenCalled();
    expect(
      consoleWarn.mock.calls.some(([line]) =>
        String(line).includes("dropped auth profile bookkeeping after locked store update failed"),
      ),
    ).toBe(true);
  } finally {
    setLoggerOverride(null);
    consoleWarn.mockRestore();
  }
});

describe("markAuthProfileFailure — WHAM-aware Codex cooldowns", () => {
  function mockWhamResponse(status: number, body?: unknown): void {
    fetchMock.mockResolvedValueOnce(
      new Response(body === undefined ? "{}" : JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  }

  async function markCodexFailureAt({
    store = makeStore({}),
    reason = "rate_limit",
    modelId,
    retryAfterMs,
    mockLock = true,
  }: {
    store?: AuthProfileStore;
    reason?: "auth" | "rate_limit" | "no_error_details" | "unknown";
    modelId?: string;
    retryAfterMs?: number;
    mockLock?: boolean;
  } = {}) {
    storeMocks.loadAuthProfileStoreWithoutExternalProfilesAsync.mockResolvedValue(store);
    if (mockLock) {
      mockLockedUpdateForStore(store);
    }
    await atTime(testNow, () =>
      markAuthProfileFailure({ store, profileId: codexId, reason, modelId, retryAfterMs }),
    );
    return store;
  }

  it.each([true, false])(
    "shares expired-credential recovery and waits for quota capacity (available: %s)",
    async (available) => {
      const now = Date.now();
      const blockedUntil = now + 86_400_000;
      const { store, refreshed } = expiredQuota(now);
      const entered = createDeferredCore();
      const release = createDeferredCore();
      resolveApiKeyForProfileMock.mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        store.profiles[codexId] = refreshed;
        return resolvedCredential(refreshed, codexId);
      });
      mockLockedUpdatesForStore(store);
      mockWhamResponse(
        200,
        available ? whamResponse(false) : whamResponse(true, whamWindow(100, 3600)),
      );
      const params = {
        store,
        profileIds: [codexId],
        agentDir: "/tmp/quota-owner",
        cfg: {},
      };
      const probes = [
        maybeReprobeWhamBlockedProfiles(params),
        maybeReprobeWhamBlockedProfiles(params),
      ];
      try {
        await Promise.race([entered.promise, Promise.all(probes)]);
        expect(resolveApiKeyForProfileMock).toHaveBeenCalledOnce();
        expect(resolveApiKeyForProfileMock).toHaveBeenCalledWith(
          expect.objectContaining({
            profileId: codexId,
            agentDir: params.agentDir,
            cfg: params.cfg,
            allowProfileFallback: false,
          }),
        );
        expect(fetchMock).not.toHaveBeenCalled();
        expect(store.usageStats?.[codexId]?.blockedUntil).toBe(blockedUntil);
      } finally {
        release.resolve();
        await Promise.all(probes);
      }
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0]?.[1].headers.Authorization).toBe("Bearer refreshed-access");
      expect(store.profiles[codexId]).toEqual(refreshed);
      if (available) {
        expect(store.usageStats?.[codexId]?.blockedUntil).toBeUndefined();
      } else {
        expect(store.usageStats?.[codexId]?.blockedReason).toBe("subscription_limit");
        expect(store.usageStats?.[codexId]?.blockedUntil).toBeGreaterThan(now);
      }
    },
  );

  it.each(["replaced credential", "removed credential"] as const)(
    "does not probe an expired recovery after a %s",
    async (change) => {
      const now = Date.now();
      const { store, refreshed } = expiredQuota(now);
      resolveApiKeyForProfileMock.mockImplementation(async () => {
        if (change === "removed credential") {
          delete store.profiles[codexId];
        } else {
          store.profiles[codexId] = { ...refreshed, access: "replacement-access" };
        }
        return resolvedCredential(refreshed, codexId);
      });
      mockLockedUpdatesForStore(store);
      await reprobe(store);
      expect(resolveApiKeyForProfileMock).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(store.usageStats?.[codexId]?.blockedUntil).toBe(now + 86_400_000);
    },
  );

  it("keeps a healthy caller-selected profile omitted from auth order after another refresh fails", async () => {
    const now = Date.now();
    const { store, profile, expires } = expiredQuota(now, {
      blockedUntil: now + 86_400_000,
      blockedReason: "subscription_limit",
    });
    store.profiles["openai:healthy"] = {
      ...profile,
      access: "healthy-access",
      expires,
    };
    const failure = new OAuthRefreshFailureError({
      provider: "openai",
      profileId: codexId,
      message: "refresh rejected",
    });
    markOAuthRefreshFailureSettled(failure);
    resolveApiKeyForProfileMock.mockRejectedValueOnce(failure);
    mockLockedUpdatesForStore(store);
    const dispatch = vi.fn();
    await reprobe(store, {
      profileIds: [codexId, "openai:healthy"],
      cfg: { auth: { order: { openai: [codexId] } } },
    }).then(dispatch);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(store.profiles["openai:healthy"]?.type).toBe("oauth");
    expect(isProfileInCooldown(store, "openai:healthy")).toBe(false);
    expect(isProfileInCooldown(store, "openai:default")).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("joins peer quota work before surfacing an unclassified refresh failure", async () => {
    const now = Date.now();
    const blocked = {
      blockedUntil: now + 86_400_000,
      blockedReason: "subscription_limit" as const,
    };
    const store = makeStore({ [codexId]: blocked, "openai:peer": { ...blocked } });
    const profile = oauthProfile(store, codexId);
    profile.expires = now - 1;
    store.profiles["openai:peer"] = { ...profile };
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const failure = new OAuthRefreshFailureError({
      provider: "openai",
      message: "refresh failed",
      cause: Object.assign(new Error("disk I/O error"), { errcode: 778 }),
    });
    resolveApiKeyForProfileMock.mockImplementation(async ({ profileId }) => {
      if (profileId === "openai:default") {
        throw failure;
      }
      entered.resolve();
      await release.promise;
      const refreshed = { ...profile, access: "peer-access", expires: now + 3_600_000 };
      store.profiles[profileId] = refreshed;
      return resolvedCredential(refreshed, profileId);
    });
    mockLockedUpdatesForStore(store);
    mockWhamResponse(200, whamResponse(false));
    let settled = false;
    const probe = reprobe(store, { profileIds: [codexId, "openai:peer"] });
    const observation = probe
      .catch(() => {})
      .finally(() => {
        settled = true;
      });
    try {
      await Promise.race([entered.promise, observation]);
      expect(settled).toBe(false);
    } finally {
      release.resolve();
      await observation;
    }
    await expect(probe).rejects.toBe(failure);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(store.usageStats?.["openai:peer"]?.blockedUntil).toBeUndefined();
  });

  it.each(["settled error", "unclassified error", "no credential"] as const)(
    "keeps normal auth preparation after credential recovery (%s)",
    async (outcome) => {
      const now = Date.now();
      const profileId = "openai:default";
      const store = makeStore({
        [profileId]: { blockedUntil: now + 86_400_000, blockedReason: "subscription_limit" },
      });
      const profile = oauthProfile(store, profileId);
      profile.expires = now - 1;
      store.profiles = { [profileId]: profile };
      const failure = new OAuthRefreshFailureError({
        provider: "openai",
        profileId,
        message: "refresh failed",
      });
      if (outcome === "settled error") {
        markOAuthRefreshFailureSettled(failure);
      }
      resolveApiKeyForProfileMock.mockImplementationOnce(async () => {
        store.profiles[profileId] = createFailedOAuthRefreshFence(
          createOAuthRefreshFence({ profileId, credential: profile }),
        );
        if (outcome === "no credential") {
          return null;
        }
        throw failure;
      });
      mockLockedUpdatesForStore(store);
      const config: OpenClawConfig = {
        models: {
          providers: { openai: { apiKey: "configured-platform-key", baseUrl: "", models: [] } },
        },
      };
      const params = {
        provider: "openai",
        modelId: "gpt-5.5",
        authProfileStore: store,
        config,
        agentDir: "/tmp/quota-owner",
      };
      const reconciliation =
        outcome === "no credential"
          ? maybeReprobeWhamBlockedProfiles({
              store,
              profileIds: [profileId],
              cfg: config,
              agentDir: params.agentDir,
            })
          : reconcileAuthProfileQuotaBlocks(params);
      if (outcome === "unclassified error") {
        await expect(reconciliation).rejects.toBe(failure);
        return;
      }
      const result = await reconciliation;
      if (outcome === "no credential") {
        expect(result).toEqual({ requiresAuthPreparation: true });
      }
      const { prepareAuthFixture } = await import("../runtime-plan/prepare-auth.test-support.js");
      const prepared = prepareAuthFixture({ ...params, env: {} });
      expect(prepared.attempts).toMatchObject([
        { kind: "direct", requiresPriorProfileAttempt: false },
      ]);
      expect(prepared.plan.credentialSource).toEqual({
        kind: "direct",
        evidence: "provider-config",
        authorization: "declared",
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(store.usageStats?.[profileId]?.blockedUntil).toBe(now + 86_400_000);
    },
  );

  const supplementalOnly = {
    ...whamResponse(false),
    additional_rate_limits: [{ rate_limit: whamResponse(true, whamWindow(100, 3_600)).rate_limit }],
  };
  const accountUntil = testNow + 6 * 3_600_000;
  it.each([
    ["wham", "has quota", whamResponse(false), undefined],
    ["codex_rate_limits", "has quota", whamResponse(false), undefined],
    [
      "wham",
      "has a sooner ordinary reset",
      { ...supplementalOnly, rate_limit: whamResponse(true, whamWindow(100, 60)).rate_limit },
      testNow + 60_000,
    ],
    ["wham", "is inconclusive", {}, accountUntil],
    ["wham", "has only an exhausted additional meter", supplementalOnly, testNow + 3_600_000],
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
      mockLockedUpdatesForStore(store);
      await atTime(now, () => reprobe(store, { forModel: modelId, now }));
      expect(fetchMock).toHaveBeenCalledOnce();
      const stats = store.usageStats?.[codexId];
      expect(stats?.lastProbeAt).toBe(now);
      expect(stats?.blockedUntil).toBe(blockedUntil);
      expect(stats?.modelCooldowns).toEqual(independent);
      expect(isProfileInCooldown(store, codexId, now, "healthy")).toBe(blockedUntil !== undefined);
    },
  );

  it.each([true, false])("rechecks legacy model quota (WHAM: %s)", async (wham) => {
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
      }),
    );
    mockWhamResponse(200, whamResponse(true, whamWindow(100, 3_600)));
    mockLockedUpdatesForStore(store);
    await atTime(now, () => reprobe(store, { forModel: modelId, now }));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(store.usageStats?.[codexId]?.modelCooldowns?.[modelId]?.until).toBe(now + 3_600_000);
    expect(isProfileInCooldown(store, codexId, now, "healthy")).toBe(false);
  });

  const available = whamResponse(false, whamWindow(45, 9_000));
  it.each([
    ["available quota", undefined, available],
    ["available quota", "gpt-5.5", available],
    ["supplemental exhaustion", "gpt-5.5", supplementalOnly],
  ] as const)(
    "preserves Retry-After with WHAM %s (model: %s)",
    async (_scenario, modelId, response) => {
      mockWhamResponse(200, response);
      const store = await markCodexFailureAt({ modelId, retryAfterMs: 60_000 });
      const window = { reason: "rate_limit", until: testNow + 60_000 };
      expect(store.usageStats?.[codexId]).toMatchObject(
        modelId
          ? { modelCooldowns: { [modelId]: window } }
          : { cooldownReason: window.reason, cooldownUntil: window.until },
      );
      expect(store.usageStats?.[codexId]?.blockedUntil).toBeUndefined();
      expect(isProfileInCooldown(store, codexId, testNow, "gpt-5.5-mini")).toBe(!modelId);
    },
  );

  it("keeps separately recorded model waits when a 429 is confirmed as account exhaustion", async () => {
    mockWhamResponse(200, whamResponse(true, whamWindow(90, 7_200), whamWindow(100, 28_800)));
    const independent = {
      "gpt-5.5-mini": { until: testNow + 90_000, reason: "rate_limit" },
    } as const;
    const store = await markCodexFailureAt({
      store: codexStore({ modelCooldowns: independent }),
      modelId: "gpt-5.5",
      retryAfterMs: 60_000,
    });
    expect(store.usageStats?.[codexId]).toMatchObject({
      blockedUntil: testNow + 28_800_000,
      blockedReason: "subscription_limit",
      blockedSource: "wham",
    });
    expect(store.usageStats?.[codexId]?.modelCooldowns).toEqual(independent);
    expect(isProfileInCooldown(store, codexId, testNow, "gpt-5.5-mini")).toBe(true);
  });

  it.each([
    ["fresh available quota", available, undefined, "fresh"],
    ["active provider window", available, 6 * 3_600_000, "cooldown"],
    [
      "team rolling",
      whamResponse(true, whamWindow(100, 7_200), whamWindow(85, 201_600)),
      7_200_000,
      "blocked",
    ],
    [
      "team weekly",
      whamResponse(true, whamWindow(90, 7_200), whamWindow(100, 28_800)),
      28_800_000,
      "blocked",
    ],
  ] as const)("maps %s to the expected cooldown", async (_name, response, expectedMs, state) => {
    const now = testNow;
    const store = makeStore(
      state === "fresh"
        ? undefined
        : {
            [codexId]: {
              cooldownUntil: now + 6 * 60 * 60 * 1000,
              cooldownReason: "rate_limit",
              lastRateLimitAt: now - 1_000,
            },
          },
    );
    mockWhamResponse(200, response);

    await markCodexFailureAt({ store });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]).toMatchObject([
      "https://chatgpt.com/backend-api/wham/usage",
      {
        method: "GET",
        headers: {
          Authorization: "Bearer codex-access-token",
          "ChatGPT-Account-Id": "acct_test_123",
          originator: "openclaw",
          "User-Agent": expect.stringMatching(/^openclaw\//),
        },
      },
    ]);
    const stats = store.usageStats?.[codexId];
    expect(stats?.lastProbeAt).toBe(now);
    if (state === "blocked") {
      expect(stats?.blockedUntil).toBe(now + (expectedMs ?? 0));
      expect(stats?.blockedReason).toBe("subscription_limit");
      expect(stats?.cooldownUntil).toBeUndefined();
    } else {
      // Available quota adds no local burst delay to a rate limit.
      expect(stats?.cooldownUntil).toBe(expectedMs === undefined ? undefined : now + expectedMs);
    }
  });

  it("does not apply a stale WHAM result after the profile changes", async () => {
    const store = makeStore(undefined);
    mockWhamResponse(200, whamResponse(false, whamWindow(45, 9_000)));
    const freshStore = structuredClone(store);
    freshStore.profiles[codexId] = createApiKeyCredential("openai", "rotated-api-key");
    usageMocks.readFresh.mockReturnValueOnce(store).mockReturnValue(freshStore);

    await markCodexFailureAt({ store, reason: "no_error_details", mockLock: false });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.usageStats).toBeUndefined();
    expect(storeMocks.saveAuthProfileStore).not.toHaveBeenCalled();
  });

  it.each([
    [401, 12, "auth", "wham_token_expired"],
    [403, 24, "auth_permanent", "wham_account_dead"],
  ] as const)(
    "persists WHAM HTTP %s auth classification and fallback reason",
    async (status, hours, reason, classification) => {
      const now = testNow;
      mockWhamResponse(status);
      const store = await markCodexFailureAt({ modelId: "gpt-5.6-luna" });
      expect(store.usageStats?.[codexId]).toMatchObject({
        cooldownUntil: now + hours * 3_600_000,
        cooldownReason: reason,
        cooldownClassification: classification,
      });
      // Credential health is profile-wide: a sibling model falls back for the same reason.
      expect(
        resolveProfilesUnavailableReason({
          store,
          profileIds: [codexId],
          now,
          forModel: "gpt-5.5",
        }),
      ).toBe(reason);
    },
  );

  it.each(["chatgpt-token-sharing", "chatgpt-identity"])(
    "keeps %s credentials out of Codex quota probes",
    async (authFlow) => {
      const now = testNow;
      const store = makeStore({});
      const profile = oauthProfile(store, codexId);
      profile.authFlow = authFlow;
      mockWhamResponse(401);

      await markCodexFailureAt({ store, retryAfterMs: 30_000 });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(store.usageStats?.[codexId]?.cooldownUntil).toBe(now + 30_000);

      const block = {
        blockedUntil: now + 86_400_000,
        blockedReason: "subscription_limit" as const,
      };
      store.usageStats = { [codexId]: { ...block } };
      await maybeReprobeWhamBlockedProfiles({ store, profileIds: [codexId], now });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(store.usageStats[codexId]).toEqual(block);
    },
  );

  it("skips WHAM probe for locally expired OAuth access tokens", async () => {
    const now = testNow;
    const store = codexStore({ cooldownClassification: "wham_token_expired" });
    const profile = oauthProfile(store, codexId);
    profile.expires = now - 1;
    mockWhamResponse(401);

    await markCodexFailureAt({ store, retryAfterMs: 30_000 });

    expect(fetchMock).not.toHaveBeenCalled();
    const stats = store.usageStats?.[codexId];
    expect(stats?.cooldownUntil).toBe(now + 30_000);
    expect(stats?.cooldownReason).toBe("rate_limit");
    expect(stats?.cooldownClassification).toBeUndefined();
  });

  it.each(["http", "network", "reset_after_seconds", "reset_at"] as const)(
    "falls back from an unusable WHAM %s response",
    async (failure) => {
      const response = new Response("server busy", { status: 500 });
      const cancel =
        failure === "http"
          ? vi.spyOn(response.body!, "cancel").mockResolvedValue(undefined)
          : undefined;
      if (failure === "http") {
        fetchMock.mockResolvedValueOnce(response);
      } else if (failure === "network") {
        fetchMock.mockRejectedValueOnce(new Error("network unavailable"));
      } else {
        mockWhamResponse(200, {
          rate_limit: {
            limit_reached: true,
            primary_window: { used_percent: 100, [failure]: Number.MAX_SAFE_INTEGER },
          },
        });
      }
      const reason = failure === "network" ? "unknown" : "rate_limit";
      const store = await markCodexFailureAt({ reason });
      const stats = store.usageStats?.[codexId];
      // A failed probe supplies no rate-limit deadline; other reasons keep local timing.
      expect(stats?.cooldownUntil).toBe(reason === "rate_limit" ? undefined : testNow + 30_000);
      expect(stats?.blockedUntil).toBeUndefined();
      expect(stats?.lastProbeAt).toBe(testNow);
      if (cancel) {
        expect(cancel).toHaveBeenCalledOnce();
      }
    },
  );
});

describe("markAuthProfileFailure — per-model cooldowns", () => {
  const now = 1_000_000;
  const sonnet = "claude-sonnet-4.6";
  const opus = "claude-opus-4.6";
  const rateLimit = (until: number) => ({ until, reason: "rate_limit" as const });
  function copilotStore(stats?: ProfileUsageStats) {
    const store = makeStore(stats === undefined ? undefined : { [copilotId]: stats });
    store.profiles[copilotId] = createApiKeyCredential("github-copilot", "ghu_test");
    return store;
  }
  async function failCopilot(
    store: AuthProfileStore,
    reason: FailureReason,
    modelId: string,
    retryAfterMs?: number,
  ) {
    await atTime(now, () =>
      markAuthProfileFailure({ store, profileId: copilotId, reason, modelId, retryAfterMs }),
    );
  }
  const inCooldown = (store: AuthProfileStore, at: number, models: string[]) =>
    models.map((id) => isProfileInCooldown(store, copilotId, at, id));

  it("gives each rate-limited model its own provider window that an earlier hint cannot shorten", async () => {
    const store = copilotStore();
    await failCopilot(store, "rate_limit", sonnet, 30_000);
    await failCopilot(store, "rate_limit", opus, 90_000);
    await failCopilot(store, "rate_limit", opus, 10_000);
    const recorded = (wait: number) => ({ ...rateLimit(now + wait), observedAt: now });
    expect(store.usageStats?.[copilotId]).toEqual({
      modelCooldowns: { [sonnet]: recorded(30_000), [opus]: recorded(90_000) },
    });
    expect(inCooldown(store, now, [sonnet, opus, "gpt-4.1"])).toEqual([true, true, false]);
    expect(inCooldown(store, now + 30_000, [sonnet, opus])).toEqual([false, true]);
    expect(
      resolveProfilesUnavailableReason({
        store,
        profileIds: [copilotId],
        now,
        forModel: "gpt-4.1",
      }),
    ).toBeNull();
  });

  it("does not replace an active model quota with a later Retry-After", async () => {
    const quota = { until: now + 30_000, reason: "subscription_limit" as const };
    const store = copilotStore({ modelCooldowns: { [sonnet]: quota } });
    await failCopilot(store, "rate_limit", sonnet, 90_000);
    expect(store.usageStats?.[copilotId]?.modelCooldowns).toEqual({ [sonnet]: quota });
    expect(inCooldown(store, now + 30_000, [sonnet, opus])).toEqual([false, false]);
  });

  it("records recoverable auth failure without shortening a profile-wide Retry-After", async () => {
    const cooldownUntil = now + 3_600_000;
    const store = copilotStore({ cooldownReason: "rate_limit", cooldownUntil });
    await failCopilot(store, "auth", sonnet);
    expect(store.usageStats?.[copilotId]).toMatchObject({
      cooldownReason: "auth",
      cooldownUntil,
      failureCounts: { auth: 1 },
    });
    expect(inCooldown(store, now + 30_000, [sonnet, opus])).toEqual([true, true]);
  });

  it.each(["auth", "rate_limit"] as const)(
    "does not narrow an active profile-wide %s window after a model rate limit",
    async (cooldownReason) => {
      const store = copilotStore({ cooldownReason, cooldownUntil: now + 60_000 });
      await failCopilot(store, "rate_limit", sonnet, 30_000);
      expect(store.usageStats?.[copilotId]).toMatchObject({
        cooldownReason,
        cooldownUntil: now + 60_000,
        modelCooldowns: { [sonnet]: rateLimit(now + 30_000) },
      });
      expect(inCooldown(store, now + 30_000, [sonnet, opus])).toEqual([true, true]);
    },
  );

  it("applies an auth failure on one model to the whole profile", async () => {
    const store = copilotStore({ modelCooldowns: { [sonnet]: rateLimit(now + 90_000) } });
    await failCopilot(store, "auth", opus);
    expect(store.usageStats?.[copilotId]).toMatchObject({
      cooldownReason: "auth",
      cooldownUntil: now + 30_000,
      modelCooldowns: { [sonnet]: rateLimit(now + 90_000) },
    });
    expect(
      resolveProfilesUnavailableReason({
        store,
        profileIds: [copilotId],
        now,
        forModel: "gpt-4.1",
      }),
    ).toBe("auth");
    expect(inCooldown(store, now + 30_000, [sonnet, "gpt-4.1"])).toEqual([true, false]);
  });
});
