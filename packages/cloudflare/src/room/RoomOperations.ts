import type { RoomPersistence } from "./RoomPersistence.js";
import { FlareLobbyError } from "@flarelobby/core";
import type { RoomSnapshot } from "@flarelobby/core";
import type {
  RoomParticipantOperationOptions,
  RoomSetReadyOptions,
  RoomSelectTeamOptions,
  RoomHostOperationOptions,
  RoomUpdateSettingsOptions,
  RoomTransferHostOptions,
  RoomKickOptions,
  RoomStartMatchOptions,
  RoomCloseOptions,
  RoomOperationResult,
  RoomRow,
  ParticipantRow,
} from "./RoomTypes.js";
import {
  ROOM_RETENTION_OPERATION_ID,
  ROOM_SET_READY_COMMAND,
  ROOM_SELECT_TEAM_COMMAND,
  ROOM_UPDATE_SETTINGS_COMMAND,
  ROOM_TRANSFER_HOST_COMMAND,
  ROOM_KICK_COMMAND,
  ROOM_START_MATCH_COMMAND,
  ROOM_CLOSE_COMMAND,
} from "./RoomConstants.js";
import {
  normalizeSetReadyOptions,
  normalizeSelectTeamOptions,
  normalizeUpdateSettingsOptions,
  normalizeTransferHostOptions,
  normalizeKickOptions,
  normalizeStartMatchOptions,
  normalizeCloseOptions,
  normalizeOperationRequest,
  serializeJsonObject,
  parseJsonObject,
} from "./RoomInput.js";
import {
  assertActiveRoom,
  assertHost,
  assertPlayerRole,
  assertWaitingRoom,
} from "./RoomAuth.js";

// 実行時に補った現在時刻は再送の同一性に含めない。
function stateOperationRequest(
  options: RoomStartMatchOptions | RoomCloseOptions,
) {
  return normalizeOperationRequest(options.requestId, options.requestPayload, {
    participantId: options.participantId,
    ...(options.at === undefined ? {} : { at: options.at }),
  });
}

/**
 * Room 操作の依存インターフェース。
 * Durable Object から必要な機能を抽象化し、テスタビリティを確保。
 */
export interface RoomOperationsDependencies {
  readonly persistence: Pick<
    RoomPersistence,
    | "restoreOperationResult"
    | "incrementRevision"
    | "readRequiredSnapshot"
    | "storeOperationResult"
    | "teamExists"
    | "readParticipantById"
    | "setHost"
    | "readParticipantByPlayerId"
    | "invalidateResumeSessions"
    | "cancelDisconnectOperation"
    | "readPlayerCounts"
    | "synchronizeAlarm"
  >;
  /** 参加者認証 */
  authenticateParticipant(options: RoomParticipantOperationOptions): Promise<{
    readonly principal: import("@flarelobby/core").Principal;
    readonly room: RoomRow;
    readonly participant: ParticipantRow;
  }>;
  /** ホスト認証 */
  authenticateHost(options: RoomHostOperationOptions): Promise<{
    readonly principal: import("@flarelobby/core").Principal;
    readonly room: RoomRow;
    readonly participant: ParticipantRow;
  }>;
  /** SQL 実行 */
  exec(sql: string, ...args: SqlStorageValue[]): void;
  /** スナップショットをブロードキャスト */
  broadcastRoomSnapshot(snapshot: RoomSnapshot): void;
  /** カスタムルームインデックス同期をキューイング */
  enqueueCustomRoomIndexSync(): Promise<void>;
}

/**
 * Room 操作モジュール。
 * 参加者・ホスト操作（準備・チーム・設定・ホスト移譲・キック・開始・閉鎖）をまとめる。
 */
export class RoomOperations {
  constructor(private readonly deps: RoomOperationsDependencies) {}

  /** 自身の準備状態を変更します。 */
  public async setReady(
    options: RoomSetReadyOptions,
  ): Promise<RoomOperationResult> {
    const normalized = normalizeSetReadyOptions(options);
    const actor = await this.deps.authenticateParticipant(normalized);
    const request = normalizeOperationRequest(
      normalized.requestId,
      normalized.requestPayload,
      { participantId: normalized.participantId, ready: normalized.ready },
    );
    const existing = this.deps.persistence.restoreOperationResult(
      request,
      ROOM_SET_READY_COMMAND,
    );

    if (existing !== null) {
      return existing;
    }

    assertWaitingRoom(actor.room);

    assertPlayerRole(actor.participant.kind);

    this.deps.exec(
      `UPDATE flarelobby_room_participants
       SET ready = ?
       WHERE participant_id = ?`,
      normalized.ready ? 1 : 0,
      actor.participant.participantId,
    );
    this.deps.persistence.incrementRevision(actor.room.revision);

    const snapshot = this.deps.persistence.readRequiredSnapshot();
    this.deps.broadcastRoomSnapshot(snapshot);

    return this.deps.persistence.storeOperationResult(
      request,
      ROOM_SET_READY_COMMAND,
      snapshot,
    );
  }

  /** 自身のチームを選択します。 */
  public async selectTeam(
    options: RoomSelectTeamOptions,
  ): Promise<RoomOperationResult> {
    const normalized = normalizeSelectTeamOptions(options);
    const actor = await this.deps.authenticateParticipant(normalized);
    const request = normalizeOperationRequest(
      normalized.requestId,
      normalized.requestPayload,
      { participantId: normalized.participantId, teamId: normalized.teamId },
    );
    const existing = this.deps.persistence.restoreOperationResult(
      request,
      ROOM_SELECT_TEAM_COMMAND,
    );

    if (existing !== null) {
      return existing;
    }

    assertWaitingRoom(actor.room);

    assertPlayerRole(actor.participant.kind);

    if (actor.room.kind !== "custom") throw new FlareLobbyError("FORBIDDEN");
    if (
      normalized.teamId !== null &&
      !this.deps.persistence.teamExists(normalized.teamId)
    ) {
      throw new FlareLobbyError("CONFLICT", {
        message: "指定されたチームはこの Room で選択できません。",
      });
    }

    this.deps.exec(
      `UPDATE flarelobby_room_participants
       SET team_id = ?
       WHERE participant_id = ?`,
      normalized.teamId,
      actor.participant.participantId,
    );
    this.deps.persistence.incrementRevision(actor.room.revision);

    const snapshot = this.deps.persistence.readRequiredSnapshot();
    this.deps.broadcastRoomSnapshot(snapshot);

    return this.deps.persistence.storeOperationResult(
      request,
      ROOM_SELECT_TEAM_COMMAND,
      snapshot,
    );
  }

  /** ルーム設定を更新します（ホスト専用）。 */
  public async updateSettings(
    options: RoomUpdateSettingsOptions,
  ): Promise<RoomOperationResult> {
    const normalized = normalizeUpdateSettingsOptions(options);
    const actor = await this.deps.authenticateHost(normalized);
    const request = normalizeOperationRequest(
      normalized.requestId,
      normalized.requestPayload,
      {
        participantId: normalized.participantId,
        settings: normalized.settings,
      },
    );
    const existing = this.deps.persistence.restoreOperationResult(
      request,
      ROOM_UPDATE_SETTINGS_COMMAND,
    );

    if (existing !== null) {
      return existing;
    }

    assertWaitingRoom(actor.room);
    const currentSettings = parseJsonObject(actor.room.settingsJson);
    const settingsJson = serializeJsonObject({
      ...currentSettings,
      ...normalized.settings,
    });

    this.deps.exec(
      `UPDATE flarelobby_rooms
       SET settings_json = ?, revision = ?
       WHERE singleton_id = 1`,
      settingsJson,
      actor.room.revision + 1,
    );

    const snapshot = this.deps.persistence.readRequiredSnapshot();
    this.deps.broadcastRoomSnapshot(snapshot);
    const result = await this.deps.persistence.storeOperationResult(
      request,
      ROOM_UPDATE_SETTINGS_COMMAND,
      snapshot,
    );
    await this.deps.enqueueCustomRoomIndexSync();
    return result;
  }

  /** ホスト権限を移譲します（ホスト専用）。 */
  public async transferHost(
    options: RoomTransferHostOptions,
  ): Promise<RoomOperationResult> {
    const normalized = normalizeTransferHostOptions(options);
    const actor = await this.deps.authenticateParticipant(normalized);
    const request = normalizeOperationRequest(
      normalized.requestId,
      normalized.requestPayload,
      {
        participantId: normalized.participantId,
        targetParticipantId: normalized.targetParticipantId,
      },
    );
    const existing = this.deps.persistence.restoreOperationResult(
      request,
      ROOM_TRANSFER_HOST_COMMAND,
    );

    if (existing !== null) {
      return existing;
    }

    assertHost(actor);
    assertWaitingRoom(actor.room);
    const target = this.deps.persistence.readParticipantById(
      normalized.targetParticipantId,
    );

    if (target === undefined || target.kind !== "player") {
      throw new FlareLobbyError("CONFLICT", {
        message: "移譲先は同じ Room のプレイヤーで指定してください。",
      });
    }

    if (target.participantId === actor.participant.participantId) {
      throw new FlareLobbyError("CONFLICT", {
        message: "現在のホスト自身へは移譲できません。",
      });
    }

    this.deps.persistence.setHost(target);
    this.deps.persistence.incrementRevision(actor.room.revision);

    const snapshot = this.deps.persistence.readRequiredSnapshot();
    this.deps.broadcastRoomSnapshot(snapshot);

    return this.deps.persistence.storeOperationResult(
      request,
      ROOM_TRANSFER_HOST_COMMAND,
      snapshot,
    );
  }

  /** 参加者を強制退出させます（ホスト専用）。 */
  public async kick(options: RoomKickOptions): Promise<RoomOperationResult> {
    const normalized = normalizeKickOptions(options);
    const actor = await this.deps.authenticateHost(normalized);
    const request = normalizeOperationRequest(
      normalized.requestId,
      normalized.requestPayload,
      {
        participantId: normalized.participantId,
        ...(normalized.targetParticipantId === null
          ? {}
          : { targetParticipantId: normalized.targetParticipantId }),
        ...(normalized.targetPlayerId === null
          ? {}
          : { targetPlayerId: normalized.targetPlayerId }),
        ...(normalized.reason === null ? {} : { reason: normalized.reason }),
      },
    );
    const existing = this.deps.persistence.restoreOperationResult(
      request,
      ROOM_KICK_COMMAND,
    );

    if (existing !== null) {
      return existing;
    }

    assertWaitingRoom(actor.room);
    const target =
      normalized.targetParticipantId === null
        ? this.deps.persistence.readParticipantByPlayerId(
            normalized.targetPlayerId!,
          )
        : this.deps.persistence.readParticipantById(
            normalized.targetParticipantId,
          );

    if (target === undefined) {
      throw new FlareLobbyError("CONFLICT", {
        message: "強制退出の対象がこの Room に存在しません。",
      });
    }

    if (target.participantId === actor.participant.participantId) {
      throw new FlareLobbyError("CONFLICT", {
        message: "ホスト自身を強制退出させることはできません。",
      });
    }

    this.deps.exec(
      "DELETE FROM flarelobby_room_participants WHERE participant_id = ?",
      target.participantId,
    );
    this.deps.persistence.invalidateResumeSessions(target.participantId);
    this.deps.persistence.cancelDisconnectOperation(target.participantId);
    this.deps.persistence.incrementRevision(actor.room.revision);

    const snapshot = this.deps.persistence.readRequiredSnapshot();
    this.deps.broadcastRoomSnapshot(snapshot);
    const result = await this.deps.persistence.storeOperationResult(
      request,
      ROOM_KICK_COMMAND,
      snapshot,
    );
    await this.deps.enqueueCustomRoomIndexSync();
    return result;
  }

  /** 開始条件を検証し、Room を対戦中へ進めます。 */
  public async startMatch(
    options: RoomStartMatchOptions,
  ): Promise<RoomOperationResult> {
    const normalized = normalizeStartMatchOptions(options);
    const actor = await this.deps.authenticateHost(normalized);
    const request = stateOperationRequest(options);
    const existing = this.deps.persistence.restoreOperationResult(
      request,
      ROOM_START_MATCH_COMMAND,
    );

    if (existing !== null) {
      return existing;
    }

    assertWaitingRoom(actor.room);
    const playerCounts = this.deps.persistence.readPlayerCounts();

    if (playerCounts.total < actor.room.minimumPlayers) {
      throw new FlareLobbyError("CONFLICT", {
        message: `開始には ${actor.room.minimumPlayers} 人以上のプレイヤーが必要です。`,
      });
    }

    if (
      actor.room.requireAllPlayersReady === 1 &&
      playerCounts.ready !== playerCounts.total
    ) {
      throw new FlareLobbyError("CONFLICT", {
        message: "すべてのプレイヤーが準備完了になるまで開始できません。",
      });
    }

    const preparationRevision = actor.room.revision + 1;
    const startedAt = normalized.at;

    // 公開状態遷移の規約に従い、開始操作の内部で準備中を経由します。
    // 2 つの SQL 更新には await を挟まないため、外部からは一つの原子的な
    // Room 操作として観測されます。
    this.deps.exec(
      `UPDATE flarelobby_rooms
       SET state = 'preparing', state_started_at = ?, revision = ?
       WHERE singleton_id = 1`,
      startedAt,
      preparationRevision,
    );
    const preparingSnapshot = this.deps.persistence.readRequiredSnapshot();
    this.deps.broadcastRoomSnapshot(preparingSnapshot);
    this.deps.exec(
      `UPDATE flarelobby_rooms
       SET state = 'in_progress', state_started_at = ?, revision = ?
       WHERE singleton_id = 1`,
      startedAt,
      preparationRevision + 1,
    );

    const snapshot = this.deps.persistence.readRequiredSnapshot();
    this.deps.broadcastRoomSnapshot(snapshot);
    const result = await this.deps.persistence.storeOperationResult(
      request,
      ROOM_START_MATCH_COMMAND,
      snapshot,
    );
    await this.deps.enqueueCustomRoomIndexSync();
    return result;
  }

  /** ホストが Room を終了済みにします。 */
  public async close(options: RoomCloseOptions): Promise<RoomOperationResult> {
    const normalized = normalizeCloseOptions(options);
    const actor = await this.deps.authenticateHost(normalized);
    const request = stateOperationRequest(options);
    const existing = this.deps.persistence.restoreOperationResult(
      request,
      ROOM_CLOSE_COMMAND,
    );

    if (existing !== null) {
      return existing;
    }

    assertActiveRoom(actor.room);
    const finishedAt = Date.parse(normalized.at);
    const retentionDueAt = finishedAt + actor.room.finishedRoomRetentionMs;

    if (!Number.isSafeInteger(retentionDueAt)) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "終了時刻と保持期間から安全な期限を計算できません。",
      });
    }

    this.deps.exec(
      `UPDATE flarelobby_rooms
       SET state = 'finished', state_started_at = ?, revision = ?
       WHERE singleton_id = 1`,
      normalized.at,
      actor.room.revision + 1,
    );
    this.deps.exec(
      `INSERT INTO flarelobby_room_scheduled_operations (
        operation_id,
        due_at,
        kind,
        payload_json
      ) VALUES (?, ?, 'room_retention', '{}')
      ON CONFLICT(operation_id) DO UPDATE SET
        due_at = excluded.due_at,
        kind = excluded.kind,
        payload_json = excluded.payload_json`,
      ROOM_RETENTION_OPERATION_ID,
      retentionDueAt,
    );

    const snapshot = this.deps.persistence.readRequiredSnapshot();
    this.deps.broadcastRoomSnapshot(snapshot);
    const result = await this.deps.persistence.storeOperationResult(
      request,
      ROOM_CLOSE_COMMAND,
      snapshot,
    );
    await this.deps.enqueueCustomRoomIndexSync();
    await this.deps.persistence.synchronizeAlarm();
    return result;
  }
}
