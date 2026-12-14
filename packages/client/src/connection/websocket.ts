import {
  decodeServerMessage,
  encodeProtocolMessage,
  FlareLobbyError,
  PROTOCOL_VERSION,
} from "@flarelobby/core";
import type {
  ClientCommandEnvelope,
  JsonValue,
  ProtocolEventType,
  RequestId,
  ServerEventEnvelope,
  ServerMessage,
} from "@flarelobby/core";
import type {
  ClientCommandOptions,
  ClientEventListener,
  FlareLobbyWebSocketConnection,
} from "../client.js";
import {
  WEBSOCKET_OPEN,
  WEBSOCKET_CLOSED,
  isNonEmptyString,
  errorForWebSocketCloseCode,
  waitForOpen,
} from "./socket.js";
import {
  normalizeTimeoutOption,
  resolveTimeoutMs,
  throwIfAborted,
} from "./timeout.js";

/** リスナー未登録時に保持するイベント上限です。超過分は古いものから破棄します。 */
const MAX_QUEUED_EVENTS = 100;

interface PendingCommand {
  readonly resolve: (value: JsonValue) => void;
  readonly reject: (error: FlareLobbyError) => void;
  readonly signal: AbortSignal | undefined;
  readonly abortListener: (() => void) | undefined;
  readonly timeoutId: ReturnType<typeof setTimeout> | undefined;
}

export class FlareLobbyWebSocketConnectionImpl implements FlareLobbyWebSocketConnection {
  private readonly socket: WebSocket;
  private readonly requestIdFactory: () => RequestId;
  private readonly knownEventTypes: readonly ProtocolEventType[] | undefined;
  private readonly onClosed: () => void;
  private readonly commandTimeoutMs: number | undefined;
  private readonly pending = new Map<RequestId, PendingCommand>();
  private readonly eventListeners = new Set<ClientEventListener>();
  private readonly closeListeners = new Set<(error: FlareLobbyError) => void>();
  private readonly queuedEvents: ServerEventEnvelope[] = [];
  private readonly openPromise: Promise<void>;
  private resolveOpen!: () => void;
  private rejectOpen!: (error: FlareLobbyError) => void;
  private opened = false;
  private closedState = false;
  private closedByClient = false;
  private closedError: FlareLobbyError | undefined;

  private readonly handleOpen = (): void => {
    /* v8 ignore next -- 終了時に購読解除するため、終了後の通知は届かない防御です。 */
    if (this.closedState) {
      return;
    }

    this.opened = true;
    this.resolveOpen();
  };

  private readonly handleMessage = (event: Event): void => {
    /* v8 ignore next -- 終了時に購読解除するため、終了後の通知は届かない防御です。 */
    if (this.closedState) {
      return;
    }

    const data = (event as MessageEvent).data;
    if (typeof data !== "string") {
      this.terminate(new FlareLobbyError("INVALID_MESSAGE"), 1002);
      return;
    }

    const decoded =
      this.knownEventTypes === undefined
        ? decodeServerMessage(data)
        : decodeServerMessage(data, {
            knownEventTypes: this.knownEventTypes,
          });

    if (!decoded.ok) {
      this.terminate(decoded.error, 1002);
      return;
    }

    this.handleServerMessage(decoded.value);
  };

  private readonly handleError = (): void => {
    this.terminate(new FlareLobbyError("CONNECTION_FAILED"));
  };

  private readonly handleClose = (event: Event): void => {
    /* v8 ignore next -- 終了時に購読解除するため、終了後の通知は届かない防御です。 */
    if (this.closedState) {
      return;
    }

    this.terminate(
      this.closedByClient
        ? new FlareLobbyError("CANCELLED")
        : errorForWebSocketCloseCode((event as CloseEvent).code),
    );
  };

  public constructor(
    socket: WebSocket,
    requestIdFactory: () => RequestId,
    knownEventTypes: readonly ProtocolEventType[] | undefined,
    onClosed: () => void,
    commandTimeoutMs?: number | null,
  ) {
    this.socket = socket;
    this.requestIdFactory = requestIdFactory;
    this.knownEventTypes = knownEventTypes;
    this.onClosed = onClosed;
    this.commandTimeoutMs =
      commandTimeoutMs === null || commandTimeoutMs === undefined
        ? undefined
        : commandTimeoutMs;
    this.openPromise = new Promise<void>((resolve, reject) => {
      this.resolveOpen = resolve;
      this.rejectOpen = reject;
    });

    this.socket.addEventListener("open", this.handleOpen);
    this.socket.addEventListener("message", this.handleMessage);
    this.socket.addEventListener("error", this.handleError);
    this.socket.addEventListener("close", this.handleClose);

    if (this.socket.readyState === WEBSOCKET_OPEN) {
      queueMicrotask(this.handleOpen);
    }
  }

  public get closed(): boolean {
    return this.closedState || this.socket.readyState === WEBSOCKET_CLOSED;
  }

  public waitForOpen(signal?: AbortSignal): Promise<void> {
    return waitForOpen(this.openPromise, () => this.close(), signal);
  }

  public async send<TResponse = JsonValue>(
    command: string,
    payload: JsonValue,
    options: ClientCommandOptions = {},
  ): Promise<TResponse> {
    if (this.closedState || this.socket.readyState !== WEBSOCKET_OPEN) {
      throw this.closedError ?? new FlareLobbyError("CONNECTION_FAILED");
    }

    if (!isNonEmptyString(command)) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "command は空でない文字列で指定してください。",
      });
    }

    throwIfAborted(options.signal);
    const operationTimeout = normalizeTimeoutOption(options.timeoutMs);
    const timeoutMs = resolveTimeoutMs(operationTimeout, this.commandTimeoutMs);

    const requestId = this.createRequestId(options.requestId);
    const message: ClientCommandEnvelope = {
      protocolVersion: PROTOCOL_VERSION,
      kind: "command",
      requestId,
      command,
      payload,
    };
    const encoded = encodeProtocolMessage(message);

    if (!encoded.ok) {
      throw encoded.error;
    }

    if (timeoutMs === undefined) {
      return new Promise<TResponse>((resolve, reject) => {
        let settled = false;
        const abortListener =
          options.signal === undefined
            ? undefined
            : (): void => {
                /* v8 ignore next -- 確定時に購読解除するため、確定後の通知は届かない防御です。 */
                if (settled) {
                  return;
                }
                settled = true;
                this.removePending(requestId);
                reject(new FlareLobbyError("CANCELLED", { requestId }));
              };

        const resolvePending = (value: JsonValue): void => {
          /* v8 ignore next -- 確定時に登録削除するため、二重解決は起きない防御です。 */
          if (settled) {
            return;
          }
          settled = true;
          this.removePending(requestId);
          resolve(value as TResponse);
        };
        const rejectPending = (error: FlareLobbyError): void => {
          /* v8 ignore next -- 確定時に登録削除するため、二重解決は起きない防御です。 */
          if (settled) {
            return;
          }
          settled = true;
          this.removePending(requestId);
          reject(error);
        };

        this.pending.set(requestId, {
          resolve: resolvePending,
          reject: rejectPending,
          signal: options.signal,
          abortListener,
          timeoutId: undefined,
        });

        if (options.signal !== undefined && abortListener !== undefined) {
          options.signal.addEventListener("abort", abortListener, {
            once: true,
          });
          /* v8 ignore next -- 送信前に中止を確認済みのため、登録直後の中止済みは起きない防御です。 */
          if (options.signal.aborted) {
            abortListener();
            return;
          }
        }

        try {
          this.socket.send(encoded.value);
        } catch {
          rejectPending(
            new FlareLobbyError("CONNECTION_FAILED", { requestId }),
          );
        }
      });
    }

    return new Promise<TResponse>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanupTimer = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
      const abortListener =
        options.signal === undefined
          ? undefined
          : (): void => {
              /* v8 ignore next -- 確定時に購読解除するため、確定後の通知は届かない防御です。 */
              if (settled) {
                return;
              }
              settled = true;
              cleanupTimer();
              this.removePending(requestId);
              reject(new FlareLobbyError("CANCELLED", { requestId }));
            };
      const timeoutListener = (): void => {
        /* v8 ignore next -- 期限切れで登録削除するため、確定後の発火は起きない防御です。 */
        if (settled) {
          return;
        }
        settled = true;
        // 期限切れで pending 登録を削除するが、他の command が使う接続は閉じない。
        this.removePending(requestId);
        reject(new FlareLobbyError("TIMEOUT", { requestId }));
      };

      const resolvePending = (value: JsonValue): void => {
        /* v8 ignore next -- 確定時に登録削除するため、二重解決は起きない防御です。 */
        if (settled) {
          return;
        }
        settled = true;
        cleanupTimer();
        this.removePending(requestId);
        resolve(value as TResponse);
      };
      const rejectPending = (error: FlareLobbyError): void => {
        /* v8 ignore next -- 確定時に登録削除するため、二重解決は起きない防御です。 */
        if (settled) {
          return;
        }
        settled = true;
        cleanupTimer();
        this.removePending(requestId);
        reject(error);
      };

      timer = setTimeout(timeoutListener, timeoutMs);
      this.pending.set(requestId, {
        resolve: resolvePending,
        reject: rejectPending,
        signal: options.signal,
        abortListener,
        timeoutId: timer,
      });

      if (options.signal !== undefined && abortListener !== undefined) {
        options.signal.addEventListener("abort", abortListener, {
          once: true,
        });
        /* v8 ignore next -- 送信前に中止を確認済みのため、登録直後の中止済みは起きない防御です。 */
        if (options.signal.aborted) {
          abortListener();
          return;
        }
      }

      try {
        this.socket.send(encoded.value);
      } catch {
        rejectPending(new FlareLobbyError("CONNECTION_FAILED", { requestId }));
      }
    });
  }

  public onEvent(listener: ClientEventListener): () => void {
    if (this.closedState) {
      throw this.closedError ?? new FlareLobbyError("CANCELLED");
    }

    this.eventListeners.add(listener);
    if (this.queuedEvents.length > 0) {
      const queuedEvents = this.queuedEvents.splice(0);
      for (const event of queuedEvents) {
        this.notifyEventListeners(event);
      }
    }
    return (): void => {
      this.eventListeners.delete(listener);
    };
  }

  public onClose(listener: (error: FlareLobbyError) => void): () => void {
    if (this.closedState) {
      listener(this.closedError ?? new FlareLobbyError("CONNECTION_FAILED"));
      return (): void => undefined;
    }

    this.closeListeners.add(listener);
    return (): void => {
      this.closeListeners.delete(listener);
    };
  }

  public close(code?: number, reason?: string): void {
    if (this.closedState) {
      return;
    }

    this.closedByClient = true;
    this.terminate(new FlareLobbyError("CANCELLED"), code, reason);
  }

  private createRequestId(requestId: RequestId | undefined): RequestId {
    const value = requestId ?? this.requestIdFactory();
    if (!isNonEmptyString(value)) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "requestId は空でない文字列で指定してください。",
      });
    }
    return value;
  }

  private handleServerMessage(message: ServerMessage): void {
    if (message.kind === "event") {
      if (this.eventListeners.size === 0) {
        this.queuedEvents.push(message);
        if (this.queuedEvents.length > MAX_QUEUED_EVENTS) {
          this.queuedEvents.shift();
        }
        return;
      }

      this.notifyEventListeners(message);
      return;
    }

    if (message.kind === "failure") {
      if (message.requestId === null) {
        this.terminate(FlareLobbyError.fromPayload(message.error), 1002);
        return;
      }

      this.pending
        .get(message.requestId)
        ?.reject(FlareLobbyError.fromPayload(message.error, message.requestId));
      return;
    }

    this.pending.get(message.requestId)?.resolve(message.payload);
  }

  private notifyEventListeners(message: ServerEventEnvelope): void {
    for (const listener of this.eventListeners) {
      try {
        listener(message);
      } catch {
        // 利用者の listener 例外で通信路を壊さないようにします。
      }
    }
  }

  private removePending(requestId: RequestId): void {
    const pending = this.pending.get(requestId);
    /* v8 ignore next -- 登録削除は確定時に一度だけ行うため、未登録の削除は起きない防御です。 */
    if (pending === undefined) {
      return;
    }

    if (pending.signal !== undefined && pending.abortListener !== undefined) {
      pending.signal.removeEventListener("abort", pending.abortListener);
    }
    if (pending.timeoutId !== undefined) {
      clearTimeout(pending.timeoutId);
    }
    this.pending.delete(requestId);
  }

  private terminate(
    error: FlareLobbyError,
    closeCode?: number,
    closeReason?: string,
  ): void {
    /* v8 ignore next -- 終了処理は単発で直列化されるため、二重終了は起きない防御です。 */
    if (this.closedState) {
      return;
    }

    this.closedState = true;
    this.closedError = error;
    this.socket.removeEventListener("open", this.handleOpen);
    this.socket.removeEventListener("message", this.handleMessage);
    this.socket.removeEventListener("error", this.handleError);
    this.socket.removeEventListener("close", this.handleClose);

    if (!this.opened) {
      this.rejectOpen(error);
    }

    const pendings = [...this.pending.values()];
    for (const pending of pendings) {
      try {
        pending.reject(error);
      } catch {
        // 利用者の reject 例外で後始末を止めないようにします。
      }
    }
    this.pending.clear();
    this.queuedEvents.length = 0;

    for (const listener of this.closeListeners) {
      try {
        listener(error);
      } catch {
        // 切断通知の利用者例外で後始末を止めないようにします。
      }
    }
    this.closeListeners.clear();
    this.eventListeners.clear();
    this.onClosed();

    if (this.socket.readyState !== WEBSOCKET_CLOSED) {
      try {
        this.socket.close(closeCode, closeReason);
      } catch {
        // すでに閉じた WebSocket の例外は公開しません。
      }
    }
  }
}
