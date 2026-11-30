import path from "node:path";
import { afterAll, assert, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createAgentHarnessHostCapabilitiesForTest } from "../plugin-sdk/plugin-test-runtime.js";
import { withPluginMetadataSnapshotScope } from "../plugins/current-plugin-metadata-snapshot.js";
import { loadPluginManifestRegistryCore } from "../plugins/manifest-registry.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../state/openclaw-agent-db.js";
import { markAuthProfileSuccess } from "./auth-profiles/profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./auth-profiles/runtime-snapshots.js";
import {
  readPersistedAuthProfileStateRaw,
  writePersistedAuthProfileStateRaw,
} from "./auth-profiles/sqlite.js";
import {
  ensureAuthProfileStore as loadStore,
  saveAuthProfileStore as saveStore,
} from "./auth-profiles/store-runtime.js";
import type { AuthProfileStore, ProfileUsageStats } from "./auth-profiles/types.js";
import {
  isProfileInCooldown,
  markAuthProfileFailure as markFailure,
  markAuthProfileBlockedUntil,
  settleObservedAuthProfileQuota as blockUntil,
  settleNativeAuthProfileBilling as settleBilling,
  markInlineProviderApiKeyFailure as markInlineFailure,
  resolveInlineProviderApiKeyUsageId as inlineUsageId,
} from "./auth-profiles/usage.js";
import { createRetryController } from "./embedded-agent-runner/run/failover-retry-controller.test-support.js";
import { recordNativeRateLimitFailure } from "./harness/errors.js";
import { resolveCodexAccountSettlement } from "./harness/host-private-capabilities.js";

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

it.each(["timed", "untimed", "native"])("does not retry %s quota", async (timing) => {
  const now = Date.now();
  // The provider's 10-second throttle must not expire while loading SQLite and plugin metadata.
  using _ = vi.spyOn(Date, "now").mockReturnValue(now);
  const auth = fixture();
  const modelId = "chat";
  const blockedUntil = timing === "timed" ? now + 120_000 : undefined;
  const message = "Rate limit on requests per minute. Please try again in 30 seconds.";
  const accountLimitError = new Error(message);
  const throttle = {
    ...auth,
    profileId,
    reason: "rate_limit" as const,
    modelId,
    observedAt: now,
  };
  recordNativeRateLimitFailure(accountLimitError, { kind: "account" });
  if (blockedUntil !== undefined) {
    await blockUntil({
      ...auth,
      profileId,
      blockedUntil,
      source: "codex_rate_limits",
      observedAt: now,
    });
  }
  const abort = new AbortController();
  const onRetry = vi.fn(() => abort.abort(new Error("settled account quota must not retry")));
  const controller = createRetryController({
    agentDir: auth.agentDir,
    runParams: { abortSignal: abort.signal },
    runtime: {
      profileFailureStore: auth.store,
      snapshot: () => ({
        lastProfileId: timing === "native" ? undefined : profileId,
        pluginHarnessOwnsTransport: true,
        agentHarness: { id: "native" },
      }),
    },
  });
  await expect(
    controller.maybeRetryTransient({
      reason: "rate_limit",
      promptError: accountLimitError,
      onRetry,
    }),
  ).resolves.toBe(false);
  expect(onRetry).not.toHaveBeenCalled();

  await markFailure({ ...throttle, retryAfterMs: 10_000, promptError: new Error(message) });
  await markFailure({ ...throttle, retryAfterMs: 30_000, promptError: accountLimitError });
  const routeLimitError = new Error(message);
  recordNativeRateLimitFailure(routeLimitError, { kind: "route", retryAt: now + 60_000 });
  await markFailure({
    ...throttle,
    modelId: "reserve",
    retryAfterMs: 60_000,
    promptError: routeLimitError,
  });

  clearRuntimeAuthProfileStoreSnapshots();
  const stats = loadStore(auth.agentDir).usageStats?.[profileId];
  expect(stats?.modelCooldowns?.reserve).toBeUndefined();
  expect(stats?.modelCooldowns?.[modelId]).toMatchObject({
    until: now + 10_000,
    reason: "rate_limit",
  });
  if (blockedUntil !== undefined) {
    expect(stats).toMatchObject({
      blockedUntil,
      blockedSource: "codex_rate_limits",
      blockedReason: "subscription_limit",
    });
  } else {
    expect(stats?.blockedUntil).toBeUndefined();
    expect(stats?.lastAccountQuotaAt).toBeUndefined();
  }
});

it("retains a provider throttle after an overlapping model quota expires", async () => {
  const now = Date.now();
  const auth = fixture();
  const modelId = "chat";
  const quota = { ...auth, profileId, modelId, source: "wham" as const };
  await markFailure({
    ...auth,
    profileId,
    modelId,
    reason: "rate_limit",
    observedAt: now,
    retryAfterMs: 90_000,
  });
  await blockUntil({ ...quota, observedAt: now + 1, blockedUntil: now + 40_000 });
  const reload = () => {
    clearRuntimeAuthProfileStoreSnapshots();
    return loadStore(auth.agentDir);
  };
  const combined = reload();
  expect(combined.usageStats?.[profileId]?.modelCooldowns?.[modelId]).toMatchObject({
    reason: "subscription_limit",
    until: now + 40_000,
  });
  expect(isProfileInCooldown(combined, profileId, now + 40_000, modelId)).toBe(true);
  expect(isProfileInCooldown(combined, profileId, now, "other-chat")).toBe(false);
  expect(isProfileInCooldown(combined, profileId, now + 89_999, modelId)).toBe(true);
  expect(isProfileInCooldown(combined, profileId, now + 90_000, modelId)).toBe(false);
});

it("only lets complete account evidence relax a hold that arrived after the caller read", async () => {
  const { store, agentDir } = fixture();
  const laterWriter = loadStore(agentDir);
  const now = Date.now();
  const heldUntil = now + 120_000;
  const record = (
    view: AuthProfileStore,
    blockedUntil: number | null,
    observedAt: number,
    partialAccountQuota = false,
  ) =>
    blockUntil({
      store: view,
      agentDir,
      profileId,
      blockedUntil,
      observedAt,
      partialAccountQuota,
      source: "codex_rate_limits",
    });
  await record(laterWriter, heldUntil, now - 1);
  expect(store.usageStats?.[profileId]?.blockedUntil).toBeUndefined();
  await record(store, now + 40_000, now, true);
  await record(store, null, now, true);
  const stored = () => loadStore(agentDir).usageStats?.[profileId];
  expect(stored()).toMatchObject({ blockedUntil: heldUntil, lastAccountQuotaAt: now });
  await record(store, heldUntil, now + 1, true);
  await record(laterWriter, null, now);
  expect(stored()).toMatchObject({ blockedUntil: heldUntil, lastAccountQuotaAt: now + 1 });
  await record(store, now + 180_000, now + 1, true);
  await record(laterWriter, null, now + 1);
  expect(stored()).toMatchObject({ blockedUntil: now + 180_000, lastAccountQuotaAt: now + 1 });
  await record(store, now + 30_000, now + 2);
  expect(stored()?.blockedUntil).toBe(now + 30_000);
  await record(store, null, now + 3);
  expect(stored()?.blockedUntil).toBeUndefined();
  expect(stored()?.lastAccountQuotaAt).toBe(now + 3);
});

it.each(["codex_rate_limits", "wham"] as const)(
  "keeps a delayed exact %s reset after a later lower bound settles first",
  async (source) => {
    const auth = fixture();
    const now = Date.now();
    const saved = () => {
      clearRuntimeAuthProfileStoreSnapshots();
      return loadStore(auth.agentDir);
    };
    const write = (blockedUntil: number | null, observedAt: number, partialAccountQuota = false) =>
      blockUntil({
        ...auth,
        store: saved(),
        profileId,
        source: partialAccountQuota ? "codex_rate_limits" : source,
        blockedUntil,
        observedAt,
        partialAccountQuota,
      });
    const lowerBound = now + 40_000;
    const exact = now + 6 * 60 * 60_000;
    await write(lowerBound, now - 100, true);
    expect(saved().usageStats?.[profileId]?.blockedUntil).toBe(lowerBound);
    await write(exact, now - 200);
    const held = saved();
    expect(held.usageStats?.[profileId]).toMatchObject({
      blockedUntil: exact,
      blockedSource: source,
    });
    expect(isProfileInCooldown(held, profileId, lowerBound, "sibling")).toBe(true);
    await write(null, now - 300);
    expect(saved().usageStats?.[profileId]?.blockedUntil).toBe(exact);
    await write(null, now - 50);
    await write(lowerBound, now - 25, true);
    await write(exact, now - 200);
    expect(saved().usageStats?.[profileId]?.blockedUntil).toBe(lowerBound);
    await write(null, now);
    const recovered = saved();
    expect(recovered.usageStats?.[profileId]?.blockedUntil).toBeUndefined();
    expect(isProfileInCooldown(recovered, profileId, lowerBound, "sibling")).toBe(false);
  },
);

it.each(["api_key", "token"] as const)(
  "settles native quota for a saved %s but not its replacement",
  async (type) => {
    const auth = fixture();
    const now = Date.now();
    const savedProfileId = "openai:saved";
    const credential = (value: string) =>
      type === "api_key" ? apiKey("openai", value) : { type, provider: "openai", token: value };
    const saveCredential = (value: string) =>
      saveStore(
        {
          ...auth.store,
          profiles: { [savedProfileId]: credential(value) },
        },
        auth.agentDir,
        saveOptions,
      );
    saveCredential("old-value");
    const store = loadStore(auth.agentDir);
    const settle = (blockedUntil: number | null, observedAt: number) =>
      blockUntil({
        ...auth,
        store,
        profileId: savedProfileId,
        source: "codex_rate_limits",
        observedAt,
        blockedUntil,
      });
    const deadline = now + 120_000;
    await settle(deadline, now);
    expect(loadStore(auth.agentDir).usageStats?.[savedProfileId]?.blockedUntil).toBe(deadline);
    await settle(null, now + 1);
    expect(loadStore(auth.agentDir).usageStats?.[savedProfileId]?.blockedUntil).toBeUndefined();

    saveCredential("new-value");
    await settle(deadline, now + 2);
    const persisted = loadStore(auth.agentDir);
    expect(persisted.profiles[savedProfileId]).toMatchObject(credential("new-value"));
    expect(persisted.usageStats?.[savedProfileId]?.blockedUntil).toBeUndefined();
  },
);

it("does not overwrite fresher credentials with a stale runtime snapshot", async () => {
  const auth = fixture();
  saveStore(
    { ...auth.store, profiles: { [profileId]: apiKey("anthropic", "sk-fresh") } },
    auth.agentDir,
    saveOptions,
  );
  expect(auth.store.profiles[profileId]).toMatchObject({ key: "sk-default" });
  await markFailure({ ...auth, profileId, reason: "rate_limit", retryAfterMs: 60_000 });
  clearRuntimeAuthProfileStoreSnapshots();
  const reloaded = loadStore(auth.agentDir);
  expect(reloaded.profiles[profileId]).toMatchObject({ type: "api_key", key: "sk-fresh" });
  expect(reloaded.usageStats?.[profileId]?.cooldownUntil).toEqual(expect.any(Number));
});

it("records inline-key billing backoff without creating an auth profile", async () => {
  const auth = fixture();
  const startedAt = Date.now();
  await markInlineFailure({ ...auth, provider: "anthropic", reason: "billing" });
  const usageId = inlineUsageId("anthropic");
  const stats = auth.store.usageStats?.[usageId];
  expect(auth.store.profiles[usageId]).toBeUndefined();
  expect(stats?.disabledReason).toBe("billing");
  expect(loadStore(auth.agentDir).usageStats?.[usageId]?.disabledReason).toBe("billing");
  assert(stats?.lastFailureAt !== undefined);
  expect(stats.lastFailureAt).toBeGreaterThanOrEqual(startedAt);
  expect(stats.lastFailureAt).toBeLessThanOrEqual(Date.now());
  expect(stats.disabledUntil).toBe(stats.lastFailureAt + 10 * 60_000);
});

it("resets stale billing backoff and preserves its deadline on retry", async () => {
  const now = Date.now();
  const auth = fixture({
    [profileId]: {
      errorCount: 9,
      failureCounts: { billing: 3 },
      lastFailureAt: now - 48 * 60 * 60_000,
    },
  });
  const fail = () => markFailure({ ...auth, profileId, reason: "billing" });
  await fail();
  const first = auth.store.usageStats?.[profileId];
  expect(first).toMatchObject({ errorCount: 1, failureCounts: { billing: 1 } });
  assert(first?.lastFailureAt !== undefined);
  expect(first.lastFailureAt).toBeGreaterThanOrEqual(now);
  expect(first.lastFailureAt).toBeLessThanOrEqual(Date.now());
  const deadline = first.disabledUntil;
  expect(deadline).toBe(first.lastFailureAt + 600_000);
  await fail();
  expect(auth.store.usageStats?.[profileId]?.disabledUntil).toBe(deadline);
  expect(loadStore(auth.agentDir).usageStats?.[profileId]?.disabledUntil).toBe(deadline);
});

it("orders native billing independently of meter commits and successful turns", async () => {
  const observedAt = Date.now();
  using _ = vi.spyOn(Date, "now").mockReturnValue(observedAt);
  const auth = fixture();
  const profile = { ...auth, profileId, source: "codex_rate_limits" as const };
  const meterDeadline = observedAt + 120_000;
  await blockUntil({
    ...profile,
    store: loadStore(auth.agentDir),
    blockedUntil: meterDeadline,
    observedAt: observedAt + 2,
  });
  const promptError = new Error("Native account quota refusal");
  const host = await createAgentHarnessHostCapabilitiesForTest({
    attempt: {
      runId: "fixture-native-billing",
      agentDir: auth.agentDir,
      authProfileId: profileId,
      authProfileStore: auth.store,
    },
    pluginId: "codex",
    codexAccountSettlement: true,
  });
  try {
    const settle = resolveCodexAccountSettlement(host.capabilities, profileId);
    assert(settle);
    await settle({
      promptError,
      billing: { state: "depleted", observedAt, order: { epoch: observedAt - 100, sequence: 1 } },
    });
  } finally {
    host.close();
  }
  await markFailure({ ...profile, reason: "billing", promptError });
  clearRuntimeAuthProfileStoreSnapshots();
  const store = loadStore(auth.agentDir);
  const failure = store.usageStats?.[profileId];
  const billingDeadline = observedAt + 10 * 60_000;
  expect(failure).toMatchObject({
    accountBillingUntil: billingDeadline,
    blockedUntil: meterDeadline,
  });
  expect(failure?.disabledUntil).toBeUndefined();
  expect(failure?.failureCounts).toBeUndefined();

  await markAuthProfileSuccess({ ...profile, store, provider: "anthropic", modelId: "chat" });
  clearRuntimeAuthProfileStoreSnapshots();
  const settled = loadStore(auth.agentDir);
  expect(settled.usageStats?.[profileId]).toMatchObject({
    accountBillingUntil: billingDeadline,
    blockedUntil: meterDeadline,
    lastSuccessAt: expect.any(Number),
  });
  expect(isProfileInCooldown(settled, profileId, billingDeadline - 1, "sibling")).toBe(true);
  expect(isProfileInCooldown(settled, profileId, billingDeadline, "sibling")).toBe(false);
  await settleBilling({ ...profile, state: "allowed", observedAt: observedAt - 1 });
  expect(loadStore(auth.agentDir).usageStats?.[profileId]?.accountBillingUntil).toBe(
    billingDeadline,
  );
  await settleBilling({ ...profile, state: "allowed", observedAt });
  expect(loadStore(auth.agentDir).usageStats?.[profileId]?.accountBillingUntil).toBe(
    billingDeadline,
  );
  await settleBilling({
    ...profile,
    state: "allowed",
    observedAt,
    order: { epoch: observedAt - 100, sequence: 2 },
  });
  await settleBilling({ ...profile, state: "depleted", observedAt: observedAt - 1 });
  const recovered = loadStore(auth.agentDir);
  expect(recovered.usageStats?.[profileId]?.accountBillingUntil).toBeUndefined();
  expect(recovered.usageStats?.[profileId]?.blockedUntil).toBe(meterDeadline);
  expect(isProfileInCooldown(recovered, profileId, meterDeadline, "sibling")).toBe(false);
});

it("does not relabel an active permanent-auth disable as ordinary billing", async () => {
  const now = Date.now();
  const disabled = { disabledReason: "auth_permanent", disabledUntil: now + 120_000 } as const;
  const auth = fixture({ [profileId]: disabled });
  await settleBilling({
    ...auth,
    profileId,
    state: "depleted",
    observedAt: now,
  });
  clearRuntimeAuthProfileStoreSnapshots();
  expect(loadStore(auth.agentDir).usageStats?.[profileId]).toMatchObject(disabled);
  await settleBilling({
    ...auth,
    profileId,
    state: "allowed",
    observedAt: now + 1,
  });
  expect(loadStore(auth.agentDir).usageStats?.[profileId]).toMatchObject(disabled);
  expect(loadStore(auth.agentDir).usageStats?.[profileId]?.accountBillingUntil).toBeUndefined();
});

it("clears only explicitly recovered native billing conditions across fresh owners", async () => {
  const now = Date.now();
  using _ = vi.spyOn(Date, "now").mockReturnValue(now);
  const auth = fixture();
  const settle = async (
    sequence: number,
    state: "depleted" | "allowed",
    depletedScopes: string[],
    clearedScopes: string[],
  ) => {
    clearRuntimeAuthProfileStoreSnapshots();
    await settleBilling({
      ...auth,
      store: loadStore(auth.agentDir),
      profileId,
      state,
      observedAt: now,
      order: { epoch: now, sequence },
      depletedScopes,
      clearedScopes,
    });
    clearRuntimeAuthProfileStoreSnapshots();
    return loadStore(auth.agentDir);
  };
  const deadline = now + 600_000;
  const depleted = await settle(1, "depleted", ["premium", "codex"], []);
  expect(depleted.usageStats?.[profileId]?.accountBillingUntil).toBe(deadline);
  const ordinary = await settle(2, "allowed", [], ["codex"]);
  expect(ordinary.usageStats?.[profileId]?.accountBillingUntil).toBe(deadline);
  const unrelated = await settle(3, "allowed", [], ["extra"]);
  expect(isProfileInCooldown(unrelated, profileId, deadline - 1, "sibling")).toBe(true);
  await settle(5, "allowed", [], ["codex"]);
  const recovered = await settle(4, "allowed", [], ["premium"]);
  expect(recovered.usageStats?.[profileId]?.accountBillingUntil).toBeUndefined();
  expect(isProfileInCooldown(recovered, profileId, deadline - 1, "sibling")).toBe(false);

  await settle(6, "depleted", ["premium"], []);
  _.mockReturnValue(deadline - 1);
  const replacement = await settle(7, "depleted", ["extra"], ["premium"]);
  expect(replacement.usageStats?.[profileId]?.accountBillingUntil).toBe(deadline - 1 + 600_000);
  const stale = await settle(6, "depleted", ["premium"], []);
  expect(stale.usageStats?.[profileId]?.accountBillingUntil).toBe(deadline - 1 + 600_000);
  const clearExtra = await settle(8, "allowed", [], ["extra"]);
  expect(isProfileInCooldown(clearExtra, profileId, deadline, "sibling")).toBe(false);
});

it.each([
  { covered: undefined, fallback: true },
  { covered: "extra", fallback: true },
  { covered: "premium", fallback: false },
])(
  "uses the fallback writer only when the refusal was not covered: $covered",
  async ({ covered, fallback }) => {
    const auth = fixture();
    const profile = { ...auth, profileId };
    const promptError = new Error("Workspace credits are depleted");
    const host = await createAgentHarnessHostCapabilitiesForTest({
      attempt: {
        runId: "fixture-named-billing",
        agentDir: auth.agentDir,
        authProfileId: profileId,
        authProfileStore: auth.store,
      },
      pluginId: "codex",
      codexAccountSettlement: true,
    });
    try {
      const settle = resolveCodexAccountSettlement(host.capabilities, profileId);
      assert(settle);
      await settle({
        promptError,
        billingRefusalScope: "premium",
        ...(covered
          ? { supersededBillingScopes: [covered] }
          : { billing: { state: "allowed", clearedScopes: ["codex"], observedAt: Date.now() } }),
      });
    } finally {
      host.close();
    }
    await markFailure({ ...profile, reason: "billing", promptError });
    const persisted = loadStore(auth.agentDir).usageStats?.[profileId];
    expect(persisted?.disabledReason).toBe(fallback ? "billing" : undefined);
    if (fallback) {
      expect(persisted?.disabledUntil).toBeGreaterThan(Date.now());
    } else {
      expect(persisted?.disabledUntil).toBeUndefined();
      expect(persisted?.failureCounts?.billing).toBeUndefined();
    }
    expect(persisted?.accountBillingUntil).toBeUndefined();
  },
);

it.each([
  { scope: "premium", sequence: 3, held: false },
  { scope: "extra", sequence: 3, held: true },
  { scope: "premium", sequence: 1, held: true },
])(
  "settles the named refusal unless newer same-bucket evidence already settled it: $scope/$sequence",
  async ({ scope, sequence, held }) => {
    const auth = fixture();
    const profile = { ...auth, profileId };
    const now = Date.now();
    const host = await createAgentHarnessHostCapabilitiesForTest({
      attempt: {
        runId: "fixture-stale-named-billing",
        agentDir: auth.agentDir,
        authProfileId: profileId,
        authProfileStore: auth.store,
      },
      pluginId: "codex",
      codexAccountSettlement: true,
    });
    const promptError = new Error("Workspace credits are depleted");
    const beforeWrite = Date.now();
    try {
      const settle = resolveCodexAccountSettlement(host.capabilities, profileId);
      assert(settle);
      await settleBilling({
        ...profile,
        state: "allowed",
        observedAt: now,
        order: { epoch: now, sequence },
        clearedScopes: [scope],
      });
      await settle({
        promptError,
        billingRefusalScope: "premium",
        billingRefusalObservation: { observedAt: now, order: { epoch: now, sequence: 2 } },
        billing: {
          state: "allowed",
          observedAt: now,
          order: { epoch: now, sequence: 2 },
          clearedScopes: ["codex"],
        },
      });
    } finally {
      host.close();
    }
    const afterWrite = Date.now();
    clearRuntimeAuthProfileStoreSnapshots();
    const persisted = loadStore(auth.agentDir).usageStats?.[profileId];
    await markFailure({ ...profile, reason: "billing", promptError });
    clearRuntimeAuthProfileStoreSnapshots();
    expect(loadStore(auth.agentDir).usageStats?.[profileId]).toEqual(persisted);
    const premium = persisted?.accountBillingConditions?.premium;
    expect(persisted?.disabledUntil).toBeUndefined();
    expect(persisted?.failureCounts?.billing).toBeUndefined();
    expect(persisted?.accountBillingUntil).toBe(premium?.until);
    if (held) {
      expect(premium).toMatchObject({ observedAt: now, order: { epoch: now, sequence: 2 } });
      assert(premium?.until !== undefined);
      // The SQLite worker owns the clock used to start the billing backoff.
      expect(premium.until).toBeGreaterThanOrEqual(beforeWrite + 600_000);
      expect(premium.until).toBeLessThanOrEqual(afterWrite + 600_000);
      await settleBilling({
        ...profile,
        store: loadStore(auth.agentDir),
        state: "allowed",
        observedAt: now,
        order: { epoch: now, sequence: 4 },
        clearedScopes: ["premium"],
      });
      const recovered = loadStore(auth.agentDir);
      expect(
        recovered.usageStats?.[profileId]?.accountBillingConditions?.premium?.until,
      ).toBeUndefined();
      expect(isProfileInCooldown(recovered, profileId, now + 1, "sibling")).toBe(false);
    } else {
      expect(premium?.until).toBeUndefined();
    }
  },
);

it.each(["allowed", "depleted"] as const)(
  "keeps later same-tick billing evidence (%s) when it commits first",
  async (state) => {
    const observedAt = Date.now();
    using _ = vi.spyOn(Date, "now").mockReturnValue(observedAt);
    const epoch = observedAt - 100;
    const auth = fixture();
    const profile = { ...auth, profileId };
    await settleBilling({ ...profile, state, observedAt, order: { epoch, sequence: 2 } });
    clearRuntimeAuthProfileStoreSnapshots();
    await settleBilling({
      ...profile,
      store: loadStore(auth.agentDir),
      state: state === "allowed" ? "depleted" : "allowed",
      observedAt,
      order: { epoch, sequence: 1 },
    });
    clearRuntimeAuthProfileStoreSnapshots();
    const recovered = loadStore(auth.agentDir);
    expect(recovered.usageStats?.[profileId]?.accountBillingUntil).toBe(
      state === "allowed" ? undefined : observedAt + 600_000,
    );
    expect(isProfileInCooldown(recovered, profileId, observedAt + 1, "sibling")).toBe(
      state === "depleted",
    );
  },
);

it.each(["legacy", "generic", "generic after native"])(
  "does not clear an independent %s billing disable on native allowance",
  async (origin) => {
    const now = Date.now();
    using _ = vi.spyOn(Date, "now").mockReturnValue(now);
    const auth = fixture(
      origin === "legacy"
        ? {
            [profileId]: {
              disabledReason: "billing",
              disabledUntil: now + 120_000,
              lastFailureAt: now - 1,
              errorCount: 2,
              failureCounts: { billing: 2 },
            },
          }
        : undefined,
    );
    const settle = (state: "depleted" | "allowed", observedAt: number) =>
      settleBilling({
        ...auth,
        store: loadStore(auth.agentDir),
        profileId,
        state,
        observedAt,
      });
    if (origin === "generic after native") {
      await settle("depleted", now - 1);
    }
    if (origin !== "legacy") {
      await markFailure({ ...auth, profileId, reason: "billing" });
    }
    const before = loadStore(auth.agentDir).usageStats?.[profileId];
    assert(before?.disabledUntil !== undefined);
    expect(before.disabledReason).toBe("billing");
    const { disabledUntil, disabledReason, errorCount, failureCounts } = before;
    await settle("depleted", now);
    const overlap = loadStore(auth.agentDir);
    if (origin === "legacy") {
      // The independent legacy deadline is shorter than a native billing hold.
      expect(isProfileInCooldown(overlap, profileId, disabledUntil, "sibling")).toBe(true);
    }
    await markAuthProfileSuccess({
      ...auth,
      store: overlap,
      profileId,
      provider: "anthropic",
      modelId: "chat",
      preserveOrdinaryAccountHolds: true,
    });
    await settle("allowed", now + 1);
    clearRuntimeAuthProfileStoreSnapshots();
    const reloaded = loadStore(auth.agentDir);
    expect(reloaded.usageStats?.[profileId]).toMatchObject({
      disabledUntil,
      disabledReason,
      errorCount,
      failureCounts,
    });
    expect(isProfileInCooldown(reloaded, profileId, disabledUntil - 1, "sibling")).toBe(true);
    expect(isProfileInCooldown(reloaded, profileId, disabledUntil, "sibling")).toBe(false);
  },
);

describe("provider-driven rate-limit cooldowns", () => {
  const model = "claude-test";
  const hour = 60 * 60_000;
  const reload = (agentDir: string) => {
    clearRuntimeAuthProfileStoreSnapshots();
    return loadStore(agentDir);
  };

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
    const fail = (retryAfterMs: number) =>
      markFailure({ ...auth, profileId, reason: "rate_limit", modelId: model, retryAfterMs });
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
    writePersistedAuthProfileStateRaw(
      { version: 1, usageStats: { [profileId]: legacy, "local:default": legacy } },
      auth.agentDir,
    );
    const upgraded = reload(auth.agentDir);
    expect(isProfileInCooldown(upgraded, profileId, now, model)).toBe(false);
    expect(upgraded.usageStats?.[profileId]).toEqual({
      lastFailureAt: now - 60_000,
      lastRateLimitAt: now - 60_000,
    });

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
    expect(isProfileInCooldown(persisted, "local:default", now, model)).toBe(false);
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
      throttle: { reason: "rate_limit", until: observedAt + 2 * hour, observedAt },
    });
    expect(isProfileInCooldown(store, profileId, until - 1, model)).toBe(true);
    expect(isProfileInCooldown(store, profileId, until, model)).toBe(true);
    expect(isProfileInCooldown(store, profileId, observedAt + 2 * hour, model)).toBe(false);
    expect(isProfileInCooldown(store, profileId, until, "sibling")).toBe(true);
  });
});

const managedSnapshot = createPluginMetadataSnapshotFixture({
  plugins: [{ id: "local-gateway", providers: ["local"], managesOwnAvailability: true }],
});
const withManagedProvider = (run: () => Promise<void>) =>
  withPluginMetadataSnapshotScope(managedSnapshot, run, { trustConfigIdentity: true });

it.each(["timeout", "model_not_found", "overloaded"] as const)(
  "does not persist a usage row for %s without provider timing",
  async (reason) => {
    const auth = fixture();
    await markFailure({ ...auth, profileId, reason, modelId: "failed" });
    expect(readPersistedAuthProfileStateRaw(auth.agentDir)).toBeNull();
    const store = loadStore(auth.agentDir);
    const now = Date.now();
    expect(isProfileInCooldown(store, profileId, now, "failed")).toBe(false);
    expect(isProfileInCooldown(store, profileId, now, "healthy")).toBe(false);
  },
);

it("keeps subscription blocks and inline-key billing on self-managed providers", async () => {
  const auth = fixture();
  const until = Date.now() + 60_000;
  await withManagedProvider(async () => {
    await markAuthProfileBlockedUntil({
      ...auth,
      profileId: "local:default",
      blockedUntil: until,
      source: "wham",
    });
    await markInlineFailure({ ...auth, provider: "local", reason: "billing" });
  });
  const persisted = loadStore(auth.agentDir);
  expect(persisted.usageStats?.["local:default"]).toMatchObject({
    blockedUntil: until,
    blockedReason: "subscription_limit",
  });
  expect(persisted.usageStats?.[inlineUsageId("local")]?.disabledReason).toBe("billing");
});

describe("ClawRouter capacity ownership", () => {
  const clawRouterProfile = "clawrouter:default";
  const models = [
    "anthropic/claude-opus-5-5",
    "anthropic/claude-fable-5-1",
    "openai/gpt-6.2-sol",
    "openai/gpt-6-astra",
  ];
  // The policy comes from the bundled manifest, not a fixture declaration.
  const withBundledClawRouter = (run: () => Promise<void>) =>
    withPluginMetadataSnapshotScope(
      createPluginMetadataSnapshotFixture(
        loadPluginManifestRegistryCore({
          installRecords: {},
          candidates: [
            {
              idHint: "clawrouter",
              rootDir: path.resolve("extensions", "clawrouter"),
              source: path.resolve("extensions", "clawrouter", "index.ts"),
              origin: "bundled" as const,
            },
          ],
        }),
      ),
      run,
      { trustConfigIdentity: true },
    );
  const clawRouterFixture = () => {
    const agentDir = tempDirs.make("openclaw-clawrouter-auth-");
    saveStore(
      { version: 1, profiles: { [clawRouterProfile]: apiKey("clawrouter", "synthetic-key") } },
      agentDir,
      saveOptions,
    );
    return agentDir;
  };
  const blockedModels = (store: AuthProfileStore) =>
    models.filter((model) => isProfileInCooldown(store, clawRouterProfile, Date.now(), model));

  it("keeps OpenAI models admitted after Opus and Fable hit ClawRouter's day-long retry floor", async () => {
    const agentDir = clawRouterFixture();
    await withBundledClawRouter(async () => {
      const store = loadStore(agentDir);
      // A second model's 429 inside the first window would widen a local
      // cooldown to the shared profile and refuse every OpenAI model.
      for (const modelId of models.slice(0, 2)) {
        await markFailure({
          store,
          agentDir,
          profileId: clawRouterProfile,
          reason: "rate_limit",
          modelId,
          retryAfterMs: 98_971_000,
        });
      }
      clearRuntimeAuthProfileStoreSnapshots();
      expect(blockedModels(loadStore(agentDir))).toEqual([]);
    });
    expect(readPersistedAuthProfileStateRaw(agentDir)).toBeNull();
  });

  // Raw rows bypass the current writer, exactly as an earlier release left them.
  const storedClawRouterFixture = (
    stats: Omit<ProfileUsageStats, "failureCounts"> & { failureCounts?: Record<string, number> },
  ) => {
    const agentDir = clawRouterFixture();
    writePersistedAuthProfileStateRaw(
      { version: 1, usageStats: { [clawRouterProfile]: stats } },
      agentDir,
    );
    clearRuntimeAuthProfileStoreSnapshots();
    return agentDir;
  };
  const failRouterKey = async (agentDir: string) => {
    const failedAt = Date.now();
    await markFailure({
      store: loadStore(agentDir),
      agentDir,
      profileId: clawRouterProfile,
      reason: "auth",
    });
    clearRuntimeAuthProfileStoreSnapshots();
    return { failedAt, stats: loadStore(agentDir).usageStats?.[clawRouterProfile] };
  };

  it("releases a profile-wide ClawRouter rate-limit window stored before the upgrade", async () => {
    const agentDir = storedClawRouterFixture({
      cooldownUntil: Date.now() + 98_971_000,
      cooldownReason: "rate_limit",
      lastRateLimitAt: Date.now(),
    });
    await withBundledClawRouter(async () => {
      expect(blockedModels(loadStore(agentDir))).toEqual([]);
    });
  });

  // Earlier versions left shared counters behind when capacity took over a window.
  it.each([
    {
      stored: "active rate-limit",
      reason: "rate_limit",
      untilOffsetMs: 98_971_000,
      modelId: undefined,
    },
    {
      stored: "migrated model rate-limit",
      reason: "rate_limit",
      untilOffsetMs: 98_971_000,
      modelId: models[0],
    },
    {
      stored: "active overload",
      reason: "overloaded",
      untilOffsetMs: 5 * 60_000,
      modelId: undefined,
    },
    {
      stored: "expired rate-limit",
      reason: "rate_limit",
      untilOffsetMs: -1_000,
      modelId: undefined,
    },
  ] as const)(
    "gives a router-key failure its own first window after a stored $stored window",
    async ({ reason, untilOffsetMs, modelId }) => {
      const now = Date.now();
      const agentDir = storedClawRouterFixture({
        cooldownUntil: now + untilOffsetMs,
        cooldownReason: reason,
        cooldownModel: modelId,
        errorCount: 2,
        failureCounts: reason === "rate_limit" ? { server_error: 2 } : { timeout: 2 },
        lastFailureAt: now - 60_000,
      });
      await withBundledClawRouter(async () => {
        const { failedAt, stats } = await failRouterKey(agentDir);
        // Neither the stored deadline nor the stale count carries into the auth window.
        expect(stats).toMatchObject({
          cooldownReason: "auth",
          errorCount: 1,
          failureCounts: { auth: 1 },
        });
        expect(stats?.modelCooldowns).toBeUndefined();
        expect(stats?.cooldownUntil).toBeLessThanOrEqual(Date.now() + 30_000);
        expect(stats?.cooldownUntil).toBeGreaterThanOrEqual(failedAt + 30_000);
      });
    },
  );
});
