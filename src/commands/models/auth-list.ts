import { timestampMsToIsoString } from "@openclaw/normalization-core/number-coercion";
import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import {
  ensureAuthProfileStoreAsync,
  externalCliDiscoveryForProviderAuth,
  resolveAuthProfileDisplayLabel,
  resolveAuthStatePathForDisplay,
} from "../../agents/auth-profiles.js";
import { buildAuthProfileUnusableHint } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import {
  isActiveUnusableWindow,
  readActiveProfileDisable,
  readActiveProfileAuthReason,
  readAuthProfileUsageStats,
} from "../../agents/auth-profiles/usage-state.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import { type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";
import { shortenHomePath } from "../../utils.js";
import { loadModelsConfig } from "./load-config.js";
import { resolveModelsTargetAgent } from "./shared.js";

export async function modelsAuthListCommand(
  opts: { provider?: string; agent?: string; json?: boolean },
  runtime: RuntimeEnv,
) {
  const cfg = await loadModelsConfig({ commandName: "models auth list", runtime });
  const { agentId, agentDir } = resolveModelsTargetAgent(cfg, opts.agent, { kind: "read" });
  const provider = opts.provider?.trim() ? resolveProviderIdForAuth(opts.provider) : undefined;
  const store = await ensureAuthProfileStoreAsync(
    agentDir,
    provider
      ? {
          externalCli: externalCliDiscoveryForProviderAuth({
            cfg,
            provider,
          }),
        }
      : undefined,
  );
  const summaries = [];
  for (const [profileId, profile] of Object.entries(store.profiles)) {
    const usage = readAuthProfileUsageStats(store, profileId);
    const expiresAt =
      profile.type === "api_key" ? undefined : timestampMsToIsoString(profile.expires);
    const now = Date.now();
    const profileBlockedUntil = isActiveUnusableWindow(usage?.blockedUntil, now)
      ? timestampMsToIsoString(usage?.blockedUntil)
      : undefined;
    const profileCooldownUntil = isActiveUnusableWindow(usage?.cooldownUntil, now)
      ? timestampMsToIsoString(usage?.cooldownUntil)
      : undefined;
    const disable = readActiveProfileDisable(usage, now);
    const disabledUntil = timestampMsToIsoString(disable?.until);
    const modelCooldowns = Object.entries(usage?.modelCooldowns ?? {}).flatMap(([modelId, entry]) =>
      (entry.reason === "subscription_limit" && entry.throttle
        ? [entry, entry.throttle]
        : [entry]
      ).flatMap((window) => {
        const until = window.until > now ? timestampMsToIsoString(window.until) : undefined;
        return until
          ? [
              {
                modelId,
                reason: window.reason,
                until,
                ...(window.reason === "subscription_limit" && window.source
                  ? { source: window.source }
                  : {}),
              },
            ]
          : [];
      }),
    );
    // The old JSON shape can describe one scoped subscription block, not a ledger.
    const modelBlocks = modelCooldowns.filter((entry) => entry.reason === "subscription_limit");
    const legacyModelBlock =
      !profileBlockedUntil && modelBlocks.length === 1 ? modelBlocks[0] : undefined;
    const blockedUntil = profileBlockedUntil ?? legacyModelBlock?.until;
    const blockedModel =
      legacyModelBlock?.modelId ??
      (usage?.blockedScope === "model" ? usage.blockedModel : undefined);
    const blockedReason = legacyModelBlock?.reason ?? usage?.blockedReason;
    const blockedSource = legacyModelBlock ? legacyModelBlock.source : usage?.blockedSource;
    const modelThrottles = modelCooldowns.filter((entry) => entry.reason === "rate_limit");
    const legacyThrottle =
      opts.json && !profileCooldownUntil && modelThrottles.length === 1
        ? modelThrottles[0]
        : undefined;
    const cooldownUntil = profileCooldownUntil ?? legacyThrottle?.until;
    const cooldownReason = legacyThrottle ? "rate_limit" : usage?.cooldownReason;
    const authReason = readActiveProfileAuthReason(usage, now);
    const billingUntil = Math.max(
      usage?.accountBillingUntil ?? 0,
      usage?.disabledReason === "billing" ? (usage.disabledUntil ?? 0) : 0,
    );
    const billingActive = isActiveUnusableWindow(billingUntil, now);
    const quotaOutlastsBilling =
      billingActive && usage?.blockedScope !== "model" && (usage?.blockedUntil ?? 0) > billingUntil;
    const recoveryReasons =
      authReason && billingActive
        ? ([authReason, "billing"] as const)
        : [
            disabledUntil
              ? disable?.reason
              : cooldownUntil
                ? cooldownReason
                : ("rate_limit" as const),
          ];
    const recoveryHint =
      disabledUntil || cooldownUntil || modelThrottles.length > 0
        ? recoveryReasons
            .map((reason) =>
              buildAuthProfileUnusableHint({
                kind: disabledUntil ? "disabled" : "cooldown",
                reason,
                provider: profile.provider,
                profileId,
              }),
            )
            .join(" ") +
          (quotaOutlastsBilling
            ? " Account quota must also reset before this profile can be used."
            : "")
        : undefined;
    summaries.push({
      id: profileId,
      provider: resolveProviderIdForAuth(profile.provider),
      type: profile.type,
      label: resolveAuthProfileDisplayLabel({ cfg, store, profileId }),
      ...(profile.email ? { email: profile.email } : {}),
      ...(profile.displayName ? { displayName: profile.displayName } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(blockedUntil
        ? {
            blockedUntil,
            ...(blockedReason ? { blockedReason } : {}),
            ...(blockedSource ? { blockedSource } : {}),
            blockedScope: blockedModel ? "model" : "profile",
            ...(blockedModel ? { blockedModel } : {}),
          }
        : {}),
      ...(cooldownUntil ? { cooldownUntil } : {}),
      ...(disabledUntil ? { disabledUntil } : {}),
      ...(modelCooldowns.length ? { modelCooldowns } : {}),
      ...(cooldownUntil && cooldownReason ? { cooldownReason } : {}),
      ...(profileCooldownUntil && usage?.cooldownClassification
        ? { cooldownClassification: usage.cooldownClassification }
        : {}),
      ...(disabledUntil && disable?.reason ? { disabledReason: disable.reason } : {}),
      ...(recoveryHint ? { recoveryHint } : {}),
    });
  }
  const profiles = summaries
    .filter((profile) => !provider || profile.provider === provider)
    .toSorted((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));

  if (opts.json) {
    writeRuntimeJson(runtime, {
      agentId,
      agentDir: shortenHomePath(agentDir),
      authStatePath: shortenHomePath(resolveAuthStatePathForDisplay(agentDir)),
      provider: provider || null,
      profiles,
    });
    return;
  }

  runtime.log(terminalText`Agent: ${agentId}`);
  runtime.log(
    terminalText`Auth state store: ${shortenHomePath(resolveAuthStatePathForDisplay(agentDir))}`,
  );
  if (provider) {
    runtime.log(terminalText`Provider: ${provider}`);
  }
  if (profiles.length === 0) {
    runtime.log("Profiles: (none)");
    return;
  }
  runtime.log("Profiles:");
  for (const profile of profiles) {
    const details = [`${profile.provider}/${profile.type}`];
    if (profile.expiresAt) {
      details.push(`expires ${profile.expiresAt}`);
    }
    if (profile.blockedUntil) {
      const reason = profile.blockedReason ? `:${profile.blockedReason}` : "";
      const source = profile.blockedSource ? ` via ${profile.blockedSource}` : "";
      const scope =
        profile.blockedScope === "model"
          ? ` for model${profile.blockedModel ? ` ${profile.blockedModel}` : ""}`
          : " for profile";
      details.push(`blocked${reason}${source}${scope} until ${profile.blockedUntil}`);
    }
    for (const entry of profile.modelCooldowns ?? []) {
      if (entry.reason === "subscription_limit") {
        if (profile.blockedModel !== entry.modelId) {
          const source = entry.source ? ` via ${entry.source}` : "";
          details.push(
            `blocked:subscription_limit${source} for model ${entry.modelId} until ${entry.until}`,
          );
        }
      } else {
        details.push(`cooldown:${entry.reason} for model ${entry.modelId} until ${entry.until}`);
      }
    }
    if (profile.cooldownUntil) {
      const diagnostic = profile.cooldownClassification ?? profile.cooldownReason;
      details.push(`cooldown${diagnostic ? `:${diagnostic}` : ""} until ${profile.cooldownUntil}`);
    }
    if (profile.disabledUntil) {
      details.push(
        `disabled${profile.disabledReason ? `:${profile.disabledReason}` : ""} until ${profile.disabledUntil}`,
      );
    }
    runtime.log(
      terminalText`- ${profile.label} [${details.join("; ")}]${profile.recoveryHint ? ` — ${profile.recoveryHint}` : ""}`,
    );
  }
}
