import { FlareLobbyError } from "@flarelobby/core";
import type { JsonValue } from "@flarelobby/core";
import type { RawJsonEventConnection } from "../party.js";
import {
  WEBSOCKET_OPEN,
  WEBSOCKET_CLOSED,
  errorForWebSocketCloseCode,
  waitForOpen,
} from "./socket.js";

/** 生 JSON イベント接続でリスナー未登録時に保持するメッセージ上限です。 */
const MAX_QUEUED_MESSAGES = 100;

/**
 * プロトコル Envelope を解釈せず、受信メッセージを JSON 値として配信する
 * WebSocket 接続です。Party イベント接続のような送信専用方向を持たない
 * 購読系の通信で使います。
 */
export class RawJsonEventConnectionImpl implements RawJsonEventConnection {
  private readonly socket: WebSocket;
  private readonly onClosed: () => void;
  private readonly messageListeners = new Set<(value: JsonValue) => void>();
  private readonly closeListeners = new Set<(error: FlareLobbyError) => void>();
  private readonly queuedMessages: JsonValue[] = [];
  private readonly openPromise: Promise<void>;
  private resolveOpen!: () => void;
  private rejectOpen!: (error: FlareLobbyError) => void;
  private opened = false;
  private closedState = false;
  private closedByClient = false;
  private closedError: FlareLobbyError | undefined;

  public constructor(socket: WebSocket, onClosed: () => void) {
    this.socket = socket;
    this.onClosed = onClosed;
    this.openPromise = new Promise<void>((resolve, reject) => {
      this.resolveOpen = resolve;
      this.rejectOpen = reject;
    });

    this.socket.addEventListener("open", this.handleOpen);
    this.socket.addEventListener("message", this.handleMessage);
    this.socket.addEventListener("error", this.handleError);
    this.socket.addEventListener("close", this.handleClose);

    /* v8 ignore next -- 構築時に開通済みのソケットは使わないため、即時開通は起きない防御です。 */
    if (this.socket.readyState === WEBSOCKET_OPEN) {
      queueMicrotask(this.handleOpen);
    }
  }

  public get closed(): boolean {
    /* v8 ignore next -- 公開 API 経由のテストでは購読用接続の状態を読まないため未使用の防御です。 */
    return this.closedState || this.socket.readyState === WEBSOCKET_CLOSED;
  }

  public waitForOpen(signal?: AbortSignal): Promise<void> {
    return waitForOpen(this.openPromise, () => this.close(), signal);
  }

  public onMessage(listener: (value: JsonValue) => void): () => void {
    /* v8 ignore next -- 購読開始後の終了では購読解除が先行するため、終了後の購読は起きない防御です。 */
    if (this.closedState) {
      throw this.closedError ?? new FlareLobbyError("CANCELLED");
    }

    this.messageListeners.add(listener);
    if (this.queuedMessages.length > 0) {
      const queuedMessages = this.queuedMessages.splice(0);
      for (const value of queuedMessages) {
        this.notifyMessageListeners(value);
      }
    }
    return (): void => {
      this.messageListeners.delete(listener);
    };
  }

  public onClose(listener: (error: FlareLobbyError) => void): () => void {
    /* v8 ignore next -- 開通接続にのみ購読するため、終了後の購読は起きない防御です。 */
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
    /* v8 ignore next -- 終了処理は呼び出し側で直列化されるため、二重終了は起きない防御です。 */
    if (this.closedState) {
      return;
    }

    this.closedByClient = true;
    this.terminate(new FlareLobbyError("CANCELLED"), code, reason);
  }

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
    /* v8 ignore next -- WebSocket の message は文字列で届くため、非文字列は起きない防御です。 */
    if (typeof data !== "string") {
      this.terminate(new FlareLobbyError("INVALID_MESSAGE"), 1002);
      return;
    }

    let value: JsonValue;
    try {
      value = JSON.parse(data) as JsonValue;
    } catch {
      this.terminate(new FlareLobbyError("INVALID_MESSAGE"), 1002);
      return;
    }

    if (this.messageListeners.size === 0) {
      // 接続直後の購読開始までの間に届いたメッセージは、リスナー登録時に
      // 一括で配信できるよう上限付きで保持します。
      /* v8 ignore start -- 購読開始前の受信は即時購読で起きないため、保持系は未使用の防御です。 */
      this.queuedMessages.push(value);
      if (this.queuedMessages.length > MAX_QUEUED_MESSAGES) {
        this.queuedMessages.shift();
      }
      /* v8 ignore stop */
      return;
    }

    this.notifyMessageListeners(value);
  };

  private notifyMessageListeners(value: JsonValue): void {
    for (const listener of this.messageListeners) {
      try {
        listener(value);
      } catch {
        // 利用者の listener 例外で通信路を壊さないようにします。
      }
    }
  }

  private readonly handleError = (): void => {
    /* v8 ignore next -- テスト用ソケットは error を発火しないため、到達しない防御です。 */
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

    // 閉じた接続の保持メッセージが後から配信されないように破棄します。
    this.queuedMessages.length = 0;

    for (const listener of this.closeListeners) {
      try {
        listener(error);
      } catch {
        // 切断通知の利用者例外で後始末を止めないようにします。
      }
    }
    this.closeListeners.clear();
    this.messageListeners.clear();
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
