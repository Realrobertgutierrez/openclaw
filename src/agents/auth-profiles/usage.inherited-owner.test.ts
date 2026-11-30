import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resetFileLockStateForTest } from "../../plugin-sdk/file-lock.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import {
  connectUserModelAccount,
  readUserModelAuthProfile,
} from "../../state/user-model-accounts.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { captureEnv, setTestEnvValue } from "../../test-utils/env.js";
import { createOAuthRefreshCredential } from "./credential-fixtures.test-support.js";
import { resolveAuthProfileOrder } from "./order.js";
import { loadPersistedAuthProfileStore } from "./persisted.js";
import { markAuthProfileSuccess, removeAuthProfilesAcrossOwnerStores } from "./profiles.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
  setRuntimeAuthProfileStoreSnapshot,
} from "./runtime-snapshots.js";
import { writePersistedAuthProfileStateRaw, writePersistedAuthProfileStoreRaw } from "./sqlite.js";
import { ensureAuthProfileStore, saveAuthProfileStore } from "./store-runtime.js";
import {
  findPersistedAuthProfileCredential,
  withAuthProfileStoreAgentDir,
  withEnvOnlyAuthProfileStore,
} from "./store.js";
import type { AuthProfileStore } from "./types.js";
import { isProfileInCooldown } from "./usage-state.js";
import {
  markAuthProfileBlockedUntil,
  settleObservedAuthProfileQuota,
  markAuthProfileFailure,
  maybeReprobeWhamBlockedProfiles,
} from "./usage.js";

const PRIMARY_ID = "openai:primary";
const BACKUP_ID = "openai:backup";
const LOCAL_ID = "openai:local";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const saveOptions = { filterExternalAuthProfiles: false, syncExternalCli: false };

function createMainStore(): AuthProfileStore {
  const expires = Date.now() + 30 * 60 * 1000;
  return {
    version: 1,
    profiles: Object.fromEntries(
      ["primary", "backup"].map((name) => [
        `openai:${name}`,
        createOAuthRefreshCredential({
          access: `${name}-access`,
          refresh: `${name}-refresh`,
          expires,
        }),
      ]),
    ),
    order: { openai: [PRIMARY_ID, BACKUP_ID] },
  };
}

describe("inherited auth-profile usage persistence", () => {
  const env = captureEnv(["OPENCLAW_STATE_DIR", "OPENCLAW_AGENT_DIR"]);
  let rootDir: string;
  let mainAgentDir: string;
  let childAgentDir: string;

  beforeEach(() => {
    resetFileLockStateForTest();
    rootDir = tempDirs.make("inherited-auth-owner-");
    mainAgentDir = path.join(rootDir, "agents", "main", "agent");
    childAgentDir = path.join(rootDir, "agents", "child", "agent");
    fs.mkdirSync(mainAgentDir, { recursive: true });
    fs.mkdirSync(childAgentDir, { recursive: true });
    setTestEnvValue("OPENCLAW_STATE_DIR", rootDir);
    setTestEnvValue("OPENCLAW_AGENT_DIR", mainAgentDir);
    clearRuntimeAuthProfileStoreSnapshots();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearRuntimeAuthProfileStoreSnapshots();
    closeOpenClawAgentDatabasesForTest();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    resetFileLockStateForTest();
    env.restore();
  });

  function writeMainStore(store = createMainStore()): void {
    saveAuthProfileStore(store, mainAgentDir, saveOptions);
  }

  function createChildStore(cooldownUntil: number) {
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { [LOCAL_ID]: { type: "api_key", provider: "openai", key: "local-key" } },
        usageStats: { [LOCAL_ID]: { cooldownUntil } },
      },
      childAgentDir,
      saveOptions,
    );
    return ensureAuthProfileStore(childAgentDir);
  }

  function connectPersonalAccount(ownerProfileId: string): string {
    return connectUserModelAccount({
      ownerProfileId,
      credential: { type: "token", provider: "anthropic", token: "synthetic-personal-token" },
      assertCurrent() {},
    }).authProfileId;
  }

  const fail = (
    store: AuthProfileStore,
    profileId: string,
    reason: "rate_limit" | "auth",
    agentDir = childAgentDir,
  ) => markAuthProfileFailure({ store, profileId, reason, agentDir });
  const succeed = (
    store: AuthProfileStore,
    profileId: string,
    provider = "openai",
    agentDir = childAgentDir,
  ) => markAuthProfileSuccess({ store, profileId, provider, agentDir });

  it.each(["shared", "inherited", "personal"] as const)(
    "keeps a newer %s success over an older exhausted WHAM reply",
    async (owner) => {
      writeMainStore();
      const credential = createMainStore().profiles[PRIMARY_ID]!;
      const profileId =
        owner === "personal"
          ? connectUserModelAccount({
              ownerProfileId: ensureProfileForEmail("quota@example.test").id,
              credential,
              assertCurrent() {},
            }).authProfileId
          : PRIMARY_ID;
      const agentDir = owner === "shared" ? mainAgentDir : childAgentDir;
      const store = ensureAuthProfileStore(agentDir, { profileId });
      const readStats = () =>
        owner === "personal"
          ? readUserModelAuthProfile(profileId)?.usageStats
          : loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[profileId];
      const exhausted = () =>
        Response.json({
          rate_limit: {
            limit_reached: true,
            primary_window: { used_percent: 100, reset_after_seconds: 3600 },
          },
        });
      const arrived = createDeferredCore();
      const reply = createDeferredCore<Response>();
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
        arrived.resolve();
        return reply.promise;
      });
      const observedAt = Date.now() - 60_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(observedAt);
      const olderFailure = fail(store, profileId, "rate_limit", agentDir);
      void olderFailure.catch(() => {});
      try {
        await awaitGateBeforeSettlement(arrived.promise, olderFailure, "WHAM probe did not start");
        clock.mockRestore();
        await succeed(store, profileId, "openai", agentDir);
        const success = readStats();
        expect(success?.lastSuccessAt).toBeGreaterThan(observedAt);
        expect(success?.lastProbeAt).toBeUndefined();
        reply.resolve(exhausted());
        await olderFailure;
        expect(readStats()).toEqual(success);
        expect(store.usageStats?.[profileId]).toEqual(success);

        fetch.mockResolvedValueOnce(exhausted());
        await fail(store, profileId, "rate_limit", agentDir);
        expect(readStats()).toMatchObject({
          blockedReason: "subscription_limit",
          blockedSource: "wham",
        });
      } finally {
        clock.mockRestore();
        reply.resolve(exhausted());
        await olderFailure;
      }
    },
  );

  it.each([
    ["the same model", ["gpt-5.5"], true, "gpt-5.5"],
    ["a sibling model", ["gpt-5.5-mini"], false, "gpt-5.5"],
    ["the same model then a sibling", ["gpt-5.5", "gpt-5.5-mini"], true, "gpt-5.5"],
    [
      "a model with an inherited property name",
      ["gpt-5.5-mini", "constructor"],
      true,
      "constructor",
    ],
  ] as const)(
    "settles a live Retry-After after %s succeeds during the probe",
    async (_scenario, recoveredModels, recovered, failedModel) => {
      writeMainStore();
      const store = ensureAuthProfileStore(mainAgentDir, { profileId: PRIMARY_ID });
      const arrived = createDeferredCore();
      const reply = createDeferredCore<Response>();
      vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
        arrived.resolve();
        return reply.promise;
      });
      const observedAt = Date.now() - 60_000;
      const retryAfterMs = 120_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(observedAt);
      const failure = markAuthProfileFailure({
        store,
        profileId: PRIMARY_ID,
        agentDir: mainAgentDir,
        reason: "rate_limit",
        modelId: failedModel,
        retryAfterMs,
      });
      void failure.catch(() => {});
      try {
        await awaitGateBeforeSettlement(arrived.promise, failure, "WHAM probe did not start");
        clock.mockRestore();
        for (const modelId of recoveredModels) {
          await markAuthProfileSuccess({
            store,
            profileId: PRIMARY_ID,
            agentDir: mainAgentDir,
            provider: "openai",
            modelId,
          });
        }
        reply.resolve(Response.json({ rate_limit: { limit_reached: false } }));
        await failure;
        const stats = loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[PRIMARY_ID];
        expect(stats?.blockedUntil).toBeUndefined();
        expect(stats?.lastProbeAt).toBeUndefined();
        expect(stats?.lastSuccessAt).toBeGreaterThan(observedAt);
        expect(stats?.modelCooldowns).toEqual(
          recovered
            ? undefined
            : {
                [failedModel]: {
                  until: observedAt + retryAfterMs,
                  reason: "rate_limit",
                  observedAt,
                },
              },
        );
      } finally {
        clock.mockRestore();
        reply.resolve(new Response(null, { status: 503 }));
        await failure;
      }
    },
  );

  it("uses the provider reset, not a new local empty-response cooldown", async () => {
    writeMainStore();
    const store = ensureAuthProfileStore(mainAgentDir);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const fetchQuota = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({
        rate_limit: {
          limit_reached: true,
          primary_window: { used_percent: 100, reset_after_seconds: 5 },
        },
      }),
    );
    try {
      await markAuthProfileFailure({
        store,
        profileId: PRIMARY_ID,
        agentDir: mainAgentDir,
        modelId: "gpt-5.5",
        reason: "empty_response",
      });
      expect(fetchQuota).toHaveBeenCalledOnce();
      const persisted = loadPersistedAuthProfileStore(mainAgentDir)!;
      const stats = persisted.usageStats?.[PRIMARY_ID];
      expect(stats).toMatchObject({ blockedUntil: now + 5_000, blockedSource: "wham" });
      expect(isProfileInCooldown(persisted, PRIMARY_ID, now + 4_999, "gpt-5.5-mini")).toBe(true);
      expect(isProfileInCooldown(persisted, PRIMARY_ID, now + 5_000, "gpt-5.5-mini")).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps an in-flight model Retry-After past an independently recorded account hold", async () => {
    writeMainStore();
    const store = ensureAuthProfileStore(mainAgentDir);
    const now = Date.now();
    const modelId = "gpt-5.5";
    await settleObservedAuthProfileQuota({
      store,
      profileId: PRIMARY_ID,
      agentDir: mainAgentDir,
      source: "codex_rate_limits",
      observedAt: now,
      blockedUntil: now + 30_000,
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 503 }));
    await markAuthProfileFailure({
      store,
      profileId: PRIMARY_ID,
      agentDir: mainAgentDir,
      modelId,
      reason: "rate_limit",
      observedAt: now + 1,
      retryAfterMs: 90_000,
    });
    const reloaded = loadPersistedAuthProfileStore(mainAgentDir);
    expect(reloaded?.usageStats?.[PRIMARY_ID]?.blockedUntil).toBe(now + 30_000);
    expect(reloaded?.usageStats?.[PRIMARY_ID]?.modelCooldowns?.[modelId]?.until).toBe(now + 90_001);
    expect(isProfileInCooldown(reloaded!, PRIMARY_ID, now + 30_000, modelId)).toBe(true);
    expect(isProfileInCooldown(reloaded!, PRIMARY_ID, now + 30_000, "gpt-5.5-mini")).toBe(false);
  });

  it("does not shorten an active account hold on a later untimestamped SDK write", async () => {
    writeMainStore();
    const store = ensureAuthProfileStore(mainAgentDir);
    const now = Date.now();
    using clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const mark = (blockedUntil: number) =>
      markAuthProfileBlockedUntil({
        store,
        profileId: PRIMARY_ID,
        agentDir: mainAgentDir,
        source: "codex_rate_limits",
        blockedUntil,
      });
    const deadline = now + 90 * 60_000;
    await mark(deadline);
    clock.mockReturnValue(now + 1_000);
    await mark(now + 61_000);
    const persisted = loadPersistedAuthProfileStore(mainAgentDir)!;
    expect(persisted.usageStats?.[PRIMARY_ID]?.blockedUntil).toBe(deadline);
    expect(isProfileInCooldown(persisted, PRIMARY_ID, now + 61_000, "gpt-5.5-mini")).toBe(true);
    expect(isProfileInCooldown(persisted, PRIMARY_ID, deadline, "gpt-5.5-mini")).toBe(false);
  });

  it("lets a pending authenticated probe shorten a hold after an untimestamped SDK write", async () => {
    writeMainStore();
    const store = ensureAuthProfileStore(mainAgentDir);
    const now = Date.now();
    const target = {
      store,
      profileId: PRIMARY_ID,
      agentDir: mainAgentDir,
      source: "codex_rate_limits" as const,
    };
    const originalReset = now + 90 * 60_000;
    await settleObservedAuthProfileQuota({
      ...target,
      blockedUntil: originalReset,
      observedAt: now - 1_000,
    });
    const arrived = createDeferredCore();
    const reply = createDeferredCore<Response>();
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(() => {
      arrived.resolve();
      return reply.promise;
    });
    using clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const probe = maybeReprobeWhamBlockedProfiles({
      store,
      profileIds: [PRIMARY_ID],
      agentDir: mainAgentDir,
    });
    void probe.catch(() => {});
    try {
      await awaitGateBeforeSettlement(arrived.promise, probe, "WHAM probe did not start");
      clock.mockReturnValue(now + 1_000);
      await markAuthProfileBlockedUntil({ ...target, blockedUntil: now + 61_000 });
      const read = () => loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[PRIMARY_ID];
      expect(read()?.blockedUntil).toBe(originalReset);
      reply.resolve(
        Response.json({
          rate_limit: {
            limit_reached: true,
            primary_window: { used_percent: 100, reset_after_seconds: 30 },
          },
        }),
      );
      await probe;
      expect(read()).toMatchObject({
        blockedUntil: now + 31_000,
        blockedSource: "wham",
        lastAccountQuotaAt: now,
      });
    } finally {
      reply.resolve(new Response(null, { status: 503 }));
      await probe;
    }
  });

  it("orders confirmed WHAM recovery from request start, not the earlier admission check", async () => {
    writeMainStore();
    const store = ensureAuthProfileStore(mainAgentDir);
    const now = Date.now();
    const block = (observedAt: number) =>
      settleObservedAuthProfileQuota({
        store,
        profileId: PRIMARY_ID,
        agentDir: mainAgentDir,
        source: "codex_rate_limits",
        observedAt,
        blockedUntil: now + 60_000,
      });
    await block(now - 10_000);
    expect(
      loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[PRIMARY_ID]?.blockedUntil,
    ).toBe(now + 60_000);
    const admissionAt = now - 20_000;
    const requestAt = now;
    const clock = vi.spyOn(Date, "now").mockReturnValue(requestAt);
    const fetchQuota = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({ rate_limit: { allowed: true, limit_reached: false } }),
      );
    try {
      await maybeReprobeWhamBlockedProfiles({
        store,
        profileIds: [PRIMARY_ID],
        agentDir: mainAgentDir,
        forModel: "gpt-5.5",
        now: admissionAt,
      });
    } finally {
      clock.mockRestore();
    }
    expect(fetchQuota).toHaveBeenCalledOnce();
    const read = () => loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[PRIMARY_ID];
    expect(read()?.blockedUntil).toBeUndefined();
    expect(read()?.lastProbeAt).toBe(admissionAt);
    expect(read()?.lastAccountQuotaAt).toBe(requestAt);
    expect(read()?.lastSuccessAt).toBeUndefined();
    await block(now - 5_000);
    expect(read()?.blockedUntil).toBeUndefined();
    await block(requestAt + 1);
    expect(read()?.blockedUntil).toBe(now + 60_000);
  });

  it.each(["wham", "codex_rate_limits"] as const)(
    "preserves a legacy SDK model block from %s after a separate account recovery",
    async (source) => {
      writeMainStore();
      const now = Date.now();
      const modelId = "gpt-5.5";
      const blockedUntil = now + 60_000;
      writePersistedAuthProfileStateRaw({
        version: 1,
        usageStats: {
          [PRIMARY_ID]: {
            blockedUntil,
            blockedSource: source,
            blockedReason: "subscription_limit",
            blockedModel: modelId,
            blockedScope: "model",
          },
        },
      });
      const store = ensureAuthProfileStore(mainAgentDir);
      const fetchQuota = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          Response.json({ rate_limit: { allowed: true, limit_reached: false } }),
        );
      await markAuthProfileFailure({
        store,
        profileId: PRIMARY_ID,
        agentDir: mainAgentDir,
        modelId: "gpt-5.5-mini",
        reason: "rate_limit",
      });
      expect(fetchQuota).toHaveBeenCalledOnce();
      const persisted = loadPersistedAuthProfileStore(mainAgentDir);
      expect(persisted?.usageStats?.[PRIMARY_ID]?.blockedUntil).toBeUndefined();
      expect(persisted?.usageStats?.[PRIMARY_ID]?.modelCooldowns).toEqual({
        [modelId]: { reason: "subscription_limit", until: blockedUntil, source },
      });
      expect(isProfileInCooldown(persisted!, PRIMARY_ID, now, modelId)).toBe(true);
      expect(isProfileInCooldown(persisted!, PRIMARY_ID, now, "gpt-5.5-mini")).toBe(false);
    },
  );

  it("does not renew an older account hold when a sibling succeeds during admission", async () => {
    const startedAt = Date.now() - 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt);
    const modelId = "gpt-5.5";
    const window = {
      reason: "subscription_limit",
      source: "wham",
      until: startedAt + 120_000,
    } as const;
    const fixture = createMainStore();
    fixture.usageStats = {
      [PRIMARY_ID]: {
        blockedUntil: window.until,
        blockedReason: "subscription_limit",
        blockedSource: "wham",
        modelCooldowns: { [modelId]: window },
      },
    };
    writeMainStore(fixture);
    const store = ensureAuthProfileStore(mainAgentDir, { profileId: PRIMARY_ID });
    const arrived = createDeferredCore();
    const reply = createDeferredCore<Response>();
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(() => {
      arrived.resolve();
      return reply.promise;
    });
    const probe = maybeReprobeWhamBlockedProfiles({
      store,
      profileIds: [PRIMARY_ID],
      agentDir: mainAgentDir,
      forModel: modelId,
      now: startedAt,
    });
    void probe.catch(() => {});
    try {
      await awaitGateBeforeSettlement(arrived.promise, probe, "WHAM admission probe did not start");
      clock.mockReturnValue(startedAt + 1);
      await markAuthProfileSuccess({
        store,
        profileId: PRIMARY_ID,
        agentDir: mainAgentDir,
        provider: "openai",
        modelId: "gpt-5.5-mini",
      });
      reply.resolve(
        Response.json({
          rate_limit: {
            limit_reached: true,
            primary_window: { used_percent: 100, reset_after_seconds: 3_600 },
          },
        }),
      );
      await probe;
      const stats = loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[PRIMARY_ID];
      expect(stats?.blockedUntil).toBeUndefined();
      expect(stats?.modelCooldowns).toEqual({ [modelId]: window });
      expect(isProfileInCooldown(store, PRIMARY_ID, Date.now(), "gpt-5.5-mini")).toBe(false);
    } finally {
      clock.mockRestore();
      reply.resolve(new Response(null, { status: 503 }));
      await probe;
    }
  });

  it.each([
    [30_000, 40_000],
    [30_000, 120_000],
    [120_000, 40_000],
  ])(
    "rechecks an ordinary %i ms hold with a supplemental renewal before a new %i ms ordinary reset",
    async (initialMs, resetMs) => {
      writeMainStore();
      const store = ensureAuthProfileStore(mainAgentDir);
      const now = Date.now();
      const nativeBlock = (observedAt: number, blockedUntil: number) =>
        settleObservedAuthProfileQuota({
          store,
          profileId: PRIMARY_ID,
          agentDir: mainAgentDir,
          source: "codex_rate_limits",
          observedAt,
          blockedUntil,
        });
      await nativeBlock(now - 20_000, now + initialMs);
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const fetchQuota = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        Response.json({
          rate_limit: { limit_reached: false },
          additional_rate_limits: [
            {
              rate_limit: {
                limit_reached: true,
                primary_window: { used_percent: 100, reset_after_seconds: 60 },
              },
            },
          ],
        }),
      );
      try {
        await maybeReprobeWhamBlockedProfiles({
          store,
          profileIds: [PRIMARY_ID],
          agentDir: mainAgentDir,
        });
        expect(fetchQuota).toHaveBeenCalledOnce();
        const read = () => loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[PRIMARY_ID];
        expect(read()).toMatchObject({
          blockedUntil: now + Math.max(initialMs, 60_000),
          blockedSource: initialMs > 60_000 ? "codex_rate_limits" : "wham",
          lastAccountQuotaAt: now - 20_000,
        });
        await nativeBlock(now - 10_000, now + resetMs);
        expect(read()).toMatchObject({
          blockedUntil: now + resetMs,
          blockedSource: "codex_rate_limits",
          lastAccountQuotaAt: now - 10_000,
        });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("uses the confirmed account reset instead of inferring a second hold from the same 429", async () => {
    writeMainStore();
    const store = ensureAuthProfileStore(mainAgentDir);
    const now = Date.now();
    const modelId = "gpt-5.5";
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({
        rate_limit: {
          limit_reached: true,
          primary_window: { used_percent: 100, reset_after_seconds: 30 },
        },
      }),
    );
    try {
      await markAuthProfileFailure({
        store,
        profileId: PRIMARY_ID,
        agentDir: mainAgentDir,
        modelId,
        reason: "rate_limit",
        retryAfterMs: 90_000,
      });
      const persisted = loadPersistedAuthProfileStore(mainAgentDir)!;
      expect(persisted.usageStats?.[PRIMARY_ID]?.blockedUntil).toBe(now + 30_000);
      expect(persisted.usageStats?.[PRIMARY_ID]?.modelCooldowns).toBeUndefined();
      for (const model of [modelId, "gpt-5.5-mini"]) {
        expect(isProfileInCooldown(persisted, PRIMARY_ID, now + 29_999, model)).toBe(true);
        expect(isProfileInCooldown(persisted, PRIMARY_ID, now + 30_000, model)).toBe(false);
      }
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps ordinary WHAM recovery after a newer supplemental probe settles", async () => {
    writeMainStore();
    const store = ensureAuthProfileStore(mainAgentDir);
    const now = Date.now();
    await settleObservedAuthProfileQuota({
      store,
      profileId: PRIMARY_ID,
      agentDir: mainAgentDir,
      observedAt: now - 1_000,
      blockedUntil: now + 30_000,
      source: "codex_rate_limits",
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const arrived = createDeferredCore();
    const capacity = createDeferredCore<Response>();
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => {
        arrived.resolve();
        return capacity.promise;
      })
      .mockResolvedValueOnce(
        Response.json({
          rate_limit: { limit_reached: false },
          additional_rate_limits: [
            {
              rate_limit: {
                limit_reached: true,
                primary_window: { used_percent: 100, reset_after_seconds: 60 },
              },
            },
          ],
        }),
      );
    const recovery = maybeReprobeWhamBlockedProfiles({
      store,
      profileIds: [PRIMARY_ID],
      agentDir: mainAgentDir,
    });
    void recovery.catch(() => {});
    try {
      await awaitGateBeforeSettlement(
        arrived.promise,
        recovery,
        "ordinary quota request did not start",
      );
      clock.mockReturnValue(now + 1);
      await markAuthProfileFailure({
        store,
        profileId: PRIMARY_ID,
        agentDir: mainAgentDir,
        reason: "rate_limit",
      });
      const read = () => loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[PRIMARY_ID];
      expect(read()).toMatchObject({ lastProbeAt: now + 1, blockedUntil: now + 60_001 });
      capacity.resolve(Response.json({ rate_limit: { limit_reached: false } }));
      await recovery;
      expect(read()?.blockedUntil).toBeUndefined();
      expect(read()).toMatchObject({ lastProbeAt: now + 1, lastAccountQuotaAt: now });
    } finally {
      clock.mockRestore();
      capacity.resolve(new Response(null, { status: 503 }));
      await recovery;
    }
  });

  it("does not renew an account hold that expires while a supplemental probe is pending", async () => {
    const startedAt = Date.now();
    const blockedUntil = startedAt + 60_000;
    const fixture = createMainStore();
    fixture.usageStats = {
      [PRIMARY_ID]: {
        blockedUntil,
        blockedReason: "subscription_limit",
        blockedSource: "codex_rate_limits",
      },
    };
    writeMainStore(fixture);
    const store = ensureAuthProfileStore(mainAgentDir, { profileId: PRIMARY_ID });
    const arrived = createDeferredCore();
    const reply = createDeferredCore<Response>();
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(() => {
      arrived.resolve();
      return reply.promise;
    });
    const probe = maybeReprobeWhamBlockedProfiles({
      store,
      profileIds: [PRIMARY_ID],
      agentDir: mainAgentDir,
      forModel: "gpt-5.5",
      now: startedAt,
    });
    void probe.catch(() => {});
    const settledAt = blockedUntil + 1;
    const clock = vi.spyOn(Date, "now");
    try {
      await awaitGateBeforeSettlement(arrived.promise, probe, "WHAM admission probe did not start");
      clock.mockReturnValue(settledAt);
      reply.resolve(
        Response.json({
          rate_limit: { limit_reached: false },
          additional_rate_limits: [
            {
              rate_limit: {
                limit_reached: true,
                primary_window: { used_percent: 100, reset_after_seconds: 3600 },
              },
            },
          ],
        }),
      );
      await probe;
      const stats = loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[PRIMARY_ID];
      expect(stats?.blockedSource).toBe("codex_rate_limits");
      expect(stats?.blockedUntil).toBe(blockedUntil);
      expect(isProfileInCooldown(store, PRIMARY_ID, settledAt, "gpt-5.5-mini")).toBe(false);
    } finally {
      clock.mockRestore();
      reply.resolve(new Response(null, { status: 503 }));
      await probe;
    }
  });

  it("keeps selected personal health in its owner without publishing credentials or selection", async () => {
    writeMainStore();
    const owner = ensureProfileForEmail("alice@example.test");
    const aliceId = connectPersonalAccount(owner.id);
    const bobId = connectPersonalAccount(ensureProfileForEmail("bob@example.test").id);
    const turnStore = ensureAuthProfileStore(childAgentDir, { profileId: aliceId });
    expect(turnStore.profiles[aliceId]?.provider).toBe("anthropic");
    expect(turnStore.profiles[bobId]).toBeUndefined();

    await fail(turnStore, aliceId, "auth");
    expect(readUserModelAuthProfile(aliceId)?.usageStats).toMatchObject({
      cooldownUntil: expect.any(Number),
      cooldownReason: "auth",
    });
    await succeed(turnStore, aliceId, "anthropic");
    expect(readUserModelAuthProfile(aliceId)?.usageStats).toMatchObject({
      errorCount: 0,
      lastUsed: expect.any(Number),
    });
    expect(readUserModelAuthProfile(aliceId)?.usageStats?.cooldownUntil).toBeUndefined();
    expect(loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[aliceId]).toBeUndefined();

    turnStore.order = { ...turnStore.order, anthropic: [aliceId] };
    turnStore.lastGood = { anthropic: aliceId };
    saveAuthProfileStore(turnStore, childAgentDir, {
      filterExternalAuthProfiles: false,
      preserveOrderProfileIds: [aliceId],
      preserveStateProfileIds: [aliceId],
    });
    const persistedChild = loadPersistedAuthProfileStore(childAgentDir);
    expect(persistedChild?.profiles[aliceId]).toBeUndefined();
    expect(persistedChild?.usageStats?.[aliceId]).toBeUndefined();
    expect(persistedChild?.order?.anthropic).toBeUndefined();
    expect(persistedChild?.lastGood?.anthropic).toBeUndefined();

    setRuntimeAuthProfileStoreSnapshot(turnStore, childAgentDir);
    expect(ensureAuthProfileStore(childAgentDir).profiles[aliceId]).toBeUndefined();
    replaceRuntimeAuthProfileStoreSnapshots([{ agentDir: childAgentDir, store: turnStore }]);
    expect(ensureAuthProfileStore(childAgentDir).profiles[aliceId]).toBeUndefined();
  });

  it("preserves shared custom IDs across storage, publication, and bookkeeping", async () => {
    const profileId = "personal:work";
    writeMainStore();
    const owner = ensureProfileForEmail("missing-account@example.test");
    const missingId = `personal:${owner.id}:${randomUUID()}`;
    const shared: AuthProfileStore = {
      version: 1,
      profiles: {
        [profileId]: { type: "api_key", provider: "anthropic", key: "synthetic-shared-key" },
      },
      order: { anthropic: [profileId] },
      lastGood: { anthropic: profileId },
      usageStats: { [profileId]: { lastUsed: 1 } },
    };
    const contaminated: AuthProfileStore = {
      ...shared,
      profiles: {
        ...shared.profiles,
        [missingId]: { type: "api_key", provider: "xai", key: "synthetic-stale-private-copy" },
      },
      order: { ...shared.order, xai: [missingId] },
      lastGood: { ...shared.lastGood, xai: missingId },
      usageStats: { ...shared.usageStats, [missingId]: { lastUsed: 2 } },
    };
    // Seed the canonical DB as an older writer would, bypassing this version's filters.
    writePersistedAuthProfileStoreRaw({ version: 1, profiles: contaminated.profiles });
    writePersistedAuthProfileStateRaw({
      version: 1,
      order: contaminated.order,
      lastGood: contaminated.lastGood,
      usageStats: contaminated.usageStats,
    });
    closeOpenClawStateDatabaseForTest();

    const expectSharedOnly = (store: AuthProfileStore | null | undefined) => {
      expect(store?.profiles).toEqual(shared.profiles);
      expect(store?.order).toEqual(shared.order);
      expect(store?.lastGood).toEqual(shared.lastGood);
      expect(store?.usageStats).toEqual(shared.usageStats);
    };
    const loaded = ensureAuthProfileStore(mainAgentDir);
    expectSharedOnly(loaded);
    expect(findPersistedAuthProfileCredential({ profileId })).toEqual(shared.profiles[profileId]);
    expect(findPersistedAuthProfileCredential({ profileId: missingId })).toBeUndefined();

    saveAuthProfileStore(contaminated, mainAgentDir, {
      filterExternalAuthProfiles: false,
      syncExternalCli: false,
      preserveOrderProfileIds: [profileId, missingId],
      preserveStateProfileIds: [profileId, missingId],
    });
    closeOpenClawStateDatabaseForTest();
    expectSharedOnly(loadPersistedAuthProfileStore(mainAgentDir));
    setRuntimeAuthProfileStoreSnapshot(contaminated, mainAgentDir);
    expectSharedOnly(ensureAuthProfileStore(mainAgentDir));
    replaceRuntimeAuthProfileStoreSnapshots([{ agentDir: mainAgentDir, store: contaminated }]);
    expectSharedOnly(ensureAuthProfileStore(mainAgentDir));

    await succeed(loaded, profileId, "anthropic", mainAgentDir);
    expect(
      loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[profileId]?.lastUsed,
    ).toBeGreaterThan(1);
    await removeAuthProfilesAcrossOwnerStores({
      profileIds: [profileId],
      agentDir: mainAgentDir,
    });
    expect(loadPersistedAuthProfileStore(mainAgentDir)?.profiles[profileId]).toBeUndefined();
  });

  it("does not carry personal credentials into isolated auth scopes", async () => {
    const personalId = connectPersonalAccount(ensureProfileForEmail("alice@example.test").id);
    expect(
      withEnvOnlyAuthProfileStore(
        () => ensureAuthProfileStore(childAgentDir, { profileId: personalId }).profiles[personalId],
      ),
    ).toBeUndefined();
    await withAuthProfileStoreAgentDir(childAgentDir, rootDir, () => {
      expect(
        ensureAuthProfileStore(childAgentDir, { profileId: personalId }).profiles[personalId],
      ).toBeUndefined();
      expect(
        findPersistedAuthProfileCredential({ agentDir: childAgentDir, profileId: personalId }),
      ).toBeUndefined();
    });
  });

  it("rejects personal account removal through the shared CLI boundary without deleting shared profiles", async () => {
    writeMainStore();
    const personalId = connectPersonalAccount(ensureProfileForEmail("alice@example.test").id);

    await expect(
      removeAuthProfilesAcrossOwnerStores({
        agentDir: mainAgentDir,
        profileIds: [PRIMARY_ID, personalId],
      }),
    ).rejects.toThrow(
      "Personal model accounts are managed in Settings → Profile → Connected accounts",
    );
    expect(loadPersistedAuthProfileStore(mainAgentDir)?.profiles[PRIMARY_ID]).toBeDefined();
    expect(readUserModelAuthProfile(personalId)?.credential).toBeDefined();
  });

  it("keeps an inherited model block across child runs without blocking siblings", async () => {
    writeMainStore();
    const localCooldownUntil = Date.now() + 30 * 60 * 1000;
    const childStore = createChildStore(localCooldownUntil);
    const observedAt = Date.now();
    const blockedUntil = observedAt + 60 * 60 * 1000;

    const model = "gpt-5.6-sol";
    await settleObservedAuthProfileQuota({
      store: childStore,
      profileId: PRIMARY_ID,
      blockedUntil,
      observedAt,
      source: "codex_rate_limits",
      agentDir: childAgentDir,
      modelId: model,
    });

    expect(childStore.usageStats?.[LOCAL_ID]?.cooldownUntil).toBe(localCooldownUntil);
    const persistedChild = loadPersistedAuthProfileStore(childAgentDir);
    expect(persistedChild?.profiles[PRIMARY_ID]).toBeUndefined();
    expect(persistedChild?.usageStats?.[LOCAL_ID]?.cooldownUntil).toBe(localCooldownUntil);

    clearRuntimeAuthProfileStoreSnapshots();
    const nextRunStore = ensureAuthProfileStore(childAgentDir);
    const ownerUsage = loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[PRIMARY_ID];
    expect(ownerUsage?.blockedUntil).toBeUndefined();
    expect(ownerUsage?.modelCooldowns?.[model]).toEqual({
      until: blockedUntil,
      observedAt,
      reason: "subscription_limit",
      source: "codex_rate_limits",
    });
    const nextRunOrder = (forModel: string) =>
      resolveAuthProfileOrder({ store: nextRunStore, provider: "openai", forModel });
    expect(nextRunOrder(model)).toEqual([BACKUP_ID, LOCAL_ID, PRIMARY_ID]);
    expect(nextRunOrder("gpt-5.6-sibling")[0]).toBe(PRIMARY_ID);
  });

  it("honors an earlier authenticated quota reset without releasing other profiles", async () => {
    const now = Date.now();
    const resetAt = Math.ceil(now / 1000) + 60;
    const mainStore = createMainStore();
    mainStore.usageStats = {
      [PRIMARY_ID]: {
        blockedUntil: now + 6 * 60 * 60_000,
        blockedReason: "subscription_limit",
        blockedSource: "wham",
      },
    };
    writeMainStore(mainStore);
    const localUntil = now + 12 * 60 * 60_000;
    const store = createChildStore(localUntil);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({
        rate_limit: {
          limit_reached: true,
          primary_window: { used_percent: 100, reset_at: resetAt },
        },
      }),
    );

    await fail(store, PRIMARY_ID, "rate_limit");

    clearRuntimeAuthProfileStoreSnapshots();
    const next = ensureAuthProfileStore(childAgentDir);
    expect(next.usageStats?.[PRIMARY_ID]?.blockedUntil).toBe(resetAt * 1000);
    expect(isProfileInCooldown(next, PRIMARY_ID, resetAt * 1000 - 1)).toBe(true);
    expect(isProfileInCooldown(next, PRIMARY_ID, resetAt * 1000)).toBe(false);
    expect(isProfileInCooldown(next, LOCAL_ID, resetAt * 1000)).toBe(true);
    expect(next.usageStats?.[LOCAL_ID]?.cooldownUntil).toBe(localUntil);
    expect(resolveAuthProfileOrder({ store: next, provider: "openai" })[0]).toBe(BACKUP_ID);
    vi.spyOn(Date, "now").mockReturnValue(resetAt * 1000);
    expect(resolveAuthProfileOrder({ store: next, provider: "openai" })[0]).toBe(PRIMARY_ID);
    expect(loadPersistedAuthProfileStore(mainAgentDir)?.profiles).toEqual(mainStore.profiles);
  });

  it("clears inherited health without changing selection ownership", async () => {
    const lastUsed = Date.now() - 60_000;
    const mainStore = createMainStore();
    mainStore.lastGood = { openai: BACKUP_ID };
    mainStore.usageStats = {
      [PRIMARY_ID]: {
        lastUsed,
        errorCount: 12,
        failureCounts: { timeout: 12 },
        lastRateLimitAt: lastUsed,
        cooldownUntil: Date.now() + 60_000,
        cooldownReason: "rate_limit",
        cooldownClassification: "wham_token_expired",
      },
    };
    writeMainStore(mainStore);
    const localCooldownUntil = Date.now() + 30_000;
    const childStore = createChildStore(localCooldownUntil);

    await succeed(childStore, PRIMARY_ID);

    const persistedMain = loadPersistedAuthProfileStore(mainAgentDir);
    expect(persistedMain?.lastGood?.openai).toBe(BACKUP_ID);
    expect(persistedMain?.usageStats?.[PRIMARY_ID]).toMatchObject({
      lastUsed,
      errorCount: 0,
    });
    for (const field of [
      "failureCounts",
      "lastRateLimitAt",
      "cooldownUntil",
      "cooldownClassification",
    ]) {
      expect(persistedMain?.usageStats?.[PRIMARY_ID]).not.toHaveProperty(field);
    }
    expect(childStore.usageStats?.[LOCAL_ID]?.cooldownUntil).toBe(localCooldownUntil);
    expect(childStore.usageStats?.[PRIMARY_ID]).toMatchObject({
      errorCount: 0,
      failureCounts: undefined,
      cooldownUntil: undefined,
    });
    const persistedChild = loadPersistedAuthProfileStore(childAgentDir);
    expect(persistedChild?.profiles[PRIMARY_ID]).toBeUndefined();
    expect(persistedChild?.usageStats?.[PRIMARY_ID]).toBeUndefined();
    expect(persistedChild?.lastGood?.openai).toBeUndefined();
  });
});
