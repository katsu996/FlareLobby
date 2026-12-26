import { isNonEmptyString } from "../internal.js";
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
} from "@flarelobby/core";
import type {
  ClientCommandOptions,
  ClientEventListener,
  FlareLobbyWebSocketConnection,
} from "../client.js";
import { SocketConnection, WEBSOCKET_OPEN } from "./socket.js";
import {
  normalizeTimeoutOption,
  resolveTimeoutMs,
  throwIfAborted,
} from "./timeout.js";

interface PendingCommand {
  readonly resolve: (value: JsonValue) => void;
  readonly reject: (error: FlareLobbyError) => void;
}

export class FlareLobbyWebSocketConnectionImpl
  extends SocketConnection<ServerEventEnvelope>
  implements FlareLobbyWebSocketConnection
{
  private readonly pending = new Map<RequestId, PendingCommand>();
  private readonly commandTimeoutMs: number | undefined;

  public constructor(
    socket: WebSocket,
    private readonly requestIdFactory: () => RequestId,
    private readonly knownEventTypes: readonly ProtocolEventType[] | undefined,
    onClosed: () => void,
    commandTimeoutMs?: number | null,
  ) {
    super(socket, onClosed);
    this.commandTimeoutMs = commandTimeoutMs ?? undefined;
    this.onClose((error) => {
      for (const pending of this.pending.values()) pending.reject(error);
    });
  }

  public async send<TResponse = JsonValue>(
    command: string,
    payload: JsonValue,
    options: ClientCommandOptions = {},
  ): Promise<TResponse> {
    if (this.closedError || this.socket.readyState !== WEBSOCKET_OPEN) {
      throw this.closedError ?? new FlareLobbyError("CONNECTION_FAILED");
    }
    if (!isNonEmptyString(command)) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "command は空でない文字列で指定してください。",
      });
    }
    const { signal } = options;
    throwIfAborted(signal);
    const operationTimeout = normalizeTimeoutOption(options.timeoutMs);
    const timeoutMs = resolveTimeoutMs(operationTimeout, this.commandTimeoutMs);
    const requestId = options.requestId ?? this.requestIdFactory();
    if (!isNonEmptyString(requestId)) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "requestId は空でない文字列で指定してください。",
      });
    }
    const message: ClientCommandEnvelope = {
      protocolVersion: PROTOCOL_VERSION,
      kind: "command",
      requestId,
      command,
      payload,
    };
    const encoded = encodeProtocolMessage(message);
    if (!encoded.ok) throw encoded.error;
    if (this.pending.has(requestId)) {
      throw new FlareLobbyError("CONFLICT", { requestId });
    }

    return new Promise<TResponse>((resolve, reject) => {
      let settled = false;
      const finish = (): boolean => {
        if (settled) return false;
        settled = true;
        this.pending.delete(requestId);
        signal?.removeEventListener("abort", abortListener);
        if (timer !== undefined) clearTimeout(timer);
        return true;
      };
      const rejectPending = (error: FlareLobbyError): void => {
        if (finish()) reject(error);
      };
      const abortListener = () =>
        rejectPending(new FlareLobbyError("CANCELLED", { requestId }));
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(
              () =>
                rejectPending(new FlareLobbyError("TIMEOUT", { requestId })),
              timeoutMs,
            );
      this.pending.set(requestId, {
        resolve: (value) => {
          if (finish()) resolve(value as TResponse);
        },
        reject: rejectPending,
      });
      signal?.addEventListener("abort", abortListener, { once: true });
      if (signal?.aborted) return abortListener();
      try {
        this.socket.send(encoded.value);
      } catch {
        rejectPending(new FlareLobbyError("CONNECTION_FAILED", { requestId }));
      }
    });
  }

  public onEvent(listener: ClientEventListener): () => void {
    return this.subscribe(listener);
  }

  protected receive(data: string): void {
    const decoded =
      this.knownEventTypes === undefined
        ? decodeServerMessage(data)
        : decodeServerMessage(data, { knownEventTypes: this.knownEventTypes });
    if (!decoded.ok) return this.terminate(decoded.error);
    const message = decoded.value;
    if (message.kind === "event") return this.publish(message);
    if (message.kind === "failure") {
      if (message.requestId === null) {
        return this.terminate(FlareLobbyError.fromPayload(message.error));
      }
      this.pending
        .get(message.requestId)
        ?.reject(FlareLobbyError.fromPayload(message.error, message.requestId));
      return;
    }
    this.pending.get(message.requestId)?.resolve(message.payload);
  }
}
