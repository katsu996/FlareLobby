import type { RoomPersistence } from "./RoomPersistence.js";
import { roomRetentionDueAt, writeRoomState } from "./RoomStateMachine.js";
import { FlareLobbyError } from "@flarelobby/core";
import type { JsonValue, RoomSnapshot } from "@flarelobby/core";
import type {
  CommitRoomChange,
  NormalizedOperationRequest,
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
import { assertHost, assertPlayerRole, assertWaitingRoom } from "./RoomAuth.js";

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
    | "writeProcessedCommand"
    | "teamExists"
    | "readParticipantById"
    | "setHost"
    | "readParticipantByPlayerId"
    | "removeParticipant"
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
  commitChange: CommitRoomChange;
  /** カスタムルームインデックス同期をキューイング */
  enqueueCustomRoomIndexSync(): Promise<void>;
}

/**
 * Room 操作モジュール。
 * 参加者・ホスト操作（準備・チーム・設定・ホスト移譲・キック・開始・閉鎖）をまとめる。
 */
export class RoomOperations {
  constructor(private readonly deps: RoomOperationsDependencies) {}

  private async commitOperation(
    request: NormalizedOperationRequest,
    command: string,
    apply: (record: (snapshot: RoomSnapshot) => void) => void,
  ): Promise<RoomOperationResult> {
    const { persistence } = this.deps;
    const result = this.deps.commitChange((record) => {
      apply(record);
      const snapshot = persistence.readRequiredSnapshot();
      if (request.requestId !== null) {
        persistence.writeProcessedCommand({
          requestId: request.requestId,
          command,
          payload: request.payload,
          result: snapshot as unknown as JsonValue,
        });
      }
      record(snapshot);
      return snapshot;
    });
    if (request.requestId !== null || command === ROOM_CLOSE_COMMAND)
      await persistence.synchronizeAlarm();
    return result;
  }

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

    return this.commitOperation(request, ROOM_SET_READY_COMMAND, () => {
      this.deps.exec(
        `UPDATE flarelobby_room_participants
       SET ready = ?
       WHERE participant_id = ?`,
        normalized.ready ? 1 : 0,
        actor.participant.participantId,
      );
      this.deps.persistence.incrementRevision(actor.room.revision);
    });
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

    return this.commitOperation(request, ROOM_SELECT_TEAM_COMMAND, () => {
      this.deps.exec(
        `UPDATE flarelobby_room_participants
       SET team_id = ?
       WHERE participant_id = ?`,
        normalized.teamId,
        actor.participant.participantId,
      );
      this.deps.persistence.incrementRevision(actor.room.revision);
    });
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

    const result = await this.commitOperation(
      request,
      ROOM_UPDATE_SETTINGS_COMMAND,
      () => {
        this.deps.exec(
          `UPDATE flarelobby_rooms
       SET settings_json = ?, revision = ?
       WHERE singleton_id = 1`,
          settingsJson,
          actor.room.revision + 1,
        );
      },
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

    return this.commitOperation(request, ROOM_TRANSFER_HOST_COMMAND, () => {
      this.deps.persistence.setHost(target);
      this.deps.persistence.incrementRevision(actor.room.revision);
    });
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

    const result = await this.commitOperation(
      request,
      ROOM_KICK_COMMAND,
      () => {
        this.deps.persistence.removeParticipant(target.participantId);
        this.deps.persistence.incrementRevision(actor.room.revision);
      },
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

    // 準備中と開始の両方を確定してから revision 順に配信する。
    const result = await this.commitOperation(
      request,
      ROOM_START_MATCH_COMMAND,
      (record) => {
        writeRoomState(
          this.deps,
          "preparing",
          startedAt,
          preparationRevision,
          null,
        );
        record(this.deps.persistence.readRequiredSnapshot());
        writeRoomState(
          this.deps,
          "in_progress",
          startedAt,
          preparationRevision + 1,
          null,
        );
      },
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

    const result = await this.commitOperation(
      request,
      ROOM_CLOSE_COMMAND,
      () => {
        writeRoomState(
          this.deps,
          "finished",
          normalized.at,
          actor.room.revision + 1,
          roomRetentionDueAt(actor.room),
        );
      },
    );
    await this.deps.enqueueCustomRoomIndexSync();
    return result;
  }
}
