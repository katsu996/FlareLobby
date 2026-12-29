import { FlareLobbyError, type FlareLobbyErrorCode } from "@flarelobby/core";
import type { RoomReconnectOptions } from "../custom-room.js";

const DEFAULT_RECONNECT_MAX_ATTEMPTS = 5;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 250;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;
const DEFAULT_RECONNECT_JITTER_RATIO = 0.2;

export function normalizeRoomReconnectOptions(
  options: RoomReconnectOptions | undefined,
  errorMessage: "default" | "detailed" = "default",
): Required<RoomReconnectOptions> {
  function invalidPayload(message: string): FlareLobbyError {
    return new FlareLobbyError(
      "INVALID_PAYLOAD",
      errorMessage === "detailed" ? { message } : undefined,
    );
  }

  function normalizeReconnectInteger(
    value: number | undefined,
    fallback: number,
    minimum: number,
  ): number {
    const normalized = value ?? fallback;
    if (
      !Number.isSafeInteger(normalized) ||
      normalized < minimum ||
      normalized > 2 ** 31 - 1
    ) {
      throw invalidPayload("再接続設定は安全な範囲の整数で指定してください。");
    }
    return normalized;
  }

  const maxAttempts = normalizeReconnectInteger(
    options?.maxAttempts,
    DEFAULT_RECONNECT_MAX_ATTEMPTS,
    0,
  );
  const baseDelayMs = normalizeReconnectInteger(
    options?.baseDelayMs,
    DEFAULT_RECONNECT_BASE_DELAY_MS,
    0,
  );
  const maxDelayMs = normalizeReconnectInteger(
    options?.maxDelayMs,
    Math.max(DEFAULT_RECONNECT_MAX_DELAY_MS, baseDelayMs),
    baseDelayMs,
  );
  const jitterRatio = options?.jitterRatio ?? DEFAULT_RECONNECT_JITTER_RATIO;

  if (
    typeof jitterRatio !== "number" ||
    !Number.isFinite(jitterRatio) ||
    jitterRatio < 0 ||
    jitterRatio > 1
  ) {
    throw invalidPayload("jitterRatio は 0 から 1 の範囲で指定してください。");
  }

  return {
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    jitterRatio,
  };
}

export function isRetryableReconnectError(code: FlareLobbyErrorCode): boolean {
  return code === "CONNECTION_FAILED" || code === "CANCELLED";
}

export function isCancelledError(error: unknown): boolean {
  return error instanceof FlareLobbyError && error.code === "CANCELLED";
}

export function normalizeClientError(error: unknown): FlareLobbyError {
  return error instanceof FlareLobbyError
    ? error
    : new FlareLobbyError("CONNECTION_FAILED");
}

export function reconnectDelay(
  options: Required<RoomReconnectOptions>,
  attempt: number,
): number {
  if (options.baseDelayMs === 0) return 0;
  const exponential = Math.min(
    options.maxDelayMs,
    options.baseDelayMs * 2 ** attempt,
  );
  const jitter =
    options.jitterRatio === 0
      ? 0
      : (Math.random() * 2 - 1) * options.jitterRatio;
  return Math.min(options.maxDelayMs, Math.round(exponential * (1 + jitter)));
}

/** Party とチケットは最後の sequence から購読を再開する。Room の再開トークン処理とは分ける。 */
export class EventReconnect {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private attempt = 0;
  constructor(
    private readonly options: Required<RoomReconnectOptions>,
    private readonly target: {
      stopped(): boolean;
      connect(): Promise<void>;
      status(value: "disconnected" | "reconnecting"): void;
      failed?(error: FlareLobbyError): void;
    },
  ) {}

  // 開通だけでは同じ壊れた履歴を再生し続けるため、新しい sequence を受け取って初めて戻す。
  progress(): void {
    this.attempt = 0;
  }

  cancel(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  schedule(error: FlareLobbyError): void {
    if (this.target.stopped() || this.timer !== undefined) return;
    if (
      !isRetryableReconnectError(error.code) ||
      this.attempt >= this.options.maxAttempts
    ) {
      this.target.status("disconnected");
      this.target.failed?.(error);
      return;
    }
    this.target.status("reconnecting");
    if (this.target.stopped()) return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        void this.retry();
      },
      reconnectDelay(this.options, this.attempt),
    );
  }

  private async retry(): Promise<void> {
    if (this.target.stopped()) return;
    this.attempt++;
    try {
      await this.target.connect();
    } catch (error) {
      this.schedule(normalizeClientError(error));
    }
  }
}
