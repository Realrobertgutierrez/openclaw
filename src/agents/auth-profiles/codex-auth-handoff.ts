import { sha256Hex } from "@openclaw/normalization-core/node-crypto";

/** Secret-free receipt for the OAuth generation accepted by the physical app server. */
export type CodexAuthHandoff = Readonly<{
  accessFingerprint: string;
  chatgptAccountId: string;
  /** Startup generation connected to this token by owner-verified rotations. */
  settlementFromAccessFingerprint?: string;
}>;

export function fingerprintCodexAuthAccess(accessToken: string): string {
  const hash = sha256Hex(`openclaw:codex:app-server-auth-profile-token:v1\0${accessToken}`);
  return `token:sha256:${hash}`;
}
