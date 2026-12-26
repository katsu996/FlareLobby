import type { RoomOperations } from "./RoomOperations.js";
import type { RoomPersistence } from "./RoomPersistence.js";
import { FlareLobbyError, PROTOCOL_VERSION } from "@flarelobby/core";
import type {
  ClientCommandEnvelope,
  JsonValue,
  ProtocolMessage,
  ServerSuccessEnvelope,
  Timestamp,
} from "@flarelobby/core";
import {
  createGatewayPrincipalEnvelope,
  createErrorResponse,
  FLARE_LOBBY_WEBSOCKET_PROTOCOL,
  issueResumeToken,
  issueJoinToken,
  readWebSocketJoinToken,
  validateWebSocketCommand,
  verifyWebSocketRoomToken,
} from "../security.js";
import type { GatewayPrincipalEnvelope } from "../security.js";
import {
  createObservabilitySink,
  FLARE_LOBBY_OPERATION_HEADER,
  observeHttpOperation,
  readObservabilityContext,
} from "../observability.js";
import type { RateLimitDurableObject } from "../durable-objects.js";
import type { RoomWebSocketAttachment, RoomRow } from "./RoomTypes.js";
import {
  ROOM_SET_READY_COMMAND,
  ROOM_SELECT_TEAM_COMMAND,
  ROOM_UPDATE_SETTINGS_COMMAND,
  ROOM_TRANSFER_HOST_COMMAND,
  ROOM_KICK_COMMAND,
  ROOM_START_MATCH_COMMAND,
  ROOM_CLOSE_COMMAND,
  ROOM_WEBSOCKET_ATTACHMENT_VERSION,
  DEFAULT_WEBSOCKET_MESSAGE_BYTES,
  DEFAULT_WEBSOCKET_MESSAGE_LIMIT,
  ROOM_WEBSOCKET_MESSAGE_BYTES_HEADER,
  ROOM_WEBSOCKET_MESSAGE_LIMIT_HEADER,
} from "./RoomConstants.js";
import {
  getWebSocketRoomId,
  hasWebSocketProtocol,
  readPositiveHeader,
  createWebSocketTags,
  readWebSocketAttachment,
  createRoomSnapshotEvent,
  readLastRevision,
  scopeWebSocketRequestId,
  requireJsonObject,
  optionalString,
  closeWebSocketSafely,
  normalizeWebSocketError,
} from "./RoomProtocol.js";
import { isNonEmptyString } from "./RoomInput.js";

/**
 * Room WebSocket ハンドラの依存インターフェース。
 * 実際の Durable Object から必要な機能を抽象化し、テスタビリティを確保。
 */
export interface RoomWebSocketDependencies {
  readonly operations: Pick<
    RoomOperations,
    | "setReady"
    | "selectTeam"
    | "updateSettings"
    | "transferHost"
    | "kick"
    | "startMatch"
    | "close"
  >;
  readonly persistence: Pick<
    RoomPersistence,
    | "readRoomRow"
    | "readParticipantById"
    | "readRoomConnection"
    | "synchronizeAlarm"
    | "cancelDisconnectOperation"
    | "readSnapshot"
    | "storeWebSocketConnection"
    | "readResumeEvents"
    | "markWebSocketDisconnected"
  >;
  readonly ctx: DurableObjectState;
  getWebSocketRoomId: typeof getWebSocketRoomId;
  hasWebSocketProtocol: typeof hasWebSocketProtocol;
  readWebSocketJoinToken: typeof readWebSocketJoinToken;
  verifyWebSocketRoomToken: typeof verifyWebSocketRoomToken;
  readLastRevision: typeof readLastRevision;
  expireDisconnectedParticipant(
    room: RoomRow | undefined,
    participantId: string,
    disconnectedAt: Timestamp,
  ): Promise<"removed" | "deferred" | "noop">;
  issueResumeToken: typeof issueResumeToken;
  createWebSocketTags: typeof createWebSocketTags;
  createRoomSnapshotEvent: typeof createRoomSnapshotEvent;
  sendProtocolMessage(webSocket: WebSocket, message: ProtocolMessage): boolean;
  normalizeWebSocketError: typeof normalizeWebSocketError;
  readWebSocketAttachment: typeof readWebSocketAttachment;
  closeWebSocketSafely: typeof closeWebSocketSafely;
  validateWebSocketCommand: typeof validateWebSocketCommand;
  sendWebSocketFailure(webSocket: WebSocket, error: FlareLobbyError): void;
  scopeWebSocketRequestId: typeof scopeWebSocketRequestId;
  requireJsonObject: typeof requireJsonObject;
  isNonEmptyString: typeof isNonEmptyString;
  optionalString: typeof optionalString;
  dispatchGameMessage(
    attachment: RoomWebSocketAttachment,
    gatewayPrincipal: GatewayPrincipalEnvelope,
    command: ClientCommandEnvelope,
    requestId: string,
  ): Promise<JsonValue>;
}

/**
 * Room WebSocket ハンドラ。
 * WebSocket 接続、メッセージ、切断、エラー処理を一元管理。
 */
export class RoomWebSocketHandler {
  constructor(
    private readonly deps: RoomWebSocketDependencies,
    private readonly env: {
      readonly FLARE_LOBBY_TOKEN_SECRET: string;
      readonly FLARE_LOBBY_ANALYTICS?: AnalyticsEngineDataset;
      readonly FLARE_LOBBY_RATE_LIMITS: DurableObjectNamespace<RateLimitDurableObject>;
    },
  ) {}

  /**
   * WebSocket Upgrade リクエストを処理する。
   * Hibernation API のエントリーポイント。
   */
  public async handleFetch(request: Request): Promise<Response> {
    const context = readObservabilityContext(request);
    const sink = createObservabilitySink(this.env.FLARE_LOBBY_ANALYTICS);
    const operation =
      request.headers.get(FLARE_LOBBY_OPERATION_HEADER) ?? "room.connect";

    return observeHttpOperation(sink, context, operation, async () => {
      if (
        request.method !== "GET" ||
        request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
      ) {
        return new Response("Not Found", { status: 404 });
      }

      const roomId = this.deps.getWebSocketRoomId(request);

      if (roomId === null || !this.deps.hasWebSocketProtocol(request)) {
        return createErrorResponse(new FlareLobbyError("INVALID_MESSAGE"));
      }

      const token = this.deps.readWebSocketJoinToken(request);

      if (!token.ok) {
        return createErrorResponse(token.error);
      }

      const claims = await this.deps.verifyWebSocketRoomToken(
        this.env.FLARE_LOBBY_TOKEN_SECRET,
        token.value,
        { roomId },
      );

      if (!claims.ok) {
        return createErrorResponse(claims.error);
      }

      if (claims.value.participantId === undefined) {
        return createErrorResponse(new FlareLobbyError("UNAUTHENTICATED"));
      }

      const lastRevision = this.deps.readLastRevision(request);

      if (!lastRevision.ok) {
        return createErrorResponse(lastRevision.error);
      }

      let connectionAttachment: RoomWebSocketAttachment | undefined;

      try {
        const room = this.deps.persistence.readRoomRow();

        if (room === undefined || room.roomId !== roomId) {
          return createErrorResponse(new FlareLobbyError("FORBIDDEN"));
        }

        if (room.state === "finished") {
          return createErrorResponse(new FlareLobbyError("ROOM_FINISHED"));
        }

        const participant = this.deps.persistence.readParticipantById(
          claims.value.participantId,
        );

        if (
          participant === undefined ||
          participant.kind !== claims.value.role
        ) {
          return createErrorResponse(new FlareLobbyError("FORBIDDEN"));
        }

        const isResume = claims.value.purpose === "resume";
        let resumeToken = token.value;
        let resumeTokenExpiresAt = claims.value.expiresAt;
        let resumeId = crypto.randomUUID();

        if (isResume) {
          const connection = this.deps.persistence.readRoomConnection(
            claims.value.nonce,
          );

          if (
            connection === undefined ||
            connection.roomId !== roomId ||
            connection.principalId !== claims.value.principalId ||
            connection.participantId !== participant.participantId ||
            connection.role !== participant.kind ||
            connection.invalidatedAt !== null ||
            connection.resumeTokenExpiresAt <= Date.now() ||
            connection.disconnectedAt === null
          ) {
            return createErrorResponse(new FlareLobbyError("FORBIDDEN"));
          }

          const disconnectedAt = Date.parse(connection.disconnectedAt);

          if (
            !Number.isFinite(disconnectedAt) ||
            disconnectedAt + room.disconnectGracePeriodMs < Date.now()
          ) {
            await this.deps.expireDisconnectedParticipant(
              room,
              participant.participantId,
              connection.disconnectedAt,
            );
            await this.deps.persistence.synchronizeAlarm();
            return createErrorResponse(new FlareLobbyError("FORBIDDEN"));
          }

          resumeId = connection.resumeId;
          resumeTokenExpiresAt = connection.resumeTokenExpiresAt;
        }

        const connectedAt = new Date().toISOString();
        const connectionGeneration = crypto.randomUUID();

        if (!isResume) {
          const resumeTokenNow = Date.now();
          resumeTokenExpiresAt = resumeTokenNow + room.resumeTokenTtlMs;
          const issuedResumeToken = await this.deps.issueResumeToken(
            this.env.FLARE_LOBBY_TOKEN_SECRET,
            {
              principal: {
                id: claims.value.principalId,
                playerId: participant.playerId,
              },
              roomId,
              role: participant.kind,
              participantId: participant.participantId,
              expiresAt: resumeTokenExpiresAt,
              now: resumeTokenNow,
              nonce: resumeId,
            },
          );

          if (!issuedResumeToken.ok) {
            return createErrorResponse(issuedResumeToken.error);
          }

          resumeToken = issuedResumeToken.value;
        }

        const snapshot = this.deps.persistence.readSnapshot();

        if (snapshot === null) {
          return createErrorResponse(new FlareLobbyError("CONNECTION_FAILED"));
        }

        connectionAttachment = Object.freeze({
          version: ROOM_WEBSOCKET_ATTACHMENT_VERSION,
          roomId,
          principal: Object.freeze({
            id: claims.value.principalId,
            playerId: participant.playerId,
          }),
          participantId: participant.participantId,
          role: participant.kind,
          connectedAt,
          resumeId,
          connectionGeneration,
          maxWebSocketMessageBytes: readPositiveHeader(
            request.headers.get(ROOM_WEBSOCKET_MESSAGE_BYTES_HEADER),
            DEFAULT_WEBSOCKET_MESSAGE_BYTES,
          ),
          maxMessagesPerMinute: readPositiveHeader(
            request.headers.get(ROOM_WEBSOCKET_MESSAGE_LIMIT_HEADER),
            DEFAULT_WEBSOCKET_MESSAGE_LIMIT,
          ),
        });
        const pair = new WebSocketPair();
        const client = pair[0];
        const server = pair[1];

        server.serializeAttachment(connectionAttachment);
        this.deps.persistence.storeWebSocketConnection(
          connectionAttachment,
          resumeTokenExpiresAt,
          claims.value.purpose === "resume",
        );
        this.deps.ctx.acceptWebSocket(
          server,
          this.deps.createWebSocketTags(connectionAttachment),
        );
        this.deps.persistence.cancelDisconnectOperation(
          participant.participantId,
        );
        await this.deps.persistence.synchronizeAlarm();

        const replay = isResume
          ? this.deps.persistence.readResumeEvents(
              lastRevision.value,
              snapshot.revision,
            )
          : null;
        const messages =
          replay === null || replay.useSnapshot
            ? [
                this.deps.createRoomSnapshotEvent(snapshot, {
                  resumeToken,
                  resumeTokenExpiresAt,
                  participantId: participant.participantId,
                  role: participant.kind,
                  resumed: isResume,
                }),
              ]
            : replay.events.length === 0
              ? [
                  this.deps.createRoomSnapshotEvent(snapshot, {
                    resumeToken,
                    resumeTokenExpiresAt,
                    participantId: participant.participantId,
                    role: participant.kind,
                    resumed: true,
                  }),
                ]
              : [
                  ...replay.events,
                  this.deps.createRoomSnapshotEvent(snapshot, {
                    resumeToken,
                    resumeTokenExpiresAt,
                    participantId: participant.participantId,
                    role: participant.kind,
                    resumed: true,
                  }),
                ];

        if (
          !messages.every((message) =>
            this.deps.sendProtocolMessage(server, message),
          )
        ) {
          await this.deps.persistence.markWebSocketDisconnected(
            connectionAttachment,
          );
          try {
            server.close(1011, "接続を初期化できませんでした。");
          } catch {
            // すでに閉じた WebSocket の例外は公開しません。
          }
        }

        return new Response(null, {
          status: 101,
          headers: {
            "Sec-WebSocket-Protocol": FLARE_LOBBY_WEBSOCKET_PROTOCOL,
          },
          webSocket: client,
        });
      } catch (error) {
        if (connectionAttachment !== undefined) {
          try {
            await this.deps.persistence.markWebSocketDisconnected(
              connectionAttachment,
            );
          } catch {
            // 接続行の後始末に失敗しても、公開エラーへ内部情報を含めません。
          }
        }

        return createErrorResponse(this.deps.normalizeWebSocketError(error));
      }
    });
  }

  /**
   * WebSocket メッセージを処理する。
   */
  public async handleWebSocketMessage(
    webSocket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    await this.deps.ctx.blockConcurrencyWhile(async () => {
      await this.handleWebSocketMessageInternal(webSocket, message);
    });
  }

  private async handleWebSocketMessageInternal(
    webSocket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const attachment = this.deps.readWebSocketAttachment(webSocket);

    if (attachment === null) {
      this.deps.closeWebSocketSafely(webSocket, 1008, "接続情報が無効です。");
      return;
    }

    const command = this.deps.validateWebSocketCommand(
      message,
      attachment.maxWebSocketMessageBytes,
    );

    if (!command.ok) {
      this.deps.sendWebSocketFailure(webSocket, command.error);

      if (command.error.requestId === undefined) {
        this.deps.closeWebSocketSafely(
          webSocket,
          1002,
          "メッセージを解釈できません。",
        );
      }

      return;
    }

    const gatewayPrincipal = await createGatewayPrincipalEnvelope(
      this.env.FLARE_LOBBY_TOKEN_SECRET,
      attachment.principal,
    );

    if (!gatewayPrincipal.ok) {
      this.deps.sendWebSocketFailure(
        webSocket,
        new FlareLobbyError("UNAUTHENTICATED", {
          requestId: command.value.requestId,
        }),
      );
      return;
    }

    const rateLimit = await this.consumeWebSocketMessageRateLimit(
      attachment.principal.id,
      gatewayPrincipal.value,
      attachment.maxMessagesPerMinute,
    );

    if (!rateLimit.ok) {
      this.deps.sendWebSocketFailure(
        webSocket,
        new FlareLobbyError(rateLimit.error.code, {
          message: rateLimit.error.message,
          requestId: command.value.requestId,
        }),
      );
      return;
    }

    try {
      const payload = await this.dispatchWebSocketCommand(
        attachment,
        gatewayPrincipal.value,
        command.value,
      );
      const response: ServerSuccessEnvelope = {
        protocolVersion: PROTOCOL_VERSION,
        kind: "success",
        requestId: command.value.requestId,
        payload,
      };

      if (!this.deps.sendProtocolMessage(webSocket, response)) {
        this.deps.closeWebSocketSafely(
          webSocket,
          1011,
          "応答を送信できません。",
        );
      }
    } catch (error) {
      this.deps.sendWebSocketFailure(
        webSocket,
        this.deps.normalizeWebSocketError(error, command.value.requestId),
      );
    }
  }

  /**
   * WebSocket 切断を処理する。
   */
  public async handleWebSocketClose(
    webSocket: WebSocket,
    _code: number,
    _reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    await this.deps.ctx.blockConcurrencyWhile(async () => {
      const attachment = this.deps.readWebSocketAttachment(webSocket);

      if (attachment !== null) {
        await this.deps.persistence.markWebSocketDisconnected(attachment);
      }
    });
  }

  /**
   * WebSocket エラーを処理する。
   */
  public async handleWebSocketError(
    webSocket: WebSocket,
    _error: unknown,
  ): Promise<void> {
    await this.deps.ctx.blockConcurrencyWhile(async () => {
      const attachment = this.deps.readWebSocketAttachment(webSocket);

      if (attachment !== null) {
        await this.deps.persistence.markWebSocketDisconnected(attachment);
      }
    });
  }

  /**
   * WebSocket コマンドをディスパッチする。
   */
  private async dispatchWebSocketCommand(
    attachment: RoomWebSocketAttachment,
    gatewayPrincipal: GatewayPrincipalEnvelope,
    command: ClientCommandEnvelope,
  ): Promise<JsonValue> {
    const requestId = this.deps.scopeWebSocketRequestId(
      attachment.principal.id,
      command.requestId,
    );
    const common = {
      gatewayPrincipal,
      participantId: attachment.participantId,
      requestId,
      requestPayload: command.payload,
    } as const;

    switch (command.command) {
      case "room.renew_join_token": {
        const connection = this.deps.persistence.readRoomConnection(
          attachment.resumeId,
        );
        if (
          !connection ||
          connection.invalidatedAt !== null ||
          connection.disconnectedAt !== null ||
          connection.connectionGeneration !== attachment.connectionGeneration ||
          connection.participantId !== attachment.participantId ||
          connection.principalId !== attachment.principal.id
        )
          throw new FlareLobbyError("FORBIDDEN");
        const renewed = await issueJoinToken(
          this.env.FLARE_LOBBY_TOKEN_SECRET,
          {
            principal: attachment.principal,
            roomId: attachment.roomId,
            role: attachment.role,
            participantId: attachment.participantId,
            expiresAt: Date.now() + 30_000,
          },
        );
        if (!renewed.ok) throw renewed.error;
        return renewed.value;
      }
      case ROOM_SET_READY_COMMAND: {
        const payload = this.deps.requireJsonObject(command.payload);

        if (typeof payload["ready"] !== "boolean") {
          throw new FlareLobbyError("INVALID_PAYLOAD");
        }

        return (await this.deps.operations.setReady({
          ...common,
          ready: payload["ready"],
        })) as unknown as JsonValue;
      }
      case ROOM_SELECT_TEAM_COMMAND: {
        const payload = this.deps.requireJsonObject(command.payload);
        const teamId = payload["teamId"];

        if (teamId !== null && !this.deps.isNonEmptyString(teamId)) {
          throw new FlareLobbyError("INVALID_PAYLOAD");
        }

        return (await this.deps.operations.selectTeam({
          ...common,
          teamId: teamId === null ? null : teamId,
        })) as unknown as JsonValue;
      }
      case ROOM_UPDATE_SETTINGS_COMMAND: {
        const payload = this.deps.requireJsonObject(command.payload);

        return (await this.deps.operations.updateSettings({
          ...common,
          settings: this.deps.requireJsonObject(payload["settings"]),
        })) as unknown as JsonValue;
      }
      case ROOM_TRANSFER_HOST_COMMAND: {
        const payload = this.deps.requireJsonObject(command.payload);

        if (!this.deps.isNonEmptyString(payload["targetParticipantId"])) {
          throw new FlareLobbyError("INVALID_PAYLOAD");
        }

        return (await this.deps.operations.transferHost({
          ...common,
          targetParticipantId: payload["targetParticipantId"],
        })) as unknown as JsonValue;
      }
      case ROOM_KICK_COMMAND: {
        const payload = this.deps.requireJsonObject(command.payload);
        const targetParticipantId = this.deps.optionalString(
          payload["targetParticipantId"],
        );
        const targetPlayerId = this.deps.optionalString(
          payload["targetPlayerId"],
        );
        const reason = this.deps.optionalString(payload["reason"]);

        return (await this.deps.operations.kick({
          ...common,
          ...(targetParticipantId === undefined ? {} : { targetParticipantId }),
          ...(targetPlayerId === undefined ? {} : { targetPlayerId }),
          ...(reason === undefined ? {} : { reason }),
        })) as unknown as JsonValue;
      }
      case ROOM_START_MATCH_COMMAND: {
        const payload = this.deps.requireJsonObject(command.payload);
        const at = payload["at"];

        if (at !== undefined && !this.deps.isNonEmptyString(at)) {
          throw new FlareLobbyError("INVALID_PAYLOAD");
        }

        return (await this.deps.operations.startMatch({
          ...common,
          ...(at === undefined ? {} : { at }),
        })) as unknown as JsonValue;
      }
      case ROOM_CLOSE_COMMAND: {
        const payload = this.deps.requireJsonObject(command.payload);
        const at = payload["at"];

        if (at !== undefined && !this.deps.isNonEmptyString(at)) {
          throw new FlareLobbyError("INVALID_PAYLOAD");
        }

        return (await this.deps.operations.close({
          ...common,
          ...(at === undefined ? {} : { at }),
        })) as unknown as JsonValue;
      }
      default:
        return this.deps.dispatchGameMessage(
          attachment,
          gatewayPrincipal,
          command,
          requestId,
        );
    }
  }

  private async consumeWebSocketMessageRateLimit(
    principalId: string,
    gatewayPrincipal: GatewayPrincipalEnvelope,
    limit: number,
  ): Promise<
    { ok: true; value: undefined } | { ok: false; error: FlareLobbyError }
  > {
    try {
      const decision = await this.env.FLARE_LOBBY_RATE_LIMITS.getByName(
        principalId,
      ).consume(gatewayPrincipal, "websocket_message", limit);

      return decision.allowed
        ? { ok: true, value: undefined }
        : {
            ok: false,
            error: new FlareLobbyError("CONFLICT", {
              message: "要求が許可された頻度を超えています。",
            }),
          };
    } catch {
      return {
        ok: false,
        error: new FlareLobbyError("CONNECTION_FAILED"),
      };
    }
  }
}
