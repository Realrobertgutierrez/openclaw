import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  asDateTimestampMs,
  isFutureDateTimestampMs,
} from "@openclaw/normalization-core/number-coercion";
import { resolveOpenAICodexAuthIdentity } from "../../plugin-sdk/provider-openai-chatgpt-auth.js";
import { fingerprintCodexAuthAccess, type CodexAuthHandoff } from "./codex-auth-handoff.js";
import { logDroppedAuthProfileBookkeeping } from "./state-observation.js";
import {
  resolvePersistedAuthProfileOwnerAgentDirAsync,
  updateAuthProfileStoreWithLock,
} from "./store-runtime.js";
import type { AuthProfileBlockedSource, AuthProfileCredential, AuthProfileStore } from "./types.js";
import {
  isSameQuotaCredential,
  reduceAuthProfileQuota,
  type NativeAccountBillingEvidence,
} from "./usage-reduction.js";

export async function updateOwnedAuthProfileUsage(
  store: AuthProfileStore,
  profileId: string,
  update: Parameters<typeof updateAuthProfileStoreWithLock>[0],
) {
  // Inherited credentials exist only in the owner's SQLite store. A child lock
  // cannot persist their health state, so resolve the owner before the write.
  let changed = false;
  const updated = await updateAuthProfileStoreWithLock({
    ...update,
    profileId,
    agentDir: await resolvePersistedAuthProfileOwnerAgentDirAsync({
      agentDir: update.agentDir,
      profileId,
    }),
    updater: (freshStore) => {
      changed = update.updater(freshStore);
      return changed;
    },
  });
  const usage = changed ? updated?.usageStats?.[profileId] : undefined;
  if (usage) {
    store.usageStats = { ...store.usageStats, [profileId]: usage };
  }
  return updated;
}

type AdmittedQuotaCredential = {
  credential: AuthProfileCredential;
  authHandoff?: CodexAuthHandoff;
};

type AuthProfileQuotaTarget = {
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
  runId?: string;
};

type AuthProfileQuotaWindow = AuthProfileQuotaTarget & {
  /** Null confirms account capacity. */
  blockedUntil: number | null;
  source: AuthProfileBlockedSource;
  /** Untimestamped reports can only extend an active hold. */
  observedAt?: number;
  /** Supply only when the provider identifies this quota as belonging to the model. */
  modelId?: string;
  /** Partial account evidence can establish or extend, but cannot relax an account hold. */
  partialAccountQuota?: boolean;
};

/** Reports a future deadline without authority to shorten or clear an active hold. */
export function markAuthProfileBlockedUntil({
  store,
  profileId,
  blockedUntil,
  source,
  agentDir,
  modelId,
}: Omit<AuthProfileQuotaWindow, "blockedUntil" | "observedAt" | "partialAccountQuota"> & {
  blockedUntil: number;
}): Promise<void> {
  return settleAuthProfileQuota({ store, profileId, blockedUntil, source, agentDir, modelId });
}

/** Settles ordered quota evidence from the official harness, including confirmed recovery. */
export function settleObservedAuthProfileQuota(
  params: AuthProfileQuotaWindow & { observedAt: number },
  admission?: AdmittedQuotaCredential,
): Promise<void> {
  return settleAuthProfileQuota(params, undefined, admission);
}

/** Official native harnesses settle direct billing evidence independently of quota. */
export function settleNativeAuthProfileBilling(
  target: AuthProfileQuotaTarget & NativeAccountBillingEvidence & { observedAt: number },
  admission?: AdmittedQuotaCredential,
): Promise<void> {
  return settleAuthProfileQuota({ ...target, source: "codex_rate_limits" }, target, admission);
}

function matchesAdmittedQuotaCredential(
  selected: AuthProfileCredential,
  persisted: AuthProfileCredential,
  handoff?: CodexAuthHandoff,
): boolean {
  if (!handoff || selected.type !== "oauth") {
    return isSameQuotaCredential(selected, persisted);
  }
  // A same-workspace replacement can be used on the wire, but only an owner-verified
  // rotation can carry settlement from the originally admitted credential.
  const selectedAccess = fingerprintCodexAuthAccess(selected.access.trim());
  return (
    (selectedAccess === handoff.accessFingerprint ||
      selectedAccess === handoff.settlementFromAccessFingerprint) &&
    persisted.type === "oauth" &&
    normalizeProviderId(selected.provider) === normalizeProviderId(persisted.provider) &&
    resolveOpenAICodexAuthIdentity(selected).accountId?.trim() === handoff.chatgptAccountId &&
    resolveOpenAICodexAuthIdentity(persisted).accountId?.trim() === handoff.chatgptAccountId &&
    fingerprintCodexAuthAccess(persisted.access.trim()) === handoff.accessFingerprint
  );
}

async function settleAuthProfileQuota(
  params: Omit<AuthProfileQuotaWindow, "blockedUntil"> & { blockedUntil?: number | null },
  accountBilling?: NativeAccountBillingEvidence,
  admission?: AdmittedQuotaCredential,
): Promise<void> {
  const { store, profileId, blockedUntil, agentDir, modelId, source } = params;
  const observedAt = asDateTimestampMs(params.observedAt ?? Date.now());
  const observedProfile = admission?.credential ?? store.profiles[profileId];
  if (
    !observedProfile ||
    observedAt === undefined ||
    (blockedUntil === null && (params.observedAt === undefined || modelId)) ||
    (!accountBilling && blockedUntil !== null && !isFutureDateTimestampMs(blockedUntil))
  ) {
    return;
  }

  const checkCredential =
    blockedUntil === null || (source === "codex_rate_limits" && params.observedAt !== undefined);
  const updated = await updateOwnedAuthProfileUsage(store, profileId, {
    agentDir,
    updater: (freshStore) => {
      const profileLocal = freshStore.profiles[profileId];
      const now = asDateTimestampMs(Date.now());
      if (
        !profileLocal ||
        (accountBilling && profileLocal.setup?.replacement) ||
        (checkCredential &&
          !matchesAdmittedQuotaCredential(observedProfile, profileLocal, admission?.authHandoff)) ||
        now === undefined ||
        (typeof blockedUntil === "number" && blockedUntil <= now)
      ) {
        return false;
      }
      const nextStats = reduceAuthProfileQuota({
        existing: freshStore.usageStats?.[profileId] ?? {},
        blockedUntil,
        accountBilling,
        source,
        modelId,
        observedAt,
        reportedAt: params.observedAt,
        partialAccountQuota: params.partialAccountQuota,
        now,
      });
      if (!nextStats) {
        return false;
      }
      freshStore.usageStats ??= {};
      freshStore.usageStats[profileId] = nextStats;
      return true;
    },
  });
  if (updated === null) {
    logDroppedAuthProfileBookkeeping("blocked_until", profileId);
  }
}
