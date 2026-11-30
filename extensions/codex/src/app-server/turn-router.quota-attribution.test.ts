import { expect, it, vi } from "vitest";
import { captureCodexRateLimitCheckpoint, mergeCodexRateLimitsUpdate } from "./rate-limit-cache.js";
import { useRouterHarness } from "./turn-router.fixture.test-support.js";
import {
  markCodexAuthProfileBlockedFromRateLimits,
  readCodexTurnRateLimits,
  refreshCodexUsageLimitPromptError,
  resolveCodexPromptError,
} from "./usage-limit-error.js";

const createHarness = useRouterHarness();
const reserve = { limitId: "gpt-reserve", rateLimitReachedType: "rate_limit_reached" };

const billing = { limitId: "codex", rateLimitReachedType: "workspace_owner_credits_depleted" };

it.each([undefined, "rate_limit_reached"])(
  "settles named direct credit evidence without changing the original code %s",
  async (nativeCode) => {
    const harness = createHarness();
    const checkpoint = captureCodexRateLimitCheckpoint();
    const promptError = resolveCodexPromptError(
      {
        message: "Usage limit exceeded",
        codexErrorInfo: "usageLimitExceeded",
        rateLimits: nativeCode && { rateLimits: { ...billing, rateLimitReachedType: nativeCode } },
      },
      { model: "chat" },
    );
    vi.spyOn(harness.client, "request").mockResolvedValueOnce({
      rateLimits: { limitId: "codex" },
      rateLimitsByLimitId: {
        premium: {
          ...billing,
          limitId: "premium",
          primary: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1_000) + 300 },
        },
      },
    });
    const failure = await refreshCodexUsageLimitPromptError({
      client: harness.client,
      promptError,
      checkpoint,
    });
    if (!failure) {
      throw new Error("Expected settled usage-limit evidence");
    }
    expect(failure.promptError.code).toBe(nativeCode);
    const settle = vi.fn();
    await markCodexAuthProfileBlockedFromRateLimits({ settle, failure });
    expect(settle).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        quota: undefined,
        billing: expect.objectContaining({ state: "depleted" }),
      }),
    );
  },
);

it.each([
  ["no peer", reserve],
  ["peer still active", reserve],
  ["peer already released", reserve],
  ["no peer", billing],
  ["peer still active", billing],
  ["peer already released", billing],
  ["no peer", { ...billing, limitId: "premium" }],
  ["peer still active", { ...billing, limitId: "premium" }],
  ["no peer", { ...billing, limitId: "premium" }, "premium", false],
  ["no peer", { ...billing, limitId: "premium" }, "starter", true],
  ["no peer", { ...billing, limitId: "premium" }, "starter", true, "starter"],
  ["no peer", { ...billing, limitId: "premium" }, "codex", true, "codex"],
  ["no peer", { ...billing, limitId: "premium" }, "premium", true, undefined, true],
] as const)(
  "scopes anonymous refusal evidence: %s, %j, update=%s, retained=%s, second refusal=%s, meter only=%s",
  async (
    peerState,
    rateLimits,
    clearedBucket?: "premium" | "starter" | "codex",
    retained = true,
    secondBucket?: "starter" | "codex",
    meterOnly?: true,
  ) => {
    const harness = createHarness();
    const onNotification = vi.fn();
    const own = harness.router.reserveThread({
      threadId: "thread-1",
      onNotification,
      readFailureRateLimits: () =>
        readCodexTurnRateLimits(harness.client, checkpoint, own.overlappedNativeTurn),
    });
    own.armTurn();
    const checkpoint = captureCodexRateLimitCheckpoint();
    await own.bindTurn("turn-1");
    const peer =
      peerState === "no peer"
        ? undefined
        : harness.router.reserveThread({ threadId: "thread-2", onNotification: vi.fn() });
    peer?.armTurn();
    mergeCodexRateLimitsUpdate(harness.client, { rateLimits });
    if (secondBucket) {
      mergeCodexRateLimitsUpdate(harness.client, {
        rateLimits: { ...billing, limitId: secondBucket },
      });
    }
    if (clearedBucket) {
      mergeCodexRateLimitsUpdate(harness.client, {
        rateLimits: {
          limitId: clearedBucket,
          rateLimitReachedType: null,
          credits: meterOnly ? null : { hasCredits: true },
        },
      });
    }
    if (peerState === "peer already released") {
      peer?.release();
    }
    harness.turn("error", {
      error: { message: "Usage limit exceeded", codexErrorInfo: "usageLimitExceeded" },
      willRetry: false,
    });
    await own.drain();
    expect(onNotification).toHaveBeenCalledOnce();
    expect(onNotification.mock.calls[0]?.[0].rateLimitsAtFailure?.rateLimits).toEqual(
      peerState === "no peer" && retained ? { rateLimits } : undefined,
    );
  },
);

it("keeps streamed billing refusal order when recovery precedes the old turn's read", async () => {
  const now = 1_900_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const harness = createHarness();
  const onNotification = vi.fn();
  const own = harness.reserve({
    onNotification,
    readFailureRateLimits: () => readCodexTurnRateLimits(harness.client, checkpoint),
  });
  own.armTurn();
  const checkpoint = captureCodexRateLimitCheckpoint();
  await own.bindTurn("turn-1");
  const cause = { message: "Usage limit exceeded", codexErrorInfo: "usageLimitExceeded" };
  const premium = { ...billing, limitId: "premium" };
  mergeCodexRateLimitsUpdate(harness.client, { rateLimits: premium });
  harness.turn("error", { error: cause, willRetry: false });
  await own.drain();

  // Another turn clears this bucket before the failed turn finishes projection.
  clock.mockReturnValue(now + 1);
  vi.spyOn(harness.client, "request")
    .mockResolvedValueOnce({
      rateLimitsByLimitId: {
        premium: { ...premium, rateLimitReachedType: null, credits: { hasCredits: true } },
      },
    })
    .mockResolvedValueOnce({ ordinaryUsageAllowed: true });
  const recovery = await refreshCodexUsageLimitPromptError({
    client: harness.client,
    promptError: resolveCodexPromptError(cause, { model: "chat" }),
  });
  expect(recovery?.accountBilling?.clearedScopes).toEqual(["premium"]);

  clock.mockReturnValue(now + 2);
  const promptError = resolveCodexPromptError(
    { ...cause, rateLimitsAtFailure: onNotification.mock.calls[0]?.[0].rateLimitsAtFailure },
    { model: "chat" },
  );
  const failure = await refreshCodexUsageLimitPromptError({ client: harness.client, promptError });
  if (!failure) {
    throw new Error("Expected settled usage-limit evidence");
  }
  expect(failure.promptError.code).toBe(premium.rateLimitReachedType);
  const settle = vi.fn();
  await markCodexAuthProfileBlockedFromRateLimits({ failure, settle });
  expect(settle).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      billingRefusalScope: "premium",
      billingRefusalObservation: expect.objectContaining({ observedAt: now }),
      billing: expect.objectContaining({ observedAt: now + 2, clearedScopes: ["codex"] }),
    }),
  );
});

it.each([
  [false, false],
  [true, false],
  [true, true],
])(
  "settles streamed Reserve with late peer=%s and a direct Reserve reply=%s",
  async (latePeer, directReserve) => {
    const now = 1_900_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const harness = createHarness();
    const checkpoint = captureCodexRateLimitCheckpoint();
    const onNotification = vi.fn();
    const own = harness.reserve({
      onNotification,
      readFailureRateLimits: () =>
        readCodexTurnRateLimits(harness.client, checkpoint, own.overlappedNativeTurn),
    });
    own.armTurn();
    await own.bindTurn("turn-1");
    const expires = now / 1_000 + 2;
    mergeCodexRateLimitsUpdate(harness.client, {
      rateLimits: { ...reserve, primary: { usedPercent: 100, resetsAt: expires } },
    });
    const cause = { message: "Usage limit exceeded", codexErrorInfo: "usageLimitExceeded" };
    harness.turn("turn/completed", {
      turn: { id: "turn-1", status: "failed", items: [], error: cause },
    });
    await own.drain();
    const promptError = resolveCodexPromptError(
      { ...cause, rateLimitsAtFailure: onNotification.mock.calls[0]?.[0].rateLimitsAtFailure },
      { model: "chat" },
    );
    const ordinary = {
      limitId: "codex",
      primary: { usedPercent: 100, resetsAt: now / 1_000 + 300 },
      secondary: { usedPercent: 25 },
    };
    vi.spyOn(harness.client, "request").mockImplementationOnce(async () => {
      const peer = latePeer ? harness.router.reserveThread({ threadId: "thread-2" }) : undefined;
      peer?.armTurn();
      mergeCodexRateLimitsUpdate(harness.client, {
        rateLimits: {
          limitId: "gpt-reserve",
          primary: { usedPercent: 20 },
          secondary: { usedPercent: 25 },
        },
      });
      peer?.release();
      return directReserve
        ? {
            rateLimits: ordinary,
            rateLimitsByLimitId: {
              codex: ordinary,
              "gpt-reserve": {
                primary: { usedPercent: 100, resetsAt: now / 1_000 + 1 },
                secondary: { usedPercent: 25 },
              },
            },
          }
        : { rateLimits: ordinary };
    });
    const settled = await refreshCodexUsageLimitPromptError({
      client: harness.client,
      promptError,
      checkpoint,
      turnRoute: own,
    });
    expect(settled?.promptError).toMatchObject({ status: 429, code: reserve.rateLimitReachedType });
    expect(settled?.rateLimitsForProfile?.value).toMatchObject({ rateLimits: ordinary });
    expect(settled?.reserveRefusal).toBe(latePeer ? "blocked" : "recovered");
    expect(settled?.message).toContain(
      directReserve ? "1 seconds" : latePeer ? "2 seconds" : "Reserve has recovered",
    );
    expect(settled?.reserveRetry?.retryAt).toBe(
      now + (directReserve ? 1_000 : latePeer ? 2_000 : 0),
    );
  },
);
