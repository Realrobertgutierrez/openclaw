import { expect, it } from "vitest";
import { coerceToFailoverError } from "./failover-error.js";
import { recordNativeRateLimitFailure } from "./harness/errors.js";

it("classifies independently confirmed native account billing without assigning a turn code", () => {
  const promptError = Object.assign(new Error("Rate limit reached. Please try again in 1s."), {
    status: 429,
  });
  expect(coerceToFailoverError(promptError)?.reason).toBe("rate_limit");

  recordNativeRateLimitFailure(promptError, { kind: "account", reason: "billing" });

  const failure = coerceToFailoverError(promptError);
  expect(failure).toMatchObject({ reason: "billing", status: 429, cause: promptError });
  expect(failure?.code).toBeUndefined();
  expect(promptError).not.toHaveProperty("code");
});

it("keeps the typed turn code but classifies a confirmed billing refusal", () => {
  const promptError = Object.assign(new Error("Rate limit reached. Please try again in 1s."), {
    status: 429,
    code: "rate_limit_reached",
  });
  expect(coerceToFailoverError(promptError)?.reason).toBe("rate_limit");

  recordNativeRateLimitFailure(promptError, { kind: "account", reason: "billing" });

  expect(coerceToFailoverError(promptError)).toMatchObject({
    reason: "billing",
    code: "rate_limit_reached",
    cause: promptError,
  });
});
