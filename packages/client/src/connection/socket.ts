import { FlareLobbyError } from "@flarelobby/core";

export const WEBSOCKET_OPEN = 1;
export const WEBSOCKET_CLOSED = 3;
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function errorForWebSocketCloseCode(code: number): FlareLobbyError {
  switch (code) {
    case 4001:
    case 4401:
      return new FlareLobbyError("UNAUTHENTICATED");
    case 1008:
    case 4003:
    case 4403:
      return new FlareLobbyError("FORBIDDEN");
    case 4009:
    case 4409:
      return new FlareLobbyError("CONFLICT");
    case 4410:
      return new FlareLobbyError("ROOM_FINISHED");
    default:
      return new FlareLobbyError("CONNECTION_FAILED");
  }
}

export function waitForOpen(
  openPromise: Promise<void>,
  close: () => void,
  signal?: AbortSignal,
): Promise<void> {
  if (signal === undefined) {
    return openPromise;
  }

  if (signal.aborted) {
    close();
    return Promise.reject(new FlareLobbyError("CANCELLED"));
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      signal.removeEventListener("abort", onAbort);
    };
    const settle = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      callback();
    };
    const onAbort = (): void => {
      close();
      settle(() => reject(new FlareLobbyError("CANCELLED")));
    };

    signal.addEventListener("abort", onAbort, { once: true });
    openPromise.then(
      () => settle(resolve),
      (error: FlareLobbyError) => settle(() => reject(error)),
    );
  });
}
