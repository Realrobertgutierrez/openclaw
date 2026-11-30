import type {
  CodexPreparedServerNotification,
  CodexTurnFailureRateLimits,
  JsonValue,
  RpcRequest,
} from "./protocol.js";
export type CodexAppServerServerRequest = Required<Pick<RpcRequest, "id" | "method">> &
  Pick<RpcRequest, "params">;
export type CodexThreadRouteScope = {
  threadId: string;
  turnId?: string;
};
export type CodexThreadRequestHandler = (
  request: CodexAppServerServerRequest,
  scope: CodexThreadRouteScope,
  signal: AbortSignal,
  setExecutionTimeoutMs?: (timeoutMs: number | null) => void,
) => Promise<JsonValue | undefined> | JsonValue | undefined;

export type CodexThreadNotificationHandler = (
  notification: CodexPreparedServerNotification,
  scope: CodexThreadRouteScope,
) => Promise<void> | void;
type CodexThreadNotificationReceivedHandler = (
  notification: CodexPreparedServerNotification,
  scope: CodexThreadRouteScope,
  receivedAtMs: number,
) => void;
export type CodexThreadRouteHandlers = {
  onNotificationReceived?: CodexThreadNotificationReceivedHandler;
  onNotification?: CodexThreadNotificationHandler;
  onRequest?: CodexThreadRequestHandler;
  readFailureRateLimits?: () => CodexTurnFailureRateLimits | undefined;
};

export type CodexThreadRouteReservation = {
  readonly threadId: string;
  readonly signal: AbortSignal;
  readonly observedNativeTurnId?: string;
  readonly completed: boolean;
  readonly overlappedNativeTurn: boolean;
  activate: (handlers: CodexThreadRouteHandlers) => Promise<void>;
  armTurn: () => void;
  bindTurn: (
    turnId: string,
    options?: { completed?: boolean; beforeNotifications?: Promise<void> },
  ) => Promise<void>;
  cancelTurn: () => Promise<void>;
  drain: () => Promise<void>;
  release: () => void;
};
