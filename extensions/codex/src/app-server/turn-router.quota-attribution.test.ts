import { expect, it, vi } from "vitest";
import { captureCodexRateLimitCheckpoint, mergeCodexRateLimitsUpdate } from "./rate-limit-cache.js";
import { useRouterHarness } from "./turn-router.fixture.test-support.js";
import { readCodexTurnRateLimits } from "./usage-limit-error.js";

const createHarness = useRouterHarness();
const reserve = { limitId: "gpt-reserve", rateLimitReachedType: "rate_limit_reached" };

it.each(["no peer", "peer still active", "peer already released"] as const)(
  "does not attach an anonymous Reserve refusal to a competing turn: %s",
  async (peerState) => {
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
    if (peerState !== "no peer") {
      const peer = harness.router.reserveThread({ threadId: "thread-2", onNotification: vi.fn() });
      peer.armTurn();
      mergeCodexRateLimitsUpdate(harness.client, { rateLimits: reserve });
      if (peerState === "peer already released") {
        peer.release();
      }
    } else {
      mergeCodexRateLimitsUpdate(harness.client, { rateLimits: reserve });
    }
    harness.turn("error", {
      error: { message: "Usage limit exceeded", codexErrorInfo: "usageLimitExceeded" },
      willRetry: false,
    });
    await own.drain();
    expect(onNotification).toHaveBeenCalledOnce();
    expect(onNotification.mock.calls[0]?.[0].rateLimitsAtFailure).toEqual(
      peerState === "no peer" ? { rateLimits: reserve } : undefined,
    );
  },
);
