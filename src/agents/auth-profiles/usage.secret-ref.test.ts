import { expect, it } from "vitest";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { loadPersistedAuthProfileStore } from "./persisted.js";
import { upsertAuthProfileAsync } from "./profiles.js";
import type { AuthProfileCredential } from "./types.js";
import { markAuthProfileBlockedUntil } from "./usage.js";

it.each(["api_key", "token"] as const)(
  "reports quota for the saved %s reference but not a replacement reference",
  (type) =>
    withOpenClawTestState({ label: "auth-quota-secret-ref", scenario: "minimal" }, async () => {
      const profileId = "openai:referenced";
      const credential = (id: string): AuthProfileCredential => {
        const ref = { source: "env", provider: "default", id } as const;
        return type === "api_key"
          ? { type, provider: "openai", keyRef: ref }
          : { type, provider: "openai", tokenRef: ref };
      };
      const save = (saved: AuthProfileCredential) =>
        upsertAuthProfileAsync({ profileId, credential: saved });
      const original = credential("OLD_FIXTURE_REF");
      await save(original);
      const value = "resolved-fixture-value";
      const runtime = {
        version: 1,
        profiles: {
          [profileId]:
            original.type === "api_key"
              ? { ...original, key: value }
              : { ...original, token: value },
        },
      };
      const report = (blockedUntil: number) =>
        markAuthProfileBlockedUntil({
          store: runtime,
          profileId,
          source: "codex_rate_limits",
          blockedUntil,
        });
      const read = () => loadPersistedAuthProfileStore();
      const deadline = Date.now() + 120_000;
      expect(read()?.profiles[profileId]).toEqual(original);
      await report(deadline);
      expect(read()?.usageStats?.[profileId]?.blockedUntil).toBe(deadline);

      const replacement = credential("NEW_FIXTURE_REF");
      await save(replacement);
      const before = read();
      expect(before?.profiles[profileId]).toEqual(replacement);
      await report(deadline + 120_000);
      expect(read()?.usageStats?.[profileId]).toEqual(before?.usageStats?.[profileId]);
    }),
);
