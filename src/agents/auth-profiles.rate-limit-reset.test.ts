import { afterAll, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../state/openclaw-agent-db.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./auth-profiles/runtime-snapshots.js";
import { writePersistedAuthProfileStateRaw } from "./auth-profiles/sqlite.js";
import {
  ensureAuthProfileStore as loadStore,
  saveAuthProfileStore as saveStore,
} from "./auth-profiles/store-runtime.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { getStoredRateLimitResetAt } from "./auth-profiles/usage-state.js";
import {
  isProfileInCooldown,
  markAuthProfileFailure as markFailure,
  settleObservedAuthProfileQuota as blockUntil,
} from "./auth-profiles/usage.js";

vi.mock("./cli-credentials.js", () => ({
  readCodexCliCredentialsCached: () => null,
  readMiniMaxCliCredentialsCached: () => null,
}));
// mock-isolation: Usage-state fixtures own the seeded profiles; ambient provider discovery must not add credentials.
vi.mock("../plugins/provider-external-auth-core.js", async () =>
  (await import("../plugins/provider-external-auth.test-support.js")).createExternalAuthMock(),
);

const tempDirs = createTempDirTracker();
afterAll(async () => {
  clearRuntimeAuthProfileStoreSnapshots();
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  tempDirs.cleanup();
});

const profileId = "anthropic:default";
const apiKey = (provider: string, key: string) => ({ type: "api_key" as const, provider, key });
const saveOptions = { filterExternalAuthProfiles: false, syncExternalCli: false };
function fixture(usageStats?: AuthProfileStore["usageStats"]) {
  const agentDir = tempDirs.make("openclaw-auth-");
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      [profileId]: apiKey("anthropic", "sk-default"),
      "local:default": apiKey("local", "synthetic-key"),
    },
    usageStats,
  };
  saveStore(store, agentDir, saveOptions);
  return { store: loadStore(agentDir), agentDir };
}

describe("provider-driven rate-limit cooldowns", () => {
  const model = "claude-test";
  const hour = 60 * 60_000;
  const reload = (agentDir: string) => {
    clearRuntimeAuthProfileStoreSnapshots();
    return loadStore(agentDir);
  };

  it("does not let a retired local timeout hide the next explicit provider reset", async () => {
    const timeoutUntil = Date.now() + 5 * 60_000;
    const auth = fixture({
      [profileId]: { cooldownReason: "timeout", cooldownUntil: timeoutUntil, cooldownModel: model },
    });
    const recordRetry = (retryAfterMs: number) =>
      markFailure({ ...auth, profileId, reason: "rate_limit", modelId: model, retryAfterMs });
    await recordRetry(90_000);
    await recordRetry(90_000);
    const saved = reload(auth.agentDir);
    expect(saved.usageStats?.[profileId]?.cooldownUntil).toBeUndefined();
    const resetAt = saved.usageStats?.[profileId]?.modelCooldowns?.[model]?.until;
    expect(resetAt).toBeLessThan(timeoutUntil);
    expect(getStoredRateLimitResetAt(saved, [profileId], model)).toBe(resetAt);

    await recordRetry(10 * 60_000);
    expect(getStoredRateLimitResetAt(reload(auth.agentDir), [profileId], model)).toBeGreaterThan(
      timeoutUntil,
    );
  });

  it.each([false, true])(
    "displays a longer account cooldown only with provider provenance: %s",
    async (proven) => {
      const until = Date.now() + 5 * 60_000;
      const auth = fixture({
        [profileId]: {
          cooldownReason: "rate_limit",
          cooldownUntil: until,
          ...(proven ? { rateLimitReset: { at: until } } : {}),
        },
      });
      await markFailure({ ...auth, profileId, reason: "rate_limit", retryAfterMs: 90_000 });
      await markFailure({ ...auth, profileId, reason: "rate_limit" });
      const store = reload(auth.agentDir);
      expect(isProfileInCooldown(store, profileId, Date.now(), model)).toBe(true);
      expect(getStoredRateLimitResetAt(store, [profileId], model)).toBe(proven ? until : undefined);
    },
  );

  it("cools a rate-limited model down for exactly the provider's retry window", async () => {
    const auth = fixture();
    const before = Date.now();
    const retryAfterMs = 36 * hour;
    await markFailure({ ...auth, profileId, reason: "rate_limit", modelId: model, retryAfterMs });
    const after = Date.now();
    const stats = reload(auth.agentDir).usageStats?.[profileId];
    const cooldown = stats?.modelCooldowns?.[model];
    expect(cooldown?.reason).toBe("rate_limit");
    expect(cooldown?.until).toBeGreaterThanOrEqual(before + retryAfterMs);
    expect(cooldown?.until).toBeLessThanOrEqual(after + retryAfterMs);
    expect(stats?.failureCounts).toBeUndefined();
    expect(stats?.errorCount).toBeUndefined();
  });

  it("leaves the profile usable when concurrent rate limits carry no provider timing", async () => {
    const auth = fixture();
    await Promise.all(
      Array.from({ length: 12 }, () =>
        markFailure({ ...auth, profileId, reason: "rate_limit", modelId: model }),
      ),
    );
    const store = reload(auth.agentDir);
    expect(isProfileInCooldown(store, profileId, Date.now(), model)).toBe(false);
    expect(store.usageStats?.[profileId]?.modelCooldowns).toBeUndefined();
    expect(store.usageStats?.[profileId]?.failureCounts).toBeUndefined();
    expect(store.usageStats?.[profileId]?.lastRateLimitAt).toEqual(expect.any(Number));
  });

  it("follows the latest provider deadline without escalating repeated failures", async () => {
    const auth = fixture();
    const fail = (retryAfterMs: number, modelId = model) =>
      markFailure({ ...auth, profileId, reason: "rate_limit", modelId, retryAfterMs });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await fail(60_000);
    }
    const repeated = reload(auth.agentDir).usageStats?.[profileId];
    expect(repeated?.modelCooldowns?.[model]?.until).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(repeated?.failureCounts).toBeUndefined();

    const before = Date.now();
    await fail(2 * hour);
    const extended = reload(auth.agentDir).usageStats?.[profileId]?.modelCooldowns?.[model]?.until;
    expect(extended).toBeGreaterThanOrEqual(before + 2 * hour);
    // A shorter answer for another concurrent request cannot reopen the window early.
    await fail(1_000);
    expect(reload(auth.agentDir).usageStats?.[profileId]?.modelCooldowns?.[model]?.until).toBe(
      extended,
    );
    await fail(60_000, "sibling");
    const shared = reload(auth.agentDir);
    expect(getStoredRateLimitResetAt(shared, [profileId], model)).toBe(extended);
    const sibling = shared.usageStats?.[profileId]?.modelCooldowns?.sibling?.until;
    expect(sibling).toBeLessThan(before + 2 * hour);
    expect(getStoredRateLimitResetAt(shared, [profileId], "sibling")).toBe(sibling);
    expect(getStoredRateLimitResetAt(shared, [profileId], "healthy")).toBeUndefined();
  });

  it("releases a profile locked by the retired local rate-limit backoff on upgrade", async () => {
    const auth = fixture();
    const now = Date.now();
    const legacy = {
      cooldownUntil: now + 23 * hour,
      cooldownReason: "rate_limit",
      cooldownModel: model,
      errorCount: 14,
      failureCounts: { rate_limit: 14 },
      lastFailureAt: now - 60_000,
    };
    // Raw rows bypass the current writer, exactly as an older release left them.
    const measuredProfile = "local:default";
    writePersistedAuthProfileStateRaw(
      {
        version: 1,
        usageStats: {
          [profileId]: legacy,
          [measuredProfile]: { ...legacy, rateLimitReset: { at: legacy.cooldownUntil, model } },
        },
      },
      auth.agentDir,
    );
    const upgraded = reload(auth.agentDir);
    expect(isProfileInCooldown(upgraded, profileId, now, model)).toBe(false);
    expect(upgraded.usageStats?.[profileId]).toEqual({
      lastFailureAt: now - 60_000,
      lastRateLimitAt: now - 60_000,
    });
    expect(getStoredRateLimitResetAt(upgraded, [measuredProfile], model)).toBe(
      legacy.cooldownUntil,
    );
    expect(getStoredRateLimitResetAt(upgraded, [measuredProfile], "sibling")).toBeUndefined();

    // The first provider-timed failure after upgrade is not held to the old window.
    await markFailure({
      ...auth,
      store: upgraded,
      profileId,
      reason: "rate_limit",
      modelId: model,
      retryAfterMs: 5_000,
    });
    const persisted = reload(auth.agentDir);
    expect(persisted.usageStats?.[profileId]?.modelCooldowns?.[model]?.until).toBeLessThanOrEqual(
      Date.now() + 5_000,
    );
    expect(getStoredRateLimitResetAt(persisted, [measuredProfile], model)).toBe(
      legacy.cooldownUntil,
    );
  });

  it("enforces a partial account floor without advertising it as an exact reset", async () => {
    const auth = fixture();
    const observedAt = Date.now();
    const floor = observedAt + 2 * hour;
    const report = (blockedUntil: number, offset: number, partialAccountQuota = false) =>
      blockUntil({
        ...auth,
        profileId,
        source: "codex_rate_limits",
        blockedUntil,
        observedAt: observedAt + offset,
        partialAccountQuota,
      });
    await report(observedAt + hour, 0);
    expect(getStoredRateLimitResetAt(reload(auth.agentDir), [profileId], model)).toBe(
      observedAt + hour,
    );
    await report(observedAt + hour / 2, 1, true);
    const lower = reload(auth.agentDir);
    expect(lower.usageStats?.[profileId]?.blockedUntil).toBe(observedAt + hour);
    expect(getStoredRateLimitResetAt(lower, [profileId], model)).toBeUndefined();
    await report(floor, 2, true);
    const partial = reload(auth.agentDir);
    expect(isProfileInCooldown(partial, profileId, floor - 1, model)).toBe(true);
    expect(isProfileInCooldown(partial, profileId, floor, model)).toBe(false);
    expect(getStoredRateLimitResetAt(partial, [profileId], model)).toBeUndefined();

    await markFailure({
      ...auth,
      profileId,
      modelId: "sibling",
      reason: "rate_limit",
      retryAfterMs: 3 * hour,
      observedAt,
    });
    const combined = reload(auth.agentDir);
    const throttle = combined.usageStats?.[profileId]?.modelCooldowns?.sibling?.until;
    expect(throttle).toBeGreaterThan(floor);
    expect(isProfileInCooldown(combined, profileId, floor, "sibling")).toBe(true);
    expect(getStoredRateLimitResetAt(combined, [profileId], "sibling")).toBeUndefined();
    {
      using _ = vi.spyOn(Date, "now").mockReturnValue(floor);
      expect(getStoredRateLimitResetAt(combined, [profileId], "sibling")).toBe(throttle);
    }

    const exact = observedAt + 90 * 60_000;
    await report(exact, 3);
    const complete = reload(auth.agentDir);
    expect(getStoredRateLimitResetAt(complete, [profileId], model)).toBe(exact);
    expect(getStoredRateLimitResetAt(complete, [profileId], "sibling")).toBe(throttle);
  });

  it("retains an authoritative model quota alongside a later Retry-After", async () => {
    const auth = fixture();
    const observedAt = Date.now();
    const until = observedAt + hour;
    await blockUntil({
      ...auth,
      profileId,
      modelId: model,
      blockedUntil: until,
      source: "wham",
      observedAt,
    });
    for (const modelId of [model, "sibling"]) {
      await markFailure({
        ...auth,
        profileId,
        reason: "rate_limit",
        modelId,
        retryAfterMs: 2 * hour,
        observedAt,
      });
    }
    const store = reload(auth.agentDir);
    expect(store.usageStats?.[profileId]?.modelCooldowns?.[model]).toEqual({
      reason: "subscription_limit",
      source: "wham",
      until,
      observedAt,
      throttle: {
        reason: "rate_limit",
        until: observedAt + 2 * hour,
        observedAt,
        providerReported: true,
      },
    });
    expect(getStoredRateLimitResetAt(store, [profileId], model)).toBe(observedAt + 2 * hour);
    expect(isProfileInCooldown(store, profileId, until - 1, model)).toBe(true);
    expect(isProfileInCooldown(store, profileId, until, model)).toBe(true);
    expect(isProfileInCooldown(store, profileId, observedAt + 2 * hour, model)).toBe(false);
    expect(isProfileInCooldown(store, profileId, until, "sibling")).toBe(true);
  });
});
