import {
  compactJsonObject,
  isRecord,
  isNonEmptyString,
  deepFreeze,
  requestOptions,
} from "./internal.js";
import { isRoomSnapshot } from "./room-response.js";
import {
  reconnectDelay,
  isRetryableReconnectError,
  normalizeClientError,
} from "./connection/reconnect.js";
import { classifyEventRevision, FlareLobbyError } from "@flarelobby/core";
import type {
  AnyFlareLobbyApp,
  CustomRoomSnapshot,
  AppRoomSettings,
  GameMessageName,
  GameMessagePayload,
  JsonObject,
  JsonValue,
  ProtocolEventType,
  RoomSnapshot,
  ServerEventEnvelope,
} from "@flarelobby/core";

import type { FlareLobbyWebSocketConnection } from "./client.js";

import type {
  RoomConnectionStatus,
  RoomReconnectOptions,
  RoomSnapshotListener,
  RoomEventListener,
  RoomGameMessage,
  RoomMessageListener,
  RoomConnectionStatusListener,
  RoomSubscriptionApi,
  CustomRoomParticipantRole,
  RoomRole,
  RoomOperationOptions,
  RoomLeaveOptions,
  RoomStateOperationOptions,
  RoomKickTarget,
  Room,
  CustomRoomTransport,
  RoomConnectionResult,
} from "./custom-room.js";
const ROOM_SNAPSHOT_EVENT = "room.snapshot";
const GAME_MESSAGE_EVENT = "game.message";

export async function createRoomHandle<TApp extends AnyFlareLobbyApp>(
  transport: CustomRoomTransport<TApp>,
  result: RoomConnectionResult<TApp>,
  initialRole: "host" | CustomRoomParticipantRole,
  signal: AbortSignal | undefined,
  reconnectOptions: Required<RoomReconnectOptions>,
): Promise<Room<TApp>> {
  const connection = await transport.connectWithToken(
    result.websocketUrl,
    {
      knownEventTypes: [ROOM_SNAPSHOT_EVENT, GAME_MESSAGE_EVENT],
      ...(signal === undefined ? {} : { signal }),
    },
    result.joinToken,
  );
  if (transport.disposeSignal.aborted || signal?.aborted) {
    connection.close(1000, "room cancelled");
    throw new FlareLobbyError("CANCELLED");
  }
  const room = new RoomImpl(
    transport,
    connection,
    result.roomId,
    result.participantId,
    initialRole === "host" ? "player" : initialRole,
    result.joinToken,
    result.websocketUrl,
    result.snapshot,
    reconnectOptions,
  );

  return room as unknown as Room<TApp>;
}

interface ParsedRoomSnapshotEvent<TApp extends AnyFlareLobbyApp> {
  readonly snapshot: RoomSnapshot<TApp>;
  readonly resumeToken?: string;
}

class RoomImpl<
  TApp extends AnyFlareLobbyApp,
> implements RoomSubscriptionApi<TApp> {
  private snapshotState: RoomSnapshot<TApp>;
  private statusState: RoomConnectionStatus = "connecting";
  private closedState = false;
  private readonly participantRoleState: CustomRoomParticipantRole;
  private connection: FlareLobbyWebSocketConnection<TApp>;
  private unsubscribeConnectionEvents: () => void = (): void => undefined;
  private unsubscribeConnectionClose: () => void = (): void => undefined;
  private resumeTokenState: string | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempt = 0;
  private reconnectingState = false;
  private closeRequestedForReconnect:
    | FlareLobbyWebSocketConnection<TApp>
    | undefined;
  private readonly onDispose = () => this.markClosed();
  private readonly snapshotListeners = new Set<RoomSnapshotListener<TApp>>();
  private readonly eventListeners = new Map<string, Set<RoomEventListener>>();
  private readonly messageListeners = new Map<
    string,
    Set<RoomMessageListener<TApp>>
  >();
  private readonly statusListeners = new Set<RoomConnectionStatusListener>();

  public constructor(
    private readonly transport: CustomRoomTransport<TApp>,
    connection: FlareLobbyWebSocketConnection<TApp>,
    public readonly id: string,
    public readonly participantId: string,
    participantRole: CustomRoomParticipantRole,
    private readonly joinToken: string,
    private readonly websocketUrl: string,
    snapshot: RoomSnapshot<TApp>,
    private readonly reconnectOptions: Required<RoomReconnectOptions>,
  ) {
    this.participantRoleState = participantRole;
    this.snapshotState = freezeSnapshot(snapshot);
    this.connection = connection;
    transport.disposeSignal.addEventListener("abort", this.onDispose, {
      once: true,
    });
    this.attachConnection(connection);
    if (!this.reconnectingState && !this.closedState) {
      this.setStatus("connected");
    }
  }

  public get participantRole(): CustomRoomParticipantRole {
    return this.participantRoleState;
  }

  public get role(): RoomRole {
    if (this.participantRoleState === "spectator") {
      return "spectator";
    }

    return isHostSnapshot(this.snapshotState, this.participantId)
      ? "host"
      : "player";
  }

  public get closed(): boolean {
    return this.closedState;
  }

  public get connectionStatus(): RoomConnectionStatus {
    return this.statusState;
  }

  public get snapshot(): RoomSnapshot<TApp> {
    return this.snapshotState;
  }

  public subscribe(listener: RoomSnapshotListener<TApp>): () => void {
    this.assertSubscriptionOpen();
    this.snapshotListeners.add(listener);
    return (): void => {
      this.snapshotListeners.delete(listener);
    };
  }

  public on<TEvent extends ProtocolEventType>(
    eventName: TEvent,
    listener: RoomEventListener<TEvent>,
  ): () => void {
    this.assertSubscriptionOpen();
    if (!isNonEmptyString(eventName)) {
      throw new FlareLobbyError("INVALID_PAYLOAD");
    }

    const listeners =
      this.eventListeners.get(eventName) ?? new Set<RoomEventListener>();
    listeners.add(listener as RoomEventListener);
    this.eventListeners.set(eventName, listeners);
    return (): void => {
      listeners.delete(listener as RoomEventListener);
      if (listeners.size === 0) {
        this.eventListeners.delete(eventName);
      }
    };
  }

  public onMessage<TName extends GameMessageName<TApp>>(
    messageName: TName,
    listener: RoomMessageListener<TApp, TName>,
  ): () => void {
    this.assertSubscriptionOpen();
    if (!isNonEmptyString(messageName)) {
      throw new FlareLobbyError("INVALID_PAYLOAD");
    }

    const listeners =
      this.messageListeners.get(messageName) ??
      new Set<RoomMessageListener<TApp>>();
    listeners.add(listener as RoomMessageListener<TApp>);
    this.messageListeners.set(messageName, listeners);
    return (): void => {
      listeners.delete(listener as RoomMessageListener<TApp>);
      if (listeners.size === 0) {
        this.messageListeners.delete(messageName);
      }
    };
  }

  public onStatusChange(listener: RoomConnectionStatusListener): () => void {
    this.statusListeners.add(listener);
    return (): void => {
      this.statusListeners.delete(listener);
    };
  }

  public async setReady(
    ready: boolean,
    options: RoomOperationOptions = {},
  ): Promise<RoomSnapshot<TApp>> {
    this.assertPlayer();
    return this.sendSnapshot("room.set_ready", { ready }, options);
  }

  public async selectTeam(
    teamId: string | null,
    options: RoomOperationOptions = {},
  ): Promise<RoomSnapshot<TApp>> {
    this.assertPlayer();
    return this.sendSnapshot("room.select_team", { teamId }, options);
  }

  public async updateSettings(
    settings: AppRoomSettings<TApp>,
    options: RoomOperationOptions = {},
  ): Promise<RoomSnapshot<TApp>> {
    this.assertHost();
    return this.sendSnapshot(
      "room.update_settings",
      { settings: settings as unknown as JsonValue },
      options,
    );
  }

  public async transferHost(
    targetParticipantId: string,
    options: RoomOperationOptions = {},
  ): Promise<RoomSnapshot<TApp>> {
    // 移譲後に応答だけを失った再送は、旧ホストでもサーバーで照合できる。
    if (options.requestId === undefined) this.assertHost();
    else this.assertPlayer();
    return this.sendSnapshot(
      "room.transfer_host",
      { targetParticipantId },
      options,
    );
  }

  public async kick(
    target: string | RoomKickTarget,
    options: RoomOperationOptions = {},
  ): Promise<RoomSnapshot<TApp>> {
    this.assertHost();
    const payload =
      typeof target === "string"
        ? { targetParticipantId: target }
        : compactJsonObject({
            targetParticipantId: target.participantId,
            targetPlayerId: target.playerId,
            reason: target.reason,
          });
    return this.sendSnapshot("room.kick", payload, options);
  }

  public async startMatch(
    options: RoomStateOperationOptions = {},
  ): Promise<RoomSnapshot<TApp>> {
    this.assertHost();
    return this.sendSnapshot(
      "room.start_match",
      compactJsonObject({ at: options.at }),
      options,
    );
  }

  public async send<TName extends GameMessageName<TApp>>(
    name: TName,
    payload: GameMessagePayload<TApp, TName>,
    options: RoomOperationOptions = {},
  ): Promise<void> {
    this.assertPlayer();
    await this.sendCommand(name, payload as unknown as JsonValue, options);
  }

  public async leave(
    options: RoomLeaveOptions = {},
  ): Promise<RoomSnapshot<TApp>> {
    this.assertOpen();
    const leave = (joinToken: string) =>
      this.transport.request<unknown>("/v1/custom-rooms/leave", {
        method: "POST",
        body: compactJsonObject({
          requestId: options.requestId,
          roomId: this.id,
          joinToken,
          participantId: this.participantId,
          role: this.participantRoleState,
        }),
        idempotent: true,
        ...requestOptions(options),
      });

    const result = await leave(this.joinToken).catch(async (error: unknown) => {
      if (
        !(error instanceof FlareLobbyError) ||
        error.code !== "UNAUTHENTICATED"
      )
        throw error;
      const token = await this.sendCommand(
        "room.renew_join_token",
        {},
        options,
      );
      if (!isNonEmptyString(token)) throw error;
      return leave(token);
    });

    if (!isRecord(result)) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const snapshot = this.replaceSnapshot(result["snapshot"]);
    this.markClosed();
    return snapshot;
  }

  public async close(
    options: RoomStateOperationOptions = {},
  ): Promise<RoomSnapshot<TApp>> {
    this.assertHost();
    const snapshot = await this.sendSnapshot(
      "room.close",
      compactJsonObject({ at: options.at }),
      options,
    );
    this.markClosed();
    return snapshot;
  }

  private assertSubscriptionOpen(): void {
    if (this.closedState) {
      throw new FlareLobbyError("CANCELLED");
    }
  }

  private assertOpen(): void {
    if (this.closedState) {
      throw new FlareLobbyError("CANCELLED");
    }

    if (this.statusState !== "connected" || this.connection.closed) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }
  }

  private assertPlayer(): void {
    this.assertOpen();
    if (this.participantRoleState !== "player") {
      throw new FlareLobbyError("FORBIDDEN");
    }
  }

  private assertHost(): void {
    this.assertPlayer();
    if (this.role !== "host") {
      throw new FlareLobbyError("FORBIDDEN");
    }
  }

  private async sendSnapshot(
    command: string,
    payload: JsonObject,
    options: RoomOperationOptions,
  ): Promise<RoomSnapshot<TApp>> {
    const result = await this.sendCommand(command, payload, options);
    return this.replaceSnapshot(result);
  }

  private async sendCommand(
    command: string,
    payload: JsonValue,
    options: RoomOperationOptions,
  ): Promise<JsonValue> {
    this.assertOpen();
    return this.connection.send<JsonValue>(command, payload, options);
  }

  private attachConnection(
    connection: FlareLobbyWebSocketConnection<TApp>,
  ): void {
    this.unsubscribeConnectionEvents();
    this.unsubscribeConnectionClose();
    this.connection = connection;
    this.unsubscribeConnectionClose = connection.onClose((error) => {
      this.handleConnectionClosed(connection, error);
    });

    if (this.closedState || connection.closed) {
      return;
    }

    this.unsubscribeConnectionEvents = connection.onEvent((event) => {
      this.handleEvent(event);
    });
  }

  private handleConnectionClosed(
    connection: FlareLobbyWebSocketConnection<TApp>,
    error: FlareLobbyError,
  ): void {
    /* v8 ignore next -- 切断時は購読解除が先行するため、終了・差替後の通知は届かない防御です。 */
    if (this.closedState || connection !== this.connection) {
      return;
    }

    if (this.closeRequestedForReconnect === connection) {
      this.closeRequestedForReconnect = undefined;
      this.scheduleReconnect();
      return;
    }

    if (!isRetryableReconnectError(error.code)) {
      this.markDisconnected();
      return;
    }

    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    /* v8 ignore next -- 終了後は再接続を予定しないため、終了状態での呼び出しは起きない防御です。 */
    if (this.closedState) {
      return;
    }

    if (!this.reconnectingState) {
      this.reconnectingState = true;
      this.setStatus("reconnecting");
      if (this.closedState) return;
    }

    if (this.reconnectTimer !== undefined) {
      /* v8 ignore next -- 切断通知は接続ごとに単発で、再試行時はタイマー解除済みのため多重化しない防御です。 */
      return;
    }

    if (this.reconnectAttempt >= this.reconnectOptions.maxAttempts) {
      this.markDisconnected();
      return;
    }

    const delay = reconnectDelay(this.reconnectOptions, this.reconnectAttempt);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.attemptReconnect();
    }, delay);
  }

  private async attemptReconnect(): Promise<void> {
    /* v8 ignore next -- 待機は終了時に取り消されるため、実行時に終了済みにはならない防御です。 */
    if (this.closedState || !this.reconnectingState) {
      return;
    }

    this.reconnectAttempt += 1;
    const token = this.resumeTokenState ?? this.joinToken;
    const lastRevision =
      this.resumeTokenState === undefined
        ? undefined
        : this.snapshotState.revision;

    try {
      const connection = await this.transport.connectWithToken(
        this.websocketUrl,
        {
          knownEventTypes: [ROOM_SNAPSHOT_EVENT, GAME_MESSAGE_EVENT],
          ...(lastRevision === undefined ? {} : { lastRevision }),
        },
        token,
      );

      if (this.closedState) {
        /* v8 ignore start -- 再接続の確立後に終了操作は直列化されるため、接続直後の終了は起きない防御です。 */
        connection.close(1000, "room closed");
        return;
        /* v8 ignore stop */
      }

      this.attachConnection(connection);
      if (
        this.closedState ||
        this.connection !== connection ||
        connection.closed
      ) {
        return;
      }

      this.reconnectingState = false;
      this.setStatus("connected");
    } catch (error) {
      const normalized = normalizeClientError(error);
      if (!isRetryableReconnectError(normalized.code)) {
        this.markDisconnected();
        return;
      }

      if (this.reconnectAttempt >= this.reconnectOptions.maxAttempts) {
        this.markDisconnected();
        return;
      }

      this.scheduleReconnect();
    }
  }

  private handleEvent(event: ServerEventEnvelope): void {
    if (event.event === ROOM_SNAPSHOT_EVENT) {
      const parsed = parseRoomSnapshotEvent<TApp>(event.payload);
      if (
        parsed === null ||
        parsed.snapshot.room.id !== this.id ||
        event.revision !== parsed.snapshot.revision
      ) {
        this.requestResync();
        return;
      }

      const revisionStatus = classifyEventRevision(
        this.snapshotState.revision,
        event.revision,
      );
      // 接続時の完全 Snapshot だけは履歴の欠落を飛び越えて復旧できます。
      const complete = parsed.resumeToken !== undefined;
      if (
        (revisionStatus === "gap" && !complete) ||
        revisionStatus === "out_of_order"
      ) {
        this.requestResync();
        return;
      }

      if (parsed.resumeToken !== undefined)
        this.resumeTokenState = parsed.resumeToken;
      if (complete || revisionStatus === "next") this.reconnectAttempt = 0;
      if (revisionStatus === "next" || revisionStatus === "gap") {
        this.replaceSnapshot(parsed.snapshot);
      }
      this.notifyEventListeners(event);
      return;
    }

    this.notifyEventListeners(event);
    if (event.event !== GAME_MESSAGE_EVENT) {
      /* v8 ignore next -- 接続時に既知イベントのみ受信するため、他種別は届かない防御です。 */
      return;
    }

    const message = parseRoomGameMessage<TApp>(event);
    if (message === null) {
      return;
    }

    for (const listener of this.messageListeners.get(message.name) ?? []) {
      try {
        listener(message as RoomGameMessage<TApp>);
      } catch {
        // 1 件のメッセージ購読者の例外で他の購読者を止めません。
      }
    }
  }

  private notifyEventListeners(event: ServerEventEnvelope): void {
    for (const listener of this.eventListeners.get(event.event) ?? []) {
      try {
        listener(event);
      } catch {
        // 購読者の例外で状態適用や他の購読者を止めません。
      }
    }
  }

  private replaceSnapshot(value: unknown): RoomSnapshot<TApp> {
    if (!isRoomSnapshot<TApp>(value, this.id)) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const snapshot = freezeSnapshot(value as RoomSnapshot<TApp>);
    if (snapshot.revision <= this.snapshotState.revision) {
      return this.snapshotState;
    }

    this.snapshotState = snapshot;
    for (const listener of this.snapshotListeners) {
      try {
        listener(snapshot);
      } catch {
        // 購読者の例外で内部スナップショットを壊しません。
      }
    }
    return this.snapshotState;
  }

  private requestResync(): void {
    if (this.closedState || this.connection.closed) return;
    this.closeRequestedForReconnect = this.connection;
    this.connection.close(1000, "room resync");
  }

  private setStatus(status: RoomConnectionStatus): void {
    /* v8 ignore next -- 状態遷移は単調に進むため、同一状態の再設定は起きない防御です。 */
    if (this.statusState === status) {
      return;
    }

    this.statusState = status;
    for (const listener of this.statusListeners) {
      try {
        listener(status);
      } catch {
        // 状態購読者の例外で他の購読者を止めません。
      }
    }
  }

  private markDisconnected(): void {
    /* v8 ignore next -- 終了後は通知が届かないため、二重の切断遷移は起きない防御です。 */
    if (this.closedState) {
      return;
    }

    this.transport.disposeSignal.removeEventListener("abort", this.onDispose);
    this.cancelReconnectTimer();
    this.reconnectingState = false;
    this.closedState = true;
    this.unsubscribeConnectionEvents();
    this.unsubscribeConnectionClose();
    this.setStatus("disconnected");
    this.clearListeners();
  }

  private markClosed(): void {
    this.markDisconnected();
    this.connection.close(1000, "room closed");
  }

  private cancelReconnectTimer(): void {
    if (this.reconnectTimer === undefined) {
      return;
    }

    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private clearListeners(): void {
    this.snapshotListeners.clear();
    this.eventListeners.clear();
    this.messageListeners.clear();
    this.statusListeners.clear();
  }
}

function parseRoomSnapshotEvent<TApp extends AnyFlareLobbyApp>(
  value: unknown,
): ParsedRoomSnapshotEvent<TApp> | null {
  if (!isRoomSnapshot<TApp>(value)) {
    return null;
  }

  const resumeToken =
    isRecord(value) && isNonEmptyString(value["resumeToken"])
      ? value["resumeToken"]
      : undefined;

  return {
    snapshot: value,
    ...(resumeToken === undefined ? {} : { resumeToken }),
  };
}

function parseRoomGameMessage<TApp extends AnyFlareLobbyApp>(
  event: ServerEventEnvelope,
): RoomGameMessage<TApp> | null {
  if (!isRecord(event.payload)) {
    return null;
  }

  const name = event.payload["name"];
  if (!isNonEmptyString(name) || !Object.hasOwn(event.payload, "payload")) {
    return null;
  }

  const senderValue = event.payload["sender"];
  const sender =
    isRecord(senderValue) &&
    isNonEmptyString(senderValue["participantId"]) &&
    isCustomRoomParticipantRole(senderValue["role"])
      ? {
          participantId: senderValue["participantId"],
          role: senderValue["role"],
        }
      : undefined;

  return deepFreeze({
    name,
    payload: event.payload["payload"] as RoomGameMessage<TApp>["payload"],
    revision: event.revision,
    ...(sender === undefined ? {} : { sender }),
  }) as RoomGameMessage<TApp>;
}

function isCustomRoomParticipantRole(
  value: unknown,
): value is CustomRoomParticipantRole {
  return value === "player" || value === "spectator";
}

function isHostSnapshot<TApp extends AnyFlareLobbyApp>(
  snapshot: RoomSnapshot<TApp>,
  participantId: string,
): boolean {
  if (snapshot.room.kind !== "custom") {
    return false;
  }

  return (
    (snapshot as CustomRoomSnapshot<TApp>).host.participantId === participantId
  );
}

function freezeSnapshot<TApp extends AnyFlareLobbyApp>(
  snapshot: RoomSnapshot<TApp>,
): RoomSnapshot<TApp> {
  return deepFreeze(snapshot);
}
