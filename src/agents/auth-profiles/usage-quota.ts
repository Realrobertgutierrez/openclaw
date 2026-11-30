import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  asDateTimestampMs,
  isFutureDateTimestampMs,
} from "@openclaw/normalization-core/number-coercion";
import { resolveOpenAICodexAuthIdentity } from "../../plugin-sdk/provider-openai-chatgpt-auth.js";
import type { NativeAccountBillingEvidence } from "./account-billing.js";
import {
  fingerprintCodexAuthAccess,
  isCodexOAuthRotationOf,
  type CodexAuthHandoff,
} from "./codex-auth-handoff.js";
import { logDroppedAuthProfileBookkeeping } from "./state-observation.js";
import {
  resolvePersistedAuthProfileOwnerAgentDirAsync,
  updateAuthProfileStoreWithLock,
} from "./store-runtime.js";
import type { AuthProfileBlockedSource, AuthProfileCredential, AuthProfileStore } from "./types.js";
import { isSameQuotaCredential, reduceAuthProfileQuota } from "./usage-reduction.js";
import { isBlockedWindowActiveForModel } from "./usage-state.js";

export async function updateOwnedAuthProfileUsage(
  store: AuthProfileStore,
  profileId: string,
  update: Omit<Parameters<typeof updateAuthProfileStoreWithLock>[0], "updater"> & {
    updater: (store: AuthProfileStore, databasePath?: string) => boolean;
  },
) {
  // Inherited credentials exist only in the owner's SQLite store. A child lock
  // cannot persist their health state, so resolve the owner before the write.
  const ownerAgentDir = await resolvePersistedAuthProfileOwnerAgentDirAsync({
    agentDir: update.agentDir,
    profileId,
  });
  let changed = false;
  const updated = await updateAuthProfileStoreWithLock({
    ...update,
    profileId,
    agentDir: ownerAgentDir,
    updater: (freshStore, owner, _sharedStore, personalDatabasePath) => {
      changed = update.updater(freshStore, owner?.databasePath ?? personalDatabasePath);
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

/** Reports a future deadline. A sample time can reject stale writes, not shorten or clear holds. */
export function markAuthProfileBlockedUntil({
  store,
  profileId,
  blockedUntil,
  source,
  agentDir,
  modelId,
  observedAt,
}: Omit<AuthProfileQuotaWindow, "blockedUntil" | "partialAccountQuota"> & {
  blockedUntil: number;
}): Promise<void> {
  return settleAuthProfileQuota(
    { store, profileId, blockedUntil, source, agentDir, modelId, observedAt },
    { extendOnly: true },
  );
}

/** Settles ordered quota evidence from the official harness, including confirmed recovery. */
export function settleObservedAuthProfileQuota(
  params:
    | (AuthProfileQuotaWindow & { observedAt: number })
    | (AuthProfileQuotaTarget & {
        blockedUntil: "retain";
        observedAt: number;
        source: "codex_rate_limits";
        partialAccountQuota: true;
        modelId?: never;
      }),
  admission?: AdmittedQuotaCredential,
): Promise<void> {
  return settleAuthProfileQuota(params, { admission });
}

/** Official native harnesses settle direct billing evidence independently of quota. */
export function settleNativeAuthProfileBilling(
  target: AuthProfileQuotaTarget & NativeAccountBillingEvidence & { observedAt: number },
  admission?: AdmittedQuotaCredential,
): Promise<void> {
  return settleAuthProfileQuota(
    { ...target, source: "codex_rate_limits" },
    { accountBilling: target, admission },
  );
}

function matchesAdmittedQuotaCredential(
  selected: AuthProfileCredential,
  persisted: AuthProfileCredential,
  handoff: CodexAuthHandoff | undefined,
  profileId: string,
  databasePath?: string,
): boolean {
  if (!handoff || selected.type !== "oauth") {
    return isSameQuotaCredential(selected, persisted);
  }
  // A same-workspace replacement can be used on the wire, but only an owner-verified
  // rotation can carry settlement from the originally admitted credential.
  return (
    persisted.type === "oauth" &&
    normalizeProviderId(selected.provider) === normalizeProviderId(persisted.provider) &&
    resolveOpenAICodexAuthIdentity(selected).accountId?.trim() === handoff.chatgptAccountId &&
    resolveOpenAICodexAuthIdentity(persisted).accountId?.trim() === handoff.chatgptAccountId &&
    fingerprintCodexAuthAccess(persisted.access.trim()) === handoff.accessFingerprint &&
    databasePath !== undefined &&
    isCodexOAuthRotationOf(
      databasePath,
      profileId,
      fingerprintCodexAuthAccess(selected.access.trim()),
      handoff.accessFingerprint,
    )
  );
}

async function settleAuthProfileQuota(
  params: Omit<AuthProfileQuotaWindow, "blockedUntil"> & {
    blockedUntil?: number | null | "retain";
  },
  options: {
    accountBilling?: NativeAccountBillingEvidence;
    admission?: AdmittedQuotaCredential;
    extendOnly?: true;
  },
): Promise<void> {
  const { store, profileId, blockedUntil, agentDir, modelId, source } = params;
  const { accountBilling, admission, extendOnly } = options;
  const requestedAt = Date.now();
  const observedAt = asDateTimestampMs(params.observedAt ?? requestedAt);
  const observedProfile = admission?.credential ?? store.profiles[profileId];
  if (
    !observedProfile ||
    observedAt === undefined ||
    (extendOnly && (typeof blockedUntil !== "number" || observedAt > requestedAt)) ||
    (blockedUntil === null && (params.observedAt === undefined || modelId)) ||
    (!accountBilling &&
      blockedUntil !== null &&
      blockedUntil !== "retain" &&
      !isFutureDateTimestampMs(blockedUntil))
  ) {
    return;
  }

  const checkCredential = blockedUntil === null || source === "codex_rate_limits";
  const updated = await updateOwnedAuthProfileUsage(store, profileId, {
    agentDir,
    updater: (freshStore, databasePath) => {
      const profileLocal = freshStore.profiles[profileId];
      const now = asDateTimestampMs(Date.now());
      if (
        !profileLocal ||
        (accountBilling && profileLocal.setup?.replacement) ||
        (checkCredential &&
          !matchesAdmittedQuotaCredential(
            observedProfile,
            profileLocal,
            admission?.authHandoff,
            profileId,
            databasePath,
          )) ||
        now === undefined ||
        (typeof blockedUntil === "number" && blockedUntil <= now)
      ) {
        return false;
      }
      const existing = freshStore.usageStats?.[profileId] ?? {};
      // Untimed exhaustion only changes the provenance of an existing account hold.
      if (
        blockedUntil === "retain" &&
        (existing.blockedReason !== "subscription_limit" ||
          !isBlockedWindowActiveForModel(existing, now, null))
      ) {
        return false;
      }
      const nextStats = reduceAuthProfileQuota({
        existing,
        blockedUntil: blockedUntil === "retain" ? existing.blockedUntil : blockedUntil,
        accountBilling,
        source,
        modelId,
        observedAt,
        // Public sample times fence stale reports but cannot advance the authoritative watermark.
        reportedAt: extendOnly ? undefined : params.observedAt,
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
