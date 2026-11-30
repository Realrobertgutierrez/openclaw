import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  createOAuthRefreshCredential,
  whamTestCredentialIdentity,
  whamTestIdentity,
} from "./credential-fixtures.test-support.js";
import { loadPersistedAuthProfileStore } from "./persisted.js";
import { writePersistedAuthProfileStateRaw } from "./sqlite.js";
import { ensureAuthProfileStore, saveAuthProfileStore } from "./store-runtime.js";
import type { AuthProfileStore } from "./types.js";
import {
  isProfileInCooldown,
  markAuthProfileFailure,
  maybeReprobeWhamBlockedProfiles,
  settleObservedAuthProfileQuota,
} from "./usage.js";

const saveOptions = { filterExternalAuthProfiles: false, syncExternalCli: false };

it("commits a delayed WHAM clear without dropping the newer Codex lower bound", async () => {
  await withOpenClawTestState(
    { label: "auth-wham-quota-order", scenario: "minimal" },
    async (state) => {
      const agentDir = state.agentDir("main");
      const now = Date.now();
      using clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const codexId = "openai:wham-order";
      const original = now + 6 * 3_600_000;
      const floor = now + 40_000;
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          [codexId]: createOAuthRefreshCredential({
            ...whamTestCredentialIdentity(),
            expires: now + 3_600_000,
          }),
        },
      };
      saveAuthProfileStore(store, agentDir, saveOptions);
      const target = { store, agentDir, profileId: codexId };
      await settleObservedAuthProfileQuota({
        ...target,
        blockedUntil: original,
        source: "wham",
        observedAt: now - 200,
      });
      using fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
        clock.mockReturnValue(now + 1);
        await settleObservedAuthProfileQuota({
          ...target,
          store: { ...store },
          blockedUntil: floor,
          source: "codex_rate_limits",
          observedAt: now + 1,
          partialAccountQuota: true,
        });
        return Response.json({ ...whamTestIdentity, rate_limit: { limit_reached: false } });
      });
      await maybeReprobeWhamBlockedProfiles({ store, agentDir, profileIds: [codexId], now });
      expect(fetch).toHaveBeenCalledOnce();
      const saved = loadPersistedAuthProfileStore(agentDir);
      expect(saved?.usageStats?.[codexId]).toMatchObject({
        blockedUntil: floor,
        blockedSource: "codex_rate_limits",
        lastProbeAt: now,
      });
    },
  );
});

it.each(["admission", "failure"] as const)(
  "keeps an equal-time native quota hold over WHAM capacity during %s",
  async (entry) => {
    await withOpenClawTestState({ label: "auth-quota-tie", scenario: "minimal" }, async (state) => {
      const agentDir = state.agentDir("main");
      const codexId = "openai:quota-tie";
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          [codexId]: createOAuthRefreshCredential({
            ...whamTestCredentialIdentity(),
            expires: Date.now() + 30 * 60_000,
          }),
        },
      };
      saveAuthProfileStore(store, agentDir, saveOptions);
      const now = Date.now();
      const deadline = now + 600_000;
      const block = (observedAt: number) =>
        settleObservedAuthProfileQuota({
          store,
          profileId: codexId,
          agentDir,
          source: "codex_rate_limits",
          observedAt,
          blockedUntil: deadline,
        });
      if (entry === "admission") {
        await block(now - 1_000);
      }
      const arrived = createDeferredCore();
      const reply = createDeferredCore<Response>();
      using fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(() => {
        arrived.resolve();
        return reply.promise;
      });
      using clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const probe = () =>
        entry === "admission"
          ? maybeReprobeWhamBlockedProfiles({
              store,
              profileIds: [codexId],
              agentDir,
            })
          : markAuthProfileFailure({
              store,
              profileId: codexId,
              agentDir,
              reason: "no_error_details",
            });
      const capacity = () =>
        Response.json({ ...whamTestIdentity, rate_limit: { allowed: true, limit_reached: false } });
      const settlement = probe();
      void settlement.catch(() => {});
      try {
        await awaitGateBeforeSettlement(arrived.promise, settlement, "WHAM probe did not start");
        await block(now);
        const read = () => loadPersistedAuthProfileStore(agentDir)?.usageStats?.[codexId];
        const hold = {
          blockedUntil: deadline,
          blockedSource: "codex_rate_limits",
          lastAccountQuotaAt: now,
        };
        expect(read()).toMatchObject(hold);
        clock.mockReturnValue(now + 1);
        reply.resolve(capacity());
        await settlement;
        expect(fetch).toHaveBeenCalledOnce();
        expect(read()).toMatchObject(hold);

        // The hold is still active, but a later authenticated read may end it.
        const nextProbeAt = now + 300_001;
        clock.mockReturnValue(nextProbeAt);
        fetch.mockResolvedValueOnce(capacity());
        await probe();
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(read()?.blockedUntil).toBeUndefined();
        expect(read()?.lastAccountQuotaAt).toBe(nextProbeAt);
      } finally {
        reply.resolve(new Response(null, { status: 503 }));
        await settlement;
      }
    });
  },
);

it.each(["wham", "codex_rate_limits"] as const)(
  "preserves a legacy SDK model block from %s after a separate account recovery",
  async (source) =>
    withOpenClawTestState(
      { label: "auth-wham-legacy-model", scenario: "minimal" },
      async (state) => {
        const agentDir = state.agentDir("main");
        const codexId = "openai:quota-legacy-model";
        const now = Date.now();
        using _ = vi.spyOn(Date, "now").mockReturnValue(now);
        saveAuthProfileStore(
          {
            version: 1,
            profiles: { [codexId]: createOAuthRefreshCredential(whamTestCredentialIdentity()) },
          },
          agentDir,
          saveOptions,
        );
        const modelId = "gpt-5.5";
        const blockedUntil = now + 60_000;
        writePersistedAuthProfileStateRaw(
          {
            version: 1,
            usageStats: {
              [codexId]: {
                blockedUntil,
                blockedSource: source,
                blockedReason: "subscription_limit",
                blockedModel: modelId,
                blockedScope: "model",
              },
            },
          },
          agentDir,
        );
        const store = ensureAuthProfileStore(agentDir);
        using fetchQuota = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          Response.json({
            ...whamTestIdentity,
            rate_limit: { allowed: true, limit_reached: false },
          }),
        );
        await markAuthProfileFailure({
          store,
          profileId: codexId,
          agentDir,
          modelId: "gpt-5.5-mini",
          reason: "rate_limit",
        });
        expect(fetchQuota).toHaveBeenCalledOnce();
        const persisted = loadPersistedAuthProfileStore(agentDir);
        expect(persisted?.usageStats?.[codexId]?.blockedUntil).toBeUndefined();
        expect(persisted?.usageStats?.[codexId]?.lastAccountQuotaAt).toBe(now);
        expect(persisted?.usageStats?.[codexId]?.modelCooldowns).toEqual({
          [modelId]: { reason: "subscription_limit", until: blockedUntil, source },
        });
        expect(isProfileInCooldown(persisted!, codexId, now, modelId)).toBe(true);
        expect(isProfileInCooldown(persisted!, codexId, now, "gpt-5.5-mini")).toBe(false);
      },
    ),
);
