import { DurableObject } from "cloudflare:workers";
import {
  encodeProtocolMessage,
  FlareLobbyError,
  PROTOCOL_VERSION,
} from "@flarelobby/core";
import type {
  ClientCommandEnvelope,
  JsonValue,
  RoomSnapshot,
  RoomStatus,
  ProtocolMessage,
  ServerEventEnvelope,
  ServerFailureEnvelope,
  Timestamp,
} from "@flarelobby/core";
import {
  issueJoinToken,
  issueResumeToken,
  readWebSocketJoinToken,
  validateWebSocketCommand,
  verifyWebSocketRoomToken,
} from "./security.js";
import type {
  FlareLobbyRoomParticipantRole,
  GatewayPrincipalEnvelope,
} from "./security.js";
import {
  createObservabilityContext,
  createObservabilitySink,
  observeOperation,
} from "./observability.js";
import type { FlareLobbyObservabilityContext } from "./observability.js";
import {
  deleteCustomRoomIndex,
  deleteCustomRoomInvitation,
} from "./custom-room-index.js";
import { DEFAULT_DISCONNECT_GRACE_PERIOD_MS } from "./room-constants.js";
import type { IRoomDurableObject } from "./room/IRoom.js";
import { executeTransition, writeRoomState } from "./room/RoomStateMachine.js";
import type {
  RoomWebSocketAttachment,
  RoomCreationRequest,
  RoomJoinRequest,
  RoomInitializationOptions,
  RoomParticipantJoinOptions,
  RoomParticipantJoinResult,
  RoomParticipantLeaveOptions,
  RoomParticipantLeaveResult,
  RoomParticipantDisconnectOptions,
  RoomParticipantOperationOptions,
  RoomSetReadyOptions,
  RoomSelectTeamOptions,
  RoomUpdateSettingsOptions,
  RoomTransferHostOptions,
  RoomKickOptions,
  RoomStartMatchOptions,
  RoomCloseOptions,
  RoomOperationResult,
  RoomStateTransitionOptions,
  RoomScheduledOperationOptions,
  RoomScheduledOperation,
  RoomProcessedCommandOptions,
  RoomProcessedCommand,
  RoomRow,
  ParticipantRow,
  ScheduledOperationRow,
} from "./room/RoomTypes.js";
import {
  ROOM_INDEX_UPSERT_OPERATION_KIND,
  ROOM_INDEX_DELETE_OPERATION_KIND,
  GAME_MESSAGE_EVENT,
  MAX_GAME_MESSAGE_NAME_LENGTH,
  ROOM_DISCONNECT_OPERATION_TYPE,
  ROOM_PROCESSED_COMMAND_CLEANUP_OPERATION_TYPE,
} from "./room/RoomConstants.js";
import {
  getRoomWebSocketTag,
  readWebSocketAttachment,
  createRoomSnapshotEvent,
  closeWebSocketSafely,
} from "./room/RoomProtocol.js";
import {
  isValidTimestamp,
  normalizeInitialization,
  normalizeParticipantJoinOptions,
  normalizeParticipantLeaveOptions,
  normalizeParticipantDisconnectOptions,
  assertJoinCredentials,
  parseParticipantLeaveResult,
  parseJsonValue,
  isNonEmptyString,
} from "./room/RoomInput.js";
import { isJsonObject } from "./json.js";
import type { RoomAuthConfig } from "./room/RoomAuth.js";
import {
  resolveGatewayPrincipal,
  authenticateParticipant,
  authenticateHost,
  assertActiveRoom,
  assertPlayerRole,
} from "./room/RoomAuth.js";
import { RoomPersistence } from "./room/RoomPersistence.js";
import { migrateRoomSchema, deleteRoomState } from "./room/RoomSchema.js";
import { RoomIndexSync } from "./room/RoomIndexSync.js";
import { RoomOperations } from "./room/RoomOperations.js";
import { RoomWebSocketHandler } from "./room/RoomWebSocketHandler.js";

export {
  DEFAULT_DISCONNECT_GRACE_PERIOD_MS,
  DEFAULT_EVENT_HISTORY_LIMIT,
  DEFAULT_FINISHED_ROOM_RETENTION_MS,
  DEFAULT_JOIN_TOKEN_TTL_MS,
  DEFAULT_PROCESSED_COMMAND_RETENTION_MS,
  DEFAULT_RESUME_TOKEN_TTL_MS,
} from "./room-constants.js";
export type { IRoomDurableObject } from "./room/IRoom.js";
export type * from "./room/RoomTypes.js";
export {
  getRoomWebSocketTag,
  getParticipantWebSocketTag,
  getPrincipalWebSocketTag,
  getRoleWebSocketTag,
  getResumeWebSocketTag,
  hasWebSocketProtocol,
} from "./room/RoomProtocol.js";
export {
  ROOM_INDEX_UPSERT_OPERATION_KIND,
  ROOM_INDEX_DELETE_OPERATION_KIND,
} from "./room/RoomConstants.js";
/**
 * 1 ルームを 1 Durable Object として扱う、SQLite-backed Durable Object です。
 *
 * 重要な状態はすべて SQLite に保存し、クラスプロパティには保持しません。
 * そのため、休眠やインスタンス再生成後も同じスナップショットを復元できます。
 */
export class RoomDurableObject
  extends DurableObject<Env>
  implements IRoomDurableObject
{
  private readonly persistence: RoomPersistence;
  private readonly indexSync: RoomIndexSync;
  private readonly operations: RoomOperations;
  private readonly sockets: RoomWebSocketHandler;
  private readonly auth: RoomAuthConfig;

  private authenticateParticipant(options: RoomParticipantOperationOptions) {
    return authenticateParticipant(
      this.auth,
      () => this.persistence.readRoomRow(),
      (id) => this.persistence.readParticipantById(id),
      options,
    );
  }

  public constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.auth = { tokenSecret: env.FLARE_LOBBY_TOKEN_SECRET };
    this.persistence = new RoomPersistence({
      storage: ctx.storage,
      now: () => Date.now(),
    });
    const readRoomRow = () => this.persistence.readRoomRow();
    const readParticipantById = (id: string) =>
      this.persistence.readParticipantById(id);
    const exec = (sql: string, ...args: SqlStorageValue[]) =>
      ctx.storage.sql.exec(sql, ...args);
    const synchronizeAlarm = () => this.persistence.synchronizeAlarm();
    this.indexSync = new RoomIndexSync({
      readRoomRow,
      readParticipantCounts: () => this.persistence.readParticipantCounts(),
      exec,
      synchronizeAlarm,
      FLARE_LOBBY_DB: env.FLARE_LOBBY_DB,
    });
    this.operations = new RoomOperations({
      persistence: this.persistence,
      exec,
      authenticateParticipant: (options) =>
        this.authenticateParticipant(options),
      authenticateHost: (options) =>
        authenticateHost(this.auth, readRoomRow, readParticipantById, options),
      broadcastRoomSnapshot: (snapshot) => this.broadcastRoomSnapshot(snapshot),
      enqueueCustomRoomIndexSync: () =>
        this.indexSync.enqueueCustomRoomIndexSync(),
    });
    this.sockets = new RoomWebSocketHandler(
      {
        operations: this,
        persistence: this.persistence,
        readWebSocketJoinToken,
        verifyWebSocketRoomToken,
        expireDisconnectedParticipant: async (room, id, at) => {
          const result = this.expireDisconnectedParticipant(room, id, at);
          if (result === "removed")
            await this.indexSync.enqueueCustomRoomIndexSync();
          return result;
        },
        issueResumeToken,
        ctx,
        sendProtocolMessage: this.sendProtocolMessage.bind(this),
        readWebSocketAttachment,
        closeWebSocketSafely,
        validateWebSocketCommand,
        sendWebSocketFailure: this.sendWebSocketFailure.bind(this),
        dispatchGameMessage: this.dispatchGameMessage.bind(this),
      },
      env,
    );

    // スキーマ初期化だけを入力ゲートで保護します。通常の RPC をここへ包まない
    // ことで、Room 単位の直列化と初期化処理の責務を分離します。
    this.ctx.blockConcurrencyWhile(async () => {
      migrateRoomSchema(this.ctx.storage.sql);
    });
  }

  /** Gateway から転送された WebSocket Upgrade を Hibernation API へ渡します。 */
  public override async fetch(request: Request): Promise<Response> {
    return this.sockets.handleFetch(request);
  }

  /** Hibernation 後を含む WebSocket の受信 Handler です。 */
  public override async webSocketMessage(
    webSocket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    return this.sockets.handleWebSocketMessage(webSocket, message);
  }

  /** 切断時は接続状態だけを更新し、参加者行を削除しません。 */
  public override async webSocketClose(
    webSocket: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): Promise<void> {
    return this.sockets.handleWebSocketClose(webSocket, code, reason, wasClean);
  }

  /** WebSocket エラー時も切断済み状態だけを記録します。 */
  public override async webSocketError(
    webSocket: WebSocket,
    error: unknown,
  ): Promise<void> {
    return this.sockets.handleWebSocketError(webSocket, error);
  }

  /** Gateway の署名済み主体だけを受け入れます。 */
  public async resolveGatewayPrincipal(
    gatewayPrincipal: GatewayPrincipalEnvelope,
  ) {
    return resolveGatewayPrincipal(this.auth, gatewayPrincipal);
  }

  /**
   * Room の永続状態を一度だけ作成します。
   *
   * 同じ Room ID に対する再実行では INSERT をやり直さず、保存済みのスナップ
   * ショットを返します。SQLite の入力ゲートにより、同時初期化でも二重作成を
   * 起こしません。
   */
  public async initialize(
    options: RoomInitializationOptions,
  ): Promise<RoomSnapshot> {
    return (await this.initializeRoom(options)).snapshot;
  }

  /** 作成条件と初回応答を Room 本体と同時に確定します。 */
  public async initializeCustomRoom(
    options: RoomInitializationOptions,
    creation: RoomCreationRequest,
  ): Promise<RoomProcessedCommand | null> {
    return (await this.initializeRoom(options, creation)).command;
  }

  private async initializeRoom(
    options: RoomInitializationOptions,
    creation?: RoomCreationRequest,
  ) {
    const context =
      options.observability ?? createObservabilityContext(undefined);
    const sink = createObservabilitySink(this.env.FLARE_LOBBY_ANALYTICS);

    return observeOperation(
      sink,
      context,
      options.room.kind === "match"
        ? "room.match.initialize"
        : "room.initialize",
      async () => {
        const normalized = await normalizeInitialization(options);
        const existing = this.persistence.readRoomRow();

        if (existing !== undefined) {
          if (existing.roomId !== normalized.roomId) {
            throw new FlareLobbyError("CONFLICT", {
              message: "Room Durable Object の識別子が既存状態と一致しません。",
            });
          }

          const snapshot = this.persistence.readSnapshot();

          /* istanbul ignore next -- 直前に書き込んだ状態を読むため、欠落は起きない防御です。 */
          if (snapshot === null) {
            throw new FlareLobbyError("CONNECTION_FAILED");
          }

          // 同時再送では先着の結果だけを返し、保持期限後に別条件で再作成しない。
          const command = creation
            ? await this.persistence.getProcessedCommand(creation.requestId)
            : null;
          await this.indexSync.enqueueCustomRoomIndexSync();
          return { snapshot, command };
        }

        const result = this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec(
            `INSERT INTO flarelobby_rooms (
          singleton_id,
          room_id,
          kind,
          invitation_code,
          visibility,
          match_id,
          pool_json,
          settings_json,
          metadata_json,
          state,
          state_started_at,
          revision,
          host_participant_id,
          host_player_id,
          max_players,
          max_spectators,
          minimum_players,
          require_all_players_ready,
          join_method,
          join_password_salt,
          join_password_hash,
          finished_room_retention_ms,
          resume_token_ttl_ms,
          disconnect_grace_period_ms,
          event_history_limit,
          processed_command_retention_ms,
          created_at
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            normalized.roomId,
            normalized.kind,
            normalized.invitationCode,
            normalized.visibility,
            normalized.matchId,
            normalized.poolJson,
            normalized.settingsJson,
            normalized.metadataJson,
            normalized.hostParticipantId,
            normalized.hostPlayerId,
            normalized.maxPlayers,
            normalized.maxSpectators,
            normalized.minimumPlayers,
            normalized.requireAllPlayersReady ? 1 : 0,
            normalized.joinMethod,
            normalized.joinPasswordSalt,
            normalized.joinPasswordHash,
            normalized.finishedRoomRetentionMs,
            normalized.resumeTokenTtlMs,
            normalized.disconnectGracePeriodMs,
            normalized.eventHistoryLimit,
            normalized.processedCommandRetentionMs,
            Date.now(),
          );

          for (const participant of normalized.participants) {
            this.ctx.storage.sql.exec(
              `INSERT INTO flarelobby_room_participants (
            participant_id,
            kind,
            player_id,
            team_id,
            ready,
            joined_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
              participant.participantId,
              participant.kind,
              participant.playerId,
              participant.teamId,
              participant.ready ? 1 : 0,
              Date.now(),
            );
            this.scheduleInitialConnection(
              participant.participantId,
              normalized.disconnectGracePeriodMs,
            );
          }

          for (const teamId of normalized.teams) {
            this.ctx.storage.sql.exec(
              "INSERT INTO flarelobby_room_teams (team_id) VALUES (?)",
              teamId,
            );
          }

          const snapshot = this.persistence.readSnapshot();

          /* istanbul ignore next -- 直前に書き込んだ状態を読むため、欠落は起きない防御です。 */
          if (snapshot === null) {
            throw new FlareLobbyError("CONNECTION_FAILED");
          }

          if (!creation) return { snapshot, command: null };
          if (
            normalized.kind !== "custom" ||
            !isNonEmptyString(creation.joinToken) ||
            !isNonEmptyString(creation.websocketUrl)
          )
            throw new FlareLobbyError("INVALID_PAYLOAD");
          const { command } = this.persistence.writeProcessedCommand({
            requestId: creation.requestId,
            command: "custom_room.create",
            payload: creation.payload,
            result: {
              roomId: normalized.roomId,
              participantId: normalized.hostParticipantId,
              role: "player",
              joinMethod: normalized.joinMethod,
              invitationCode:
                normalized.joinMethod === "invitation"
                  ? normalized.invitationCode
                  : null,
              joinToken: creation.joinToken,
              websocketUrl: creation.websocketUrl,
              snapshot: snapshot as unknown as JsonValue,
            },
          });
          return { snapshot, command };
        });
        if (normalized.participants.length || creation)
          await this.persistence.synchronizeAlarm();
        await this.indexSync.enqueueCustomRoomIndexSync();
        return result;
      },
    );
  }

  private scheduleInitialConnection(
    participantId: string,
    graceMs: number,
  ): void {
    // 再接続猶予 0 でも HTTP 応答から最初の接続までの時間は確保する。
    const now = Date.now();
    this.persistence.writeParticipantDisconnectOperation(
      participantId,
      new Date(now).toISOString(),
      now + Math.max(DEFAULT_DISCONNECT_GRACE_PERIOD_MS, graceMs),
    );
  }

  /** 永続化された最新の読み取り専用スナップショットを返します。 */
  public async getSnapshot(): Promise<RoomSnapshot | null> {
    return this.persistence.readSnapshot();
  }

  /** 後続の Gateway 実装からも意味が明確になるスナップショット別名です。 */
  public async getRoomSnapshot(): Promise<RoomSnapshot | null> {
    return this.persistence.readSnapshot();
  }

  /**
   * 認証済み主体を Room のプレイヤーまたは観戦者として参加させます。
   *
   * Durable Object の入力ゲート内で既存参加者、役割別定員、INSERT を
   * 連続して処理するため、同時要求でも定員を超えません。同じ主体の同じ
   * 役割による再送は既存参加者を返し、参加者を増やしません。
   */
  public async join(
    options: RoomParticipantJoinOptions,
  ): Promise<RoomParticipantJoinResult> {
    return this.joinRoom(options);
  }

  public async joinCustomRoom(
    options: RoomParticipantJoinOptions,
    request: RoomJoinRequest,
  ): Promise<RoomProcessedCommand> {
    return this.joinRoom(options, request);
  }

  private joinRoom(
    options: RoomParticipantJoinOptions,
  ): Promise<RoomParticipantJoinResult>;
  private joinRoom(
    options: RoomParticipantJoinOptions,
    request: RoomJoinRequest,
  ): Promise<RoomProcessedCommand>;
  private async joinRoom(
    options: RoomParticipantJoinOptions,
    request?: RoomJoinRequest,
  ) {
    const context =
      options.observability ?? createObservabilityContext(undefined);
    const sink = createObservabilitySink(this.env.FLARE_LOBBY_ANALYTICS);

    return observeOperation(sink, context, "room.join", async () => {
      const principal = await this.resolveGatewayPrincipal(
        options.gatewayPrincipal,
      );

      if (principal === null) {
        throw new FlareLobbyError("UNAUTHENTICATED");
      }

      const normalized = normalizeParticipantJoinOptions(options);
      if (request) {
        const replay = await this.persistence.getProcessedCommand(
          request.requestId,
        );
        if (replay) return replay;
      }
      const room = this.persistence.readRoomRow();

      if (room === undefined) {
        throw new FlareLobbyError("CONFLICT", {
          message: "初期化されていない Room へ参加できません。",
        });
      }

      if (room.kind !== "custom" || room.joinMethod === null) {
        throw new FlareLobbyError("CONFLICT", {
          message: "カスタムルーム以外へ参加できません。",
        });
      }

      if (room.state === "finished") {
        throw new FlareLobbyError("ROOM_FINISHED");
      }

      if (room.state !== "waiting") {
        throw new FlareLobbyError("CONFLICT", {
          message: "待機中ではない Room へ参加できません。",
        });
      }

      await assertJoinCredentials(room, normalized);

      const existing = this.persistence.readParticipantByPlayerId(
        principal.playerId,
      );
      const participantId =
        existing?.participantId ?? `participant-${crypto.randomUUID()}`;
      const token =
        request &&
        (await issueJoinToken(this.env.FLARE_LOBBY_TOKEN_SECRET, {
          principal,
          roomId: room.roomId,
          participantId,
          role: normalized.role,
          expiresAt: Date.now() + request.joinTokenTtlMs,
        }));
      if (token && !token.ok) throw token.error;

      // 認証情報の検証・署名中に別の要求が参加や退出を確定できる。
      const result = this.ctx.storage.transactionSync(() => {
        if (request) {
          const replay = this.persistence.readProcessedCommand(
            request.requestId,
          );
          if (replay) return { value: replay.value, event: undefined };
        }
        const current = this.persistence.readRoomRow();
        if (current?.state === "finished")
          throw new FlareLobbyError("ROOM_FINISHED");
        if (current?.state !== "waiting" || current.roomId !== room.roomId)
          throw new FlareLobbyError("CONFLICT");
        const member = this.persistence.readParticipantByPlayerId(
          principal.playerId,
        );
        if (
          member?.participantId !== existing?.participantId ||
          (member && member.kind !== normalized.role)
        )
          throw new FlareLobbyError("CONFLICT");
        if (!member) {
          const limit =
            normalized.role === "player" ? room.maxPlayers : room.maxSpectators;
          const count = this.ctx.storage.sql
            .exec<{ count: number }>(
              "SELECT COUNT(*) AS count FROM flarelobby_room_participants WHERE kind = ?",
              normalized.role,
            )
            .one().count;

          if (limit === null || count >= limit) {
            throw new FlareLobbyError("ROOM_FULL");
          }

          this.ctx.storage.sql.exec(
            `INSERT INTO flarelobby_room_participants (
        participant_id,
        kind,
        player_id,
        team_id,
        ready,
        joined_at
      ) VALUES (?, ?, ?, NULL, 0, ?)`,
            participantId,
            normalized.role,
            principal.playerId,
            Date.now(),
          );
          this.scheduleInitialConnection(
            participantId,
            room.disconnectGracePeriodMs,
          );
          this.persistence.incrementRevision(current.revision);
        }
        const snapshot = this.persistence.readRequiredSnapshot();
        const joined = { participantId, role: normalized.role, snapshot };
        const value =
          request && token
            ? this.persistence.writeProcessedCommand({
                requestId: request.requestId,
                command: "custom_room.join",
                payload: request.payload,
                result: {
                  ...joined,
                  snapshot: snapshot as unknown as JsonValue,
                  roomId: room.roomId,
                  joinToken: token.value,
                  websocketUrl: request.websocketUrl,
                },
              }).command
            : joined;
        const event = member ? undefined : createRoomSnapshotEvent(snapshot);
        if (event) this.persistence.recordRoomEvent(event);
        return { value, event };
      });
      if (result.event) this.broadcastProtocolMessage(result.event);
      if (request || result.event) await this.persistence.synchronizeAlarm();
      if (result.event) await this.indexSync.enqueueCustomRoomIndexSync();
      return result.value;
    });
  }

  /** `join()` の意味を明示する別名です。 */
  public async joinParticipant(
    options: RoomParticipantJoinOptions,
  ): Promise<RoomParticipantJoinResult> {
    return this.join(options);
  }

  /**
   * 指定された参加者を明示的に退出させます。
   *
   * 退出では参加者行を削除するため、準備状態とチーム所属も同時に失われます。
   * 通信切断はこの RPC を呼ばない限り退出になりません。ホストが退出する場合は
   * 参加時刻が最も古いプレイヤーへ自動移譲し、移譲先がなければ Room を閉鎖します。
   */
  public async leave(
    options: RoomParticipantLeaveOptions,
  ): Promise<RoomParticipantLeaveResult> {
    const principal = await this.resolveGatewayPrincipal(
      options.gatewayPrincipal,
    );

    if (principal === null) {
      throw new FlareLobbyError("UNAUTHENTICATED");
    }

    const normalized = normalizeParticipantLeaveOptions(options);

    if (normalized.requestId !== null) {
      const existing = this.persistence.readProcessedCommand(
        normalized.requestId,
      );

      if (existing !== null) {
        if (
          existing.value.command !== "custom_room.leave" ||
          existing.payloadJson !== normalized.requestPayloadJson
        ) {
          throw new FlareLobbyError("CONFLICT", {
            message: "同じ requestId に異なる退出条件を指定できません。",
          });
        }

        return parseParticipantLeaveResult(existing.value.result);
      }
    }

    const room = this.persistence.readRoomRow();

    if (room === undefined) {
      throw new FlareLobbyError("CONFLICT", {
        message: "初期化されていない Room から退出できません。",
      });
    }

    if (room.state === "finished") {
      throw new FlareLobbyError("ROOM_FINISHED");
    }

    const participant = this.persistence.readParticipantById(
      normalized.participantId,
    );

    if (
      participant === undefined ||
      participant.playerId !== principal.playerId ||
      (normalized.role !== null && normalized.role !== participant.kind)
    ) {
      throw new FlareLobbyError("FORBIDDEN");
    }

    if (!this.applyDeparture(room, participant)) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "終了時刻と保持期間から安全な期限を計算できません。",
      });
    }
    const snapshot = this.persistence.readRequiredSnapshot();

    const result: RoomParticipantLeaveResult = {
      participantId: participant.participantId,
      role: participant.kind,
      snapshot,
    };

    this.broadcastRoomSnapshot(snapshot);

    if (normalized.requestId !== null) {
      await this.persistence.recordProcessedCommand({
        requestId: normalized.requestId,
        command: "custom_room.leave",
        payload: parseJsonValue(normalized.requestPayloadJson),
        result: result as unknown as JsonValue,
      });
    }

    await this.indexSync.enqueueCustomRoomIndexSync();

    await this.persistence.synchronizeAlarm();

    return result;
  }

  /** `leave()` の意味を明示する別名です。 */
  public async leaveParticipant(
    options: RoomParticipantLeaveOptions,
  ): Promise<RoomParticipantLeaveResult> {
    return this.leave(options);
  }

  /** 通信切断を参加猶予へ移し、現在のスナップショットを返します。 */
  public async disconnect(
    options: RoomParticipantDisconnectOptions,
  ): Promise<RoomSnapshot> {
    const principal = await this.resolveGatewayPrincipal(
      options.gatewayPrincipal,
    );

    if (principal === null) {
      throw new FlareLobbyError("UNAUTHENTICATED");
    }

    const normalized = normalizeParticipantDisconnectOptions(options);
    const participant = this.persistence.readParticipantById(
      normalized.participantId,
    );

    if (
      participant === undefined ||
      participant.playerId !== principal.playerId ||
      (normalized.role !== null && normalized.role !== participant.kind)
    ) {
      throw new FlareLobbyError("FORBIDDEN");
    }

    await this.persistence.scheduleParticipantDisconnect(
      participant.participantId,
      normalized.at,
    );

    const snapshot = this.persistence.readSnapshot();

    /* istanbul ignore next -- 直前に書き込んだ状態を読むため、欠落は起きない防御です。 */
    if (snapshot === null) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    return snapshot;
  }

  /** 参加者本人の準備状態を変更します。 */
  public async setReady(
    options: RoomSetReadyOptions,
  ): Promise<RoomOperationResult> {
    return this.operations.setReady(options);
  }

  /** 参加者本人のチーム選択を変更します。 */
  public async selectTeam(
    options: RoomSelectTeamOptions,
  ): Promise<RoomOperationResult> {
    return this.operations.selectTeam(options);
  }

  /** ホストがルーム設定を更新します。設定は既存オブジェクトへ浅くマージします。 */
  public async updateSettings(
    options: RoomUpdateSettingsOptions,
  ): Promise<RoomOperationResult> {
    return this.operations.updateSettings(options);
  }

  /** ホストを別のプレイヤーへ明示的に移譲します。 */
  public async transferHost(
    options: RoomTransferHostOptions,
  ): Promise<RoomOperationResult> {
    return this.operations.transferHost(options);
  }

  /** ホストが参加者を強制退出させます。 */
  public async kick(options: RoomKickOptions): Promise<RoomOperationResult> {
    return this.operations.kick(options);
  }

  /** 開始条件を検証し、Room を対戦中へ進めます。 */
  public async startMatch(
    options: RoomStartMatchOptions,
  ): Promise<RoomOperationResult> {
    return this.operations.startMatch(options);
  }

  /** ホストが Room を終了済みにします。 */
  public async close(options: RoomCloseOptions): Promise<RoomOperationResult> {
    return this.operations.close(options);
  }

  /** `close()` の説明的な別名です。 */
  public async closeRoom(
    options: RoomCloseOptions,
  ): Promise<RoomOperationResult> {
    return this.close(options);
  }

  /**
   * Room の状態を許可された次の状態へ進めます。
   *
   * `waiting -> preparing -> in_progress -> finished` と、`waiting -> finished`
   * だけを許可します。同じ状態への再送は冪等に現在のスナップショットを返し、
   * 終了済み状態からの変更は常に拒否します。
   */
  public async transition(
    target: RoomStatus | RoomStateTransitionOptions,
    occurredAt?: Timestamp,
  ): Promise<RoomSnapshot> {
    const { snapshot } = await executeTransition(
      {
        readRoomRow: () => this.persistence.readRoomRow(),
        exec: (sql, ...args) => this.ctx.storage.sql.exec(sql, ...args),
        synchronizeAlarm: () => this.persistence.synchronizeAlarm(),
        readSnapshot: () => this.persistence.readSnapshot(),
        broadcastRoomSnapshot: (snapshot) =>
          this.broadcastRoomSnapshot(snapshot),
        enqueueCustomRoomIndexSync: () =>
          this.indexSync.enqueueCustomRoomIndexSync(),
        getFinishedRoomRetentionMs: () =>
          this.persistence.readRoomRow()?.finishedRoomRetentionMs ?? 0,
      },
      target,
      occurredAt,
    );
    return snapshot;
  }

  /** オブジェクト形式の状態遷移 RPC です。文字列形式も後方互換に受け付けます。 */
  public async transitionState(
    target: RoomStatus | RoomStateTransitionOptions,
    occurredAt?: Timestamp,
  ): Promise<RoomSnapshot> {
    return this.transition(target, occurredAt);
  }

  /** Room 単位の期限処理を保存し、最も近い期限を Alarm へ反映します。 */
  public async scheduleOperation(
    options: RoomScheduledOperationOptions,
  ): Promise<RoomScheduledOperation> {
    return this.persistence.scheduleOperation(options);
  }

  /** `scheduleOperation()` の意味を明示する別名です。 */
  public async scheduleDeadline(
    options: RoomScheduledOperationOptions,
  ): Promise<RoomScheduledOperation> {
    return this.persistence.scheduleOperation(options);
  }

  /** 期限処理を取り消し、必要なら次の期限へ Alarm を移します。 */
  public async cancelScheduledOperation(operationId: string): Promise<boolean> {
    return this.persistence.cancelScheduledOperation(operationId);
  }

  /** 現在保存されている期限処理を確認します。 */
  public async listScheduledOperations(): Promise<
    readonly RoomScheduledOperation[]
  > {
    return this.persistence.readScheduledOperations();
  }

  /** テストと運用診断向けに、現在の単一 Alarm の時刻を返します。 */
  public async getNextAlarm(): Promise<number | null> {
    return this.persistence.getNextAlarm();
  }

  /**
   * 処理済みコマンドを保存します。同じ requestId と同じ入力なら既存結果を
   * 返し、入力が異なる再利用は競合として拒否します。
   */
  public async recordProcessedCommand(
    options: RoomProcessedCommandOptions,
  ): Promise<RoomProcessedCommand> {
    return this.persistence.recordProcessedCommand(options);
  }

  /** requestId に紐付く処理済みコマンドを返します。 */
  public async getProcessedCommand(
    requestId: string,
  ): Promise<RoomProcessedCommand | null> {
    return this.persistence.getProcessedCommand(requestId);
  }
  /** 内部メソッド: テスト用の直接呼び出し（内部結合状態で参加処理） */
  public async internalJoinParticipant(
    _room: RoomRow,
    _participant: ParticipantRow,
    _role: FlareLobbyRoomParticipantRole,
    _attachment: RoomWebSocketAttachment,
    _isResume: boolean,
    _context: FlareLobbyObservabilityContext,
  ): Promise<RoomSnapshot> {
    return this.persistence.readRequiredSnapshot();
  }

  /** 内部メソッド: テスト用の直接呼び出し（内部結合状態で退出処理） */
  public async internalLeaveParticipant(
    _room: RoomRow,
    _participantId: string,
    options: RoomParticipantLeaveOptions,
  ): Promise<RoomSnapshot> {
    // 共有の leave フローへ委譲し、参加者削除・ホスト移譲・リビジョン更新・
    // custom_room.leave の冪等性記録を単一経路で行います。requestId の省略を
    // 空文字へフォールバックしたり、誤ったコマンドを記録したりしません。
    const result = await this.leave(options);
    return result.snapshot;
  }

  /** 型参照用 */
  public get [Symbol.toStringTag](): "IRoomDurableObject" {
    return "IRoomDurableObject";
  }

  /** Alarm が期限到来した処理を冪等に実行し、次の期限へ再設定します。 */
  public override async alarm(): Promise<void> {
    const now = Date.now();
    const dueOperations = this.ctx.storage.sql
      .exec<ScheduledOperationRow>(
        `SELECT
          operation_id AS operationId,
          due_at AS dueAt,
          kind,
          payload_json AS payloadJson
         FROM flarelobby_room_scheduled_operations
         WHERE due_at <= ?
         ORDER BY due_at ASC, operation_id ASC`,
        now,
      )
      .toArray();

    let roomDeleted = false;

    for (const operation of dueOperations) {
      if (
        operation.kind === ROOM_INDEX_UPSERT_OPERATION_KIND ||
        operation.kind === ROOM_INDEX_DELETE_OPERATION_KIND
      ) {
        await this.indexSync.processCustomRoomIndexOperation(operation);
        continue;
      }

      if (operation.kind === "room_retention") {
        const room = this.persistence.readRoomRow();
        if (room?.state === "finished") {
          try {
            if (room.kind === "custom" && room.visibility === "public") {
              await deleteCustomRoomIndex(this.env.FLARE_LOBBY_DB, room.roomId);
            }
            if (room.kind === "custom" && room.joinMethod === "invitation") {
              await deleteCustomRoomInvitation(
                this.env.FLARE_LOBBY_DB,
                room.roomId,
              );
            }
            deleteRoomState(this.ctx.storage.sql);
            roomDeleted = true;
            break;
          } catch {
            this.indexSync.rescheduleCustomRoomIndexOperation(operation);
            continue;
          }
        }

        // 状態が戻ることは通常ありませんが、古い予約が残っていても
        // アクティブな Room を削除しないように期限だけを破棄します。
        this.ctx.storage.sql.exec(
          "DELETE FROM flarelobby_room_scheduled_operations WHERE operation_id = ?",
          operation.operationId,
        );
        continue;
      }

      const payload = parseJsonValue(operation.payloadJson);

      if (
        isJsonObject(payload) &&
        payload["type"] === ROOM_DISCONNECT_OPERATION_TYPE
      ) {
        const participantId = payload["participantId"];
        const disconnectedAt = payload["disconnectedAt"];

        if (
          isNonEmptyString(participantId) &&
          isValidTimestamp(disconnectedAt)
        ) {
          const result = this.expireDisconnectedParticipant(
            this.persistence.readRoomRow(),
            participantId,
            disconnectedAt,
          );

          if (result === "deferred") {
            continue;
          }
          if (result === "removed") {
            await this.indexSync.enqueueCustomRoomIndexSync();
            continue;
          }
        }

        this.ctx.storage.sql.exec(
          "DELETE FROM flarelobby_room_scheduled_operations WHERE operation_id = ?",
          operation.operationId,
        );
        continue;
      }

      if (
        isJsonObject(payload) &&
        payload["type"] === ROOM_PROCESSED_COMMAND_CLEANUP_OPERATION_TYPE
      ) {
        this.persistence.purgeExpiredProcessedCommands(now);
        const nextExpiry = this.ctx.storage.sql
          .exec<{ nextExpiresAt: number | null }>(
            "SELECT MIN(expires_at) AS nextExpiresAt FROM flarelobby_processed_commands",
          )
          .one().nextExpiresAt;

        if (nextExpiry === null) {
          this.ctx.storage.sql.exec(
            "DELETE FROM flarelobby_room_scheduled_operations WHERE operation_id = ?",
            operation.operationId,
          );
        } else {
          this.ctx.storage.sql.exec(
            `UPDATE flarelobby_room_scheduled_operations
             SET due_at = ?, payload_json = ?
             WHERE operation_id = ?`,
            nextExpiry,
            JSON.stringify({
              type: ROOM_PROCESSED_COMMAND_CLEANUP_OPERATION_TYPE,
            }),
            operation.operationId,
          );
        }
        continue;
      }

      // marker/noop は実行済みとして削除します。削除を状態変更と同じ
      // ストレージゲート内で行うため、Alarm の再試行でも二重処理になりません。
      this.ctx.storage.sql.exec(
        "DELETE FROM flarelobby_room_scheduled_operations WHERE operation_id = ?",
        operation.operationId,
      );
    }

    if (roomDeleted) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    await this.persistence.synchronizeAlarm();
  }

  private expireDisconnectedParticipant(
    room: RoomRow | undefined,
    participantId: string,
    disconnectedAt: Timestamp,
  ): "removed" | "deferred" | "noop" {
    if (room === undefined || room.state === "finished") {
      return "noop";
    }

    const participant = this.persistence.readParticipantById(participantId);

    if (participant === undefined) {
      return "noop";
    }

    const activeConnections = this.ctx.storage.sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count
         FROM flarelobby_room_connections
         WHERE room_id = ?
           AND participant_id = ?
           AND disconnected_at IS NULL
           AND invalidated_at IS NULL`,
        room.roomId,
        participantId,
      )
      .one().count;

    if (activeConnections > 0) {
      return "noop";
    }

    const latestDisconnectedAt = this.ctx.storage.sql
      .exec<{ disconnectedAt: string | null }>(
        `SELECT MAX(disconnected_at) AS disconnectedAt
         FROM flarelobby_room_connections
         WHERE room_id = ?
           AND participant_id = ?
           AND disconnected_at IS NOT NULL
           AND invalidated_at IS NULL`,
        room.roomId,
        participantId,
      )
      .one().disconnectedAt;
    const effectiveDisconnectedAt = latestDisconnectedAt ?? disconnectedAt;
    const effectiveDisconnectedAtMs = Date.parse(effectiveDisconnectedAt);
    const dueAt = effectiveDisconnectedAtMs + room.disconnectGracePeriodMs;

    if (
      !Number.isFinite(effectiveDisconnectedAtMs) ||
      !Number.isSafeInteger(dueAt)
    ) {
      return "noop";
    }

    if (dueAt > Date.now()) {
      this.persistence.writeParticipantDisconnectOperation(
        participantId,
        effectiveDisconnectedAt,
        dueAt,
      );
      return "deferred";
    }

    if (!this.applyDeparture(room, participant)) return "noop";
    this.broadcastRoomSnapshot(this.persistence.readRequiredSnapshot());
    return "removed";
  }

  /** 退出・切断回収とも、削除する前に移譲先と保持期限を確定する。 */
  private applyDeparture(room: RoomRow, participant: ParticipantRow): boolean {
    const hostIsLeaving = room.hostParticipantId === participant.participantId;
    const successor = hostIsLeaving
      ? this.persistence.readOldestPlayerParticipant(participant.participantId)
      : undefined;
    const finishedAt = new Date().toISOString();
    const retentionDueAt =
      (hostIsLeaving && successor === undefined) ||
      (room.kind === "match" &&
        participant.kind === "player" &&
        this.persistence.readPlayerCounts().total === 1)
        ? Date.parse(finishedAt) + room.finishedRoomRetentionMs
        : undefined;

    if (retentionDueAt !== undefined && !Number.isSafeInteger(retentionDueAt))
      return false;
    this.persistence.removeParticipant(participant.participantId);
    if (successor !== undefined) this.persistence.setHost(successor);
    if (retentionDueAt !== undefined) {
      // 移譲先がない場合は終了後も履歴上の host を保持する。
      writeRoomState(
        this.ctx.storage.sql,
        "finished",
        finishedAt,
        room.revision + 1,
        retentionDueAt,
      );
    } else {
      this.persistence.incrementRevision(room.revision);
    }
    return true;
  }

  private async dispatchGameMessage(
    attachment: RoomWebSocketAttachment,
    gatewayPrincipal: GatewayPrincipalEnvelope,
    command: ClientCommandEnvelope,
    requestId: string,
  ): Promise<JsonValue> {
    const actor = await this.authenticateParticipant({
      gatewayPrincipal,
      participantId: attachment.participantId,
    });

    if (actor.participant.kind !== attachment.role) {
      /* istanbul ignore next -- トークンと参加者行は同一由来のため、不一致は起きない防御です。 */
      throw new FlareLobbyError("FORBIDDEN");
    }

    assertActiveRoom(actor.room);

    if (command.command.startsWith("room.")) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "未知の Room コマンドです。",
      });
    }

    assertPlayerRole(actor.participant.kind);

    if (command.command.length > MAX_GAME_MESSAGE_NAME_LENGTH) {
      throw new FlareLobbyError("INVALID_PAYLOAD");
    }

    const existing = this.persistence.readProcessedCommand(requestId);

    if (existing !== null) {
      if (
        existing.value.command !== command.command ||
        JSON.stringify(existing.value.payload) !==
          JSON.stringify(command.payload)
      ) {
        throw new FlareLobbyError("CONFLICT", {
          message: "同じ requestId に異なるゲームメッセージを指定できません。",
        });
      }

      return existing.value.result;
    }

    await this.persistence.recordProcessedCommand({
      requestId,
      command: command.command,
      payload: command.payload,
      result: null,
    });
    this.broadcastGameMessage(attachment, command);
    return null;
  }

  private sendWebSocketFailure(
    webSocket: WebSocket,
    error: FlareLobbyError,
  ): void {
    const failure: ServerFailureEnvelope = {
      protocolVersion: PROTOCOL_VERSION,
      kind: "failure",
      requestId: error.requestId ?? null,
      error: error.toJSON(),
    };

    if (!this.sendProtocolMessage(webSocket, failure)) {
      closeWebSocketSafely(webSocket, 1011, "失敗応答を送信できません。");
    }
  }

  private sendProtocolMessage(
    webSocket: WebSocket,
    message: ProtocolMessage,
  ): boolean {
    const encoded = encodeProtocolMessage(message);

    /* istanbul ignore next -- 内部生成メッセージは符号化可能なため、失敗は起きない防御です。 */
    if (!encoded.ok) {
      return false;
    }

    try {
      webSocket.send(encoded.value);
      return true;
    } catch {
      /* istanbul ignore next -- 送信競合のタイミングのみ到達するため、通常テストでは起きない防御です。 */
      return false;
    }
  }

  private broadcastRoomSnapshot(snapshot: RoomSnapshot): void {
    const event = createRoomSnapshotEvent(snapshot);
    this.persistence.recordRoomEvent(event);
    this.broadcastProtocolMessage(event);
  }

  private broadcastGameMessage(
    attachment: RoomWebSocketAttachment,
    command: ClientCommandEnvelope,
  ): void {
    const room = this.persistence.readRoomRow();

    if (room === undefined) {
      return;
    }

    const message: ServerEventEnvelope = {
      protocolVersion: PROTOCOL_VERSION,
      kind: "event",
      event: GAME_MESSAGE_EVENT,
      revision: room.revision,
      payload: {
        name: command.command,
        payload: command.payload,
        sender: {
          participantId: attachment.participantId,
          role: attachment.role,
        },
      },
    };

    this.broadcastProtocolMessage(message);
  }

  private broadcastProtocolMessage(message: ProtocolMessage): void {
    const encoded = encodeProtocolMessage(message);

    /* istanbul ignore next -- 内部生成メッセージは符号化可能なため、失敗は起きない防御です。 */
    if (!encoded.ok) {
      return;
    }

    const roomId = getRoomWebSocketTag(
      this.persistence.readRoomRow()?.roomId ?? "",
    );

    // 退出・kick 後は通知前に旧接続を閉じる。休眠復帰後も SQLite の正本で判定する。
    const active = new Set(
      this.ctx.storage.sql
        .exec<{ resumeId: string }>(
          `SELECT resume_id AS resumeId FROM flarelobby_room_connections WHERE invalidated_at IS NULL AND disconnected_at IS NULL`,
        )
        .toArray()
        .map((row) => row.resumeId),
    );
    for (const webSocket of this.ctx.getWebSockets(roomId)) {
      const attachment = readWebSocketAttachment(webSocket);
      if (!attachment || !active.has(attachment.resumeId)) {
        closeWebSocketSafely(webSocket, 1008, "参加を終了しました。");
        continue;
      }
      try {
        webSocket.send(encoded.value);
      } catch {
        closeWebSocketSafely(webSocket, 1011, "イベントを送信できません。");
      }
    }
  }
}
