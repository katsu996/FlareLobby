import { FlareLobbyError } from "@flarelobby/core";
import { normalizeClientError } from "./reconnect.js";

/** タイマーの overflow を防ぐためのタイムアウト上限です。 */
const MAX_TIMEOUT_MS = 2_147_483_647;

export function normalizeTimeoutOption(
  value: unknown,
): number | null | undefined {
  if (value === undefined || value === null) {
    return value;
  }

  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > MAX_TIMEOUT_MS
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message:
        "timeout は 1 以上 2147483647 以下の正の有限数、または null で指定してください。",
    });
  }

  return value;
}

export function normalizeTimeoutDefault(value: unknown): number | undefined {
  const normalized = normalizeTimeoutOption(value);
  return normalized === null || normalized === undefined
    ? undefined
    : normalized;
}

export function resolveTimeoutMs(
  operationTimeout: number | null | undefined,
  clientDefault: number | undefined,
): number | undefined {
  const effective =
    operationTimeout !== undefined ? operationTimeout : clientDefault;
  if (effective === undefined || effective === null) {
    return undefined;
  }
  return effective;
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new FlareLobbyError("CANCELLED");
  }
}

/** 期限の有無にかかわらずトークン取得中から中止を監視する。 */
export function openWithTimeout<T extends { close(): void }>(
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
  dispose: AbortSignal,
  open: (pending: { check(): void; track(connection: T): void }) => Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let connection: T | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const cleanup = (): void => {
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      dispose.removeEventListener("abort", cancel);
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      cleanup();
      connection?.close();
      reject(normalizeClientError(error));
    };
    const cancel = (): void => fail(new FlareLobbyError("CANCELLED"));
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => fail(new FlareLobbyError("TIMEOUT")), timeoutMs);
    }
    signal?.addEventListener("abort", cancel, { once: true });
    dispose.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted || dispose.aborted) return cancel();
    void open({
      check() {
        if (settled) throw new FlareLobbyError("CANCELLED");
        throwIfAborted(dispose);
        throwIfAborted(signal);
      },
      track(value) {
        // 差し替えた WebSocket がリスナー登録中に abort / dispose する場合もある。
        if (settled || dispose.aborted) value.close();
        else connection = value;
      },
    }).then((value) => {
      if (settled) return;
      cleanup();
      resolve(value);
    }, fail);
  });
}
