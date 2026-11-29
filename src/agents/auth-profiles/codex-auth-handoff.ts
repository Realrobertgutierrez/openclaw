import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { LruCache } from "../../infra/lru-cache.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { OAuthCredential } from "./types.js";

/** Secret-free receipt for the OAuth generation accepted by the physical app server. */
export type CodexAuthHandoff = Readonly<{
  accessFingerprint: string;
  chatgptAccountId: string;
}>;

// Successful OAuth owner writes only. Keep no bearer material and never infer
// lineage from account identity or from a token merely read from the store.
const MAX_RECENT_ROTATIONS = 128;
const rotations = resolveGlobalSingleton(
  Symbol.for("openclaw.authProfiles.codexOAuthRotations"),
  () => new LruCache<string>(MAX_RECENT_ROTATIONS),
  (cache) => cache.clear(),
  "shared-state",
);

export function rememberCodexOAuthRotation(
  databasePath: string,
  profileId: string,
  previous: OAuthCredential,
  next: OAuthCredential,
): void {
  if (next.provider !== "openai") {
    return;
  }
  const from = fingerprintCodexAuthAccess(previous.access.trim());
  const to = fingerprintCodexAuthAccess(next.access.trim());
  if (from !== to) {
    rotations.set(JSON.stringify([databasePath, profileId, to]), from);
  }
}

export function isCodexOAuthRotationOf(
  databasePath: string,
  profileId: string,
  selectedAccess: string,
  persistedAccess: string,
): boolean {
  let current: string | undefined = persistedAccess;
  for (let depth = 0; current !== undefined && depth <= MAX_RECENT_ROTATIONS; depth++) {
    if (current === selectedAccess) {
      return true;
    }
    current = rotations.get(JSON.stringify([databasePath, profileId, current]));
  }
  return false;
}

export function fingerprintCodexAuthAccess(accessToken: string): string {
  const hash = sha256Hex(`openclaw:codex:app-server-auth-profile-token:v1\0${accessToken}`);
  return `token:sha256:${hash}`;
}
