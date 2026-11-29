import { expect, it, vi } from "vitest";
import { captureCodexRateLimitCheckpoint, mergeCodexRateLimitsUpdate } from "./rate-limit-cache.js";
import { useRouterHarness } from "./turn-router.fixture.test-support.js";
import { readCodexTurnRateLimits } from "./usage-limit-error.js";

const createHarness = useRouterHarness();
const reserve = { limitId: "gpt-reserve", rateLimitReachedType: "rate_limit_reached" };

const billing = { limitId: "codex", rateLimitReachedType: "workspace_owner_credits_depleted" };

it.each([
  ["no peer", reserve],
  ["peer still active", reserve],
  ["peer already released", reserve],
  ["no peer", billing],
  ["peer still active", billing],
  ["peer already released", billing],
] as const)(
  "does not attach a competing turn's anonymous notice: %s, %j",
  async (peerState, rateLimits) => {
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
    if (peerState === "peer already released") {
      peer?.release();
    }
    harness.turn("error", {
      error: { message: "Usage limit exceeded", codexErrorInfo: "usageLimitExceeded" },
      willRetry: false,
    });
    await own.drain();
    expect(onNotification).toHaveBeenCalledOnce();
    expect(onNotification.mock.calls[0]?.[0].rateLimitsAtFailure).toEqual(
      peerState === "no peer" ? { rateLimits } : undefined,
    );
  },
);
