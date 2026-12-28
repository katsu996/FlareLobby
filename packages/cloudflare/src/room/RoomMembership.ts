import { FlareLobbyError } from "@flarelobby/core";
import type {
  JsonValue,
  RoomSnapshot,
  ProtocolMessage,
  Timestamp,
} from "@flarelobby/core";
import { issueJoinToken } from "../security.js";
import {
  createObservabilityContext,
  createObservabilitySink,
  observeOperation,
} from "../observability.js";
import { DEFAULT_DISCONNECT_GRACE_PERIOD_MS } from "../room-constants.js";
import { roomRetentionDueAt, writeRoomState } from "./RoomStateMachine.js";
import type {
  RoomJoinRequest,
  RoomParticipantJoinOptions,
  RoomParticipantJoinResult,
  RoomParticipantLeaveOptions,
  RoomParticipantLeaveResult,
  RoomParticipantDisconnectOptions,
  RoomProcessedCommand,
  RoomRow,
  ParticipantRow,
} from "./RoomTypes.js";
import { createRoomSnapshotEvent } from "./RoomProtocol.js";
import {
  normalizeParticipantJoinOptions,
  normalizeParticipantLeaveOptions,
  normalizeParticipantDisconnectOptions,
  assertJoinCredentials,
  parseParticipantLeaveResult,
  parseJsonValue,
} from "./RoomInput.js";
import { resolveGatewayPrincipal } from "./RoomAuth.js";
import { RoomPersistence } from "./RoomPersistence.js";
import { RoomIndexSync } from "./RoomIndexSync.js";

export class RoomMembership {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly env: Env,
    private readonly persistence: RoomPersistence,
    private readonly indexSync: RoomIndexSync,
    private readonly broadcastProtocolMessage: (
      message: ProtocolMessage,
    ) => void,
    private readonly broadcastRoomSnapshot: (snapshot: RoomSnapshot) => void,
  ) {}
  public scheduleInitialConnection(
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

  public joinRoom(
    options: RoomParticipantJoinOptions,
  ): Promise<RoomParticipantJoinResult>;
  public joinRoom(
    options: RoomParticipantJoinOptions,
    request: RoomJoinRequest,
  ): Promise<RoomProcessedCommand>;
  public async joinRoom(
    options: RoomParticipantJoinOptions,
    request?: RoomJoinRequest,
  ) {
    const context =
      options.observability ?? createObservabilityContext(undefined);
    const sink = createObservabilitySink(this.env.FLARE_LOBBY_ANALYTICS);

    return observeOperation(sink, context, "room.join", async () => {
      const principal = await resolveGatewayPrincipal(
        { tokenSecret: this.env.FLARE_LOBBY_TOKEN_SECRET },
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
      const result = this.storage.transactionSync(() => {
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
          const count = this.storage.sql
            .exec<{ count: number }>(
              "SELECT COUNT(*) AS count FROM flarelobby_room_participants WHERE kind = ?",
              normalized.role,
            )
            .one().count;

          if (limit === null || count >= limit) {
            throw new FlareLobbyError("ROOM_FULL");
          }

          this.storage.sql.exec(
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

  public async leave(
    options: RoomParticipantLeaveOptions,
  ): Promise<RoomParticipantLeaveResult> {
    const principal = await resolveGatewayPrincipal(
      { tokenSecret: this.env.FLARE_LOBBY_TOKEN_SECRET },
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

    this.applyDeparture(room, participant);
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

  public async disconnect(
    options: RoomParticipantDisconnectOptions,
  ): Promise<RoomSnapshot> {
    const principal = await resolveGatewayPrincipal(
      { tokenSecret: this.env.FLARE_LOBBY_TOKEN_SECRET },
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

  public expireDisconnectedParticipant(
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

    const activeConnections = this.storage.sql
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

    const latestDisconnectedAt = this.storage.sql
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

    try {
      this.applyDeparture(room, participant);
    } catch (error) {
      if (error instanceof FlareLobbyError && error.code === "INVALID_PAYLOAD")
        return "noop";
      throw error;
    }
    this.broadcastRoomSnapshot(this.persistence.readRequiredSnapshot());
    return "removed";
  }

  /** 退出・切断回収とも、削除する前に移譲先と保持期限を確定する。 */
  private applyDeparture(room: RoomRow, participant: ParticipantRow): void {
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
        ? roomRetentionDueAt(room)
        : undefined;
    this.persistence.removeParticipant(participant.participantId);
    if (successor !== undefined) this.persistence.setHost(successor);
    if (retentionDueAt !== undefined) {
      // 移譲先がない場合は終了後も履歴上の host を保持する。
      writeRoomState(
        this.storage.sql,
        "finished",
        finishedAt,
        room.revision + 1,
        retentionDueAt,
      );
    } else {
      this.persistence.incrementRevision(room.revision);
    }
  }
}
