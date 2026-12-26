import { FlareLobbyError } from "@flarelobby/core";

export const WEBSOCKET_OPEN = 1;
const WEBSOCKET_CLOSED = 3;
const MAX_QUEUED_EVENTS = 100;

/** 開通前の終了と購読前の受信を、通常接続・Party 接続で同じ順序で扱う。 */
export abstract class SocketConnection<T> {
  private readonly openPromise: Promise<void>;
  private resolveOpen!: () => void;
  private rejectOpen!: (error: FlareLobbyError) => void;
  private readonly listeners = new Set<(value: T) => void>();
  private readonly closeListeners = new Set<(error: FlareLobbyError) => void>();
  private readonly queued: T[] = [];
  protected closedError: FlareLobbyError | undefined;

  constructor(
    protected readonly socket: WebSocket,
    private readonly onClosed: () => void,
  ) {
    this.openPromise = new Promise<void>((resolve, reject) => {
      this.resolveOpen = resolve;
      this.rejectOpen = reject;
    });
    socket.addEventListener("open", this.handleOpen);
    socket.addEventListener("message", this.handleMessage);
    socket.addEventListener("error", this.handleError);
    socket.addEventListener("close", this.handleClose);
    if (socket.readyState === WEBSOCKET_OPEN) queueMicrotask(this.handleOpen);
  }

  public get closed(): boolean {
    return (
      this.closedError !== undefined ||
      this.socket.readyState === WEBSOCKET_CLOSED
    );
  }

  public waitForOpen(signal?: AbortSignal): Promise<void> {
    return waitForOpen(this.openPromise, () => this.close(), signal);
  }

  private readonly handleOpen = () => this.resolveOpen();
  private readonly handleError = () =>
    this.terminate(new FlareLobbyError("CONNECTION_FAILED"));
  private readonly handleClose = (event: Event) =>
    this.terminate(errorForWebSocketCloseCode((event as CloseEvent).code));
  private readonly handleMessage = (event: Event) => {
    if (this.closedError) return;
    const data = (event as MessageEvent).data;
    if (typeof data !== "string")
      return this.terminate(new FlareLobbyError("INVALID_MESSAGE"));
    this.receive(data);
  };

  protected abstract receive(data: string): void;

  protected subscribe(listener: (value: T) => void): () => void {
    if (this.closedError) throw this.closedError;
    this.listeners.add(listener);
    for (const value of this.queued.splice(0)) this.publish(value);
    return () => {
      this.listeners.delete(listener);
    };
  }

  protected publish(value: T): void {
    if (this.closedError) return;
    if (this.listeners.size === 0) {
      this.queued.push(value);
      if (this.queued.length > MAX_QUEUED_EVENTS) this.queued.shift();
      return;
    }
    for (const listener of this.listeners) {
      try {
        listener(value);
      } catch {
        /* 購読者の例外で配信を止めない。 */
      }
    }
  }

  public onClose(listener: (error: FlareLobbyError) => void): () => void {
    if (this.closedError) {
      listener(this.closedError);
      return () => undefined;
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  public close(code?: number, reason?: string): void {
    this.terminate(new FlareLobbyError("CANCELLED"), code, reason);
  }

  protected terminate(
    error: FlareLobbyError,
    code?: number,
    reason?: string,
  ): void {
    if (this.closedError) return;
    this.closedError = error;
    this.socket.removeEventListener("open", this.handleOpen);
    this.socket.removeEventListener("message", this.handleMessage);
    this.socket.removeEventListener("error", this.handleError);
    this.socket.removeEventListener("close", this.handleClose);
    this.rejectOpen(error);
    this.queued.length = 0;
    this.listeners.clear();
    for (const listener of this.closeListeners) {
      try {
        listener(error);
      } catch {
        /* 切断通知の例外で後始末を止めない。 */
      }
    }
    this.closeListeners.clear();
    this.onClosed();
    if (this.socket.readyState !== WEBSOCKET_CLOSED) {
      try {
        this.socket.close(code, reason);
      } catch {
        // ブラウザが終了コード・理由を拒否しても実接続は残さない。
        try {
          this.socket.close();
        } catch {
          /* 既に切断済み。 */
        }
      }
    }
  }
}

function errorForWebSocketCloseCode(code: number): FlareLobbyError {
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

function waitForOpen(
  openPromise: Promise<void>,
  close: () => void,
  signal?: AbortSignal,
): Promise<void> {
  if (signal === undefined) {
    return openPromise;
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

    openPromise.then(
      () => settle(resolve),
      (error: FlareLobbyError) => settle(() => reject(error)),
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}
