import { isJsonObject } from "../json.js";
import { FlareLobbyError } from "@flarelobby/core";
import type {
  CustomRoom,
  JsonValue,
  MatchRoom,
  RoomSnapshot,
  ProtocolMessage,
  ServerEventEnvelope,
  Timestamp,
} from "@flarelobby/core";
import type {
  RoomWebSocketAttachment,
  RoomScheduledOperationOptions,
  RoomScheduledOperation,
  RoomProcessedCommandOptions,
  RoomProcessedCommand,
  SchemaMigrationRow,
  RoomRow,
  ParticipantRow,
  TeamRow,
  ProcessedCommandRow,
  ScheduledOperationRow,
  RoomConnectionRow,
  RoomEventRow,
  NextAlarmRow,
  NormalizedOperationRequest,
} from "./RoomTypes.js";
import {
  ROOM_PROCESSED_COMMAND_CLEANUP_OPERATION_ID,
  ROOM_DISCONNECT_OPERATION_TYPE,
  ROOM_PROCESSED_COMMAND_CLEANUP_OPERATION_TYPE,
  getDisconnectOperationId,
} from "./RoomConstants.js";
import {
  normalizeScheduledOperation,
  normalizeProcessedCommand,
  createRoomState,
  parseJsonObject,
  parseMatchmakingPool,
  parseJsonValue,
  deepFreeze,
  isNonEmptyString,
} from "./RoomInput.js";

/**
 * Room 永続化操作の依存インターフェース。
 * Durable Object のストレージアクセスを抽象化し、テスタビリティを確保。
 */
export interface RoomPersistenceDependencies {
  /** SQLite ストレージ */
  readonly storage: {
    readonly sql: SqlStorage;
    readonly getAlarm: () => Promise<number | null>;
    readonly setAlarm: (timestamp: number) => Promise<void>;
    readonly deleteAlarm: () => Promise<void>;
  };
  /** 現在時刻取得（テスト用） */
  readonly now: () => number;
}

/**
 * Room 永続化モジュール。
 * SQLite への読み書き、スナップショット構築、スキーママイグレーションを一元管理。
 */
export class RoomPersistence {
  constructor(private readonly deps: RoomPersistenceDependencies) {}

  public async scheduleOperation(
    options: RoomScheduledOperationOptions,
  ): Promise<RoomScheduledOperation> {
    const normalized = normalizeScheduledOperation(options);

    if (this.readRoomRow() === undefined) {
      throw new FlareLobbyError("CONFLICT", {
        message: "初期化されていない Room に期限処理を登録できません。",
      });
    }

    this.deps.storage.sql.exec(
      `INSERT INTO flarelobby_room_scheduled_operations (
        operation_id,
        due_at,
        kind,
        payload_json
      ) VALUES (?, ?, ?, ?)
      ON CONFLICT(operation_id) DO UPDATE SET
        due_at = excluded.due_at,
        kind = excluded.kind,
        payload_json = excluded.payload_json`,
      normalized.id,
      normalized.dueAt,
      normalized.kind,
      normalized.payloadJson,
    );

    await this.synchronizeAlarm();

    return {
      id: normalized.id,
      dueAt: normalized.dueAt,
      kind: normalized.kind,
      payload: parseJsonValue(normalized.payloadJson),
    };
  }

  public async cancelScheduledOperation(operationId: string): Promise<boolean> {
    if (!isNonEmptyString(operationId)) {
      throw new FlareLobbyError("INVALID_PAYLOAD");
    }

    const before = this.deps.storage.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM flarelobby_room_scheduled_operations WHERE operation_id = ?",
        operationId,
      )
      .one().count;

    this.deps.storage.sql.exec(
      "DELETE FROM flarelobby_room_scheduled_operations WHERE operation_id = ?",
      operationId,
    );
    await this.synchronizeAlarm();

    return before > 0;
  }

  public async getNextAlarm(): Promise<number | null> {
    return this.deps.storage.getAlarm();
  }

  /**
   * 処理済みコマンドを保存します。同じ requestId と同じ入力なら既存結果を
   * 返し、入力が異なる再利用は競合として拒否します。
   */
  public async recordProcessedCommand(
    options: RoomProcessedCommandOptions,
  ): Promise<RoomProcessedCommand> {
    const normalized = normalizeProcessedCommand(options);
    const room = this.readRoomRow();

    if (room === undefined) {
      throw new FlareLobbyError("CONFLICT", {
        message: "初期化されていない Room に処理済みコマンドを保存できません。",
      });
    }

    const expiresAtCandidate =
      Math.max(this.deps.now(), normalized.createdAt) +
      room.processedCommandRetentionMs;

    if (!Number.isSafeInteger(expiresAtCandidate)) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "処理済みコマンドの保持期限を安全に計算できません。",
      });
    }

    const expiresAt = expiresAtCandidate;

    this.purgeExpiredProcessedCommands(this.deps.now());
    const existing = this.readProcessedCommand(normalized.requestId);

    if (existing !== null) {
      if (
        existing.value.command !== normalized.command ||
        existing.payloadJson !== normalized.payloadJson
      ) {
        throw new FlareLobbyError("CONFLICT", {
          message: "同じ requestId に異なるコマンドを登録できません。",
        });
      }

      return existing.value;
    }

    this.deps.storage.sql.exec(
      `INSERT INTO flarelobby_processed_commands (
        request_id,
        command,
        payload_json,
        result_json,
        created_at,
        expires_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
      normalized.requestId,
      normalized.command,
      normalized.payloadJson,
      normalized.resultJson,
      normalized.createdAt,
      expiresAt,
    );

    this.scheduleProcessedCommandCleanup(expiresAt);
    await this.synchronizeAlarm();

    const stored = this.readProcessedCommand(normalized.requestId);

    /* istanbul ignore next -- 同タスクで記録直後に読むため、欠落は起きない防御です。 */
    if (stored === null) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    return stored.value;
  }

  /** requestId に紐付く処理済みコマンドを返します。 */
  public async getProcessedCommand(
    requestId: string,
  ): Promise<RoomProcessedCommand | null> {
    if (!isNonEmptyString(requestId)) {
      throw new FlareLobbyError("INVALID_PAYLOAD");
    }

    this.purgeExpiredProcessedCommands(this.deps.now());
    return this.readProcessedCommand(requestId)?.value ?? null;
  }
  public recordRoomEvent(event: ServerEventEnvelope): void {
    const room = this.readRoomRow();

    /* istanbul ignore next -- 記録は書き込み直後に行うため、欠落は起きない防御です。 */
    if (room === undefined) {
      return;
    }

    this.deps.storage.sql.exec(
      `INSERT INTO flarelobby_room_events (
        revision,
        event_json,
        created_at
      ) VALUES (?, ?, ?)`,
      event.revision,
      JSON.stringify(event),
      this.deps.now(),
    );
    this.deps.storage.sql.exec(
      `DELETE FROM flarelobby_room_events
       WHERE event_id NOT IN (
         SELECT event_id
         FROM flarelobby_room_events
         ORDER BY event_id DESC
         LIMIT ?
       )`,
      room.eventHistoryLimit,
    );
  }

  public readResumeEvents(
    lastRevision: number | null,
    currentRevision: number,
  ): {
    readonly useSnapshot: boolean;
    readonly events: readonly ProtocolMessage[];
  } {
    const room = this.readRoomRow();

    if (
      room === undefined ||
      lastRevision === null ||
      lastRevision < 0 ||
      lastRevision > currentRevision ||
      currentRevision - lastRevision > room.eventHistoryLimit
    ) {
      return { useSnapshot: true, events: [] };
    }

    const rows = this.deps.storage.sql
      .exec<RoomEventRow>(
        `SELECT
          event_id AS eventId,
          revision,
          event_json AS eventJson
         FROM flarelobby_room_events
         WHERE revision > ? AND revision <= ?
         ORDER BY revision ASC, event_id ASC`,
        lastRevision,
        currentRevision,
      )
      .toArray();
    const revisions = new Set(rows.map((row) => row.revision));

    for (
      let revision = lastRevision + 1;
      revision <= currentRevision;
      revision += 1
    ) {
      if (!revisions.has(revision)) {
        return { useSnapshot: true, events: [] };
      }
    }

    try {
      return {
        useSnapshot: false,
        events: rows.map((row) => {
          const event = parseJsonValue(row.eventJson);

          if (!isJsonObject(event) || event["kind"] !== "event") {
            throw new Error("invalid-room-event");
          }

          return event as unknown as ProtocolMessage;
        }),
      };
    } catch {
      return { useSnapshot: true, events: [] };
    }
  }

  public storeWebSocketConnection(
    attachment: RoomWebSocketAttachment,
    resumeTokenExpiresAt: number,
    isResume: boolean,
  ): void {
    this.deps.storage.sql.exec(
      `INSERT INTO flarelobby_room_connections (
        resume_id,
        room_id,
        principal_id,
        participant_id,
        role,
        connected_at,
        disconnected_at,
        connection_generation,
        resume_token_expires_at,
        invalidated_at
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)
      ON CONFLICT(resume_id) DO UPDATE SET
        room_id = excluded.room_id,
        principal_id = excluded.principal_id,
        participant_id = excluded.participant_id,
        role = excluded.role,
        connected_at = excluded.connected_at,
        disconnected_at = NULL,
        connection_generation = excluded.connection_generation,
        resume_token_expires_at = excluded.resume_token_expires_at,
        invalidated_at = CASE
          WHEN ? THEN invalidated_at
          ELSE NULL
        END`,
      attachment.resumeId,
      attachment.roomId,
      attachment.principal.id,
      attachment.participantId,
      attachment.role,
      attachment.connectedAt,
      attachment.connectionGeneration,
      resumeTokenExpiresAt,
      isResume ? 1 : 0,
    );
  }

  public async markWebSocketDisconnected(
    attachment: RoomWebSocketAttachment,
  ): Promise<void> {
    const current = this.readRoomConnection(attachment.resumeId);

    if (
      current === undefined ||
      current.connectionGeneration !== attachment.connectionGeneration ||
      current.disconnectedAt !== null ||
      current.invalidatedAt !== null
    ) {
      return;
    }

    const disconnectedAt = new Date().toISOString();
    this.deps.storage.sql.exec(
      `UPDATE flarelobby_room_connections
       SET disconnected_at = ?
       WHERE resume_id = ?
         AND connection_generation = ?
         AND disconnected_at IS NULL`,
      disconnectedAt,
      attachment.resumeId,
      attachment.connectionGeneration,
    );

    await this.scheduleParticipantDisconnect(
      attachment.participantId,
      disconnectedAt,
    );
  }

  public readRoomConnection(resumeId: string): RoomConnectionRow | undefined {
    return this.deps.storage.sql
      .exec<RoomConnectionRow>(
        `SELECT
          resume_id AS resumeId,
          room_id AS roomId,
          principal_id AS principalId,
          participant_id AS participantId,
          role,
          connected_at AS connectedAt,
          disconnected_at AS disconnectedAt,
          connection_generation AS connectionGeneration,
          resume_token_expires_at AS resumeTokenExpiresAt,
          invalidated_at AS invalidatedAt
         FROM flarelobby_room_connections
         WHERE resume_id = ?`,
        resumeId,
      )
      .toArray()[0];
  }

  public removeParticipant(participantId: string): void {
    this.invalidateResumeSessions(participantId);
    this.cancelDisconnectOperation(participantId);
    this.deps.storage.sql.exec(
      "DELETE FROM flarelobby_room_participants WHERE participant_id = ?",
      participantId,
    );
  }

  public invalidateResumeSessions(participantId: string): void {
    const now = new Date().toISOString();
    this.deps.storage.sql.exec(
      `UPDATE flarelobby_room_connections
       SET invalidated_at = COALESCE(invalidated_at, ?),
           disconnected_at = COALESCE(disconnected_at, ?)
       WHERE participant_id = ?`,
      now,
      now,
      participantId,
    );
  }

  public async scheduleParticipantDisconnect(
    participantId: string,
    disconnectedAt: Timestamp,
  ): Promise<void> {
    const room = this.readRoomRow();

    if (room === undefined) {
      return;
    }

    const disconnectedAtMs = Date.parse(disconnectedAt);
    const dueAt = disconnectedAtMs + room.disconnectGracePeriodMs;

    if (!Number.isSafeInteger(dueAt)) {
      return;
    }

    this.writeParticipantDisconnectOperation(
      participantId,
      disconnectedAt,
      dueAt,
    );
    await this.synchronizeAlarm();
  }

  public writeParticipantDisconnectOperation(
    participantId: string,
    disconnectedAt: Timestamp,
    dueAt: number,
  ): void {
    this.deps.storage.sql.exec(
      `INSERT INTO flarelobby_room_scheduled_operations (
        operation_id,
        due_at,
        kind,
        payload_json
      ) VALUES (?, ?, 'noop', ?)
      ON CONFLICT(operation_id) DO UPDATE SET
        due_at = excluded.due_at,
        kind = excluded.kind,
        payload_json = excluded.payload_json`,
      getDisconnectOperationId(participantId),
      dueAt,
      JSON.stringify({
        type: ROOM_DISCONNECT_OPERATION_TYPE,
        participantId,
        disconnectedAt,
      }),
    );
  }

  public cancelDisconnectOperation(participantId: string): void {
    this.deps.storage.sql.exec(
      "DELETE FROM flarelobby_room_scheduled_operations WHERE operation_id = ?",
      getDisconnectOperationId(participantId),
    );
  }

  private scheduleProcessedCommandCleanup(expiresAt: number): void {
    this.deps.storage.sql.exec(
      `INSERT INTO flarelobby_room_scheduled_operations (
        operation_id,
        due_at,
        kind,
        payload_json
      ) VALUES (?, ?, 'noop', ?)
      ON CONFLICT(operation_id) DO UPDATE SET
        due_at = MIN(due_at, excluded.due_at),
        kind = excluded.kind,
        payload_json = excluded.payload_json`,
      ROOM_PROCESSED_COMMAND_CLEANUP_OPERATION_ID,
      expiresAt,
      JSON.stringify({
        type: ROOM_PROCESSED_COMMAND_CLEANUP_OPERATION_TYPE,
      }),
    );
  }

  public purgeExpiredProcessedCommands(now: number): void {
    this.deps.storage.sql.exec(
      "DELETE FROM flarelobby_processed_commands WHERE expires_at <= ?",
      now,
    );
  }

  public readRequiredSnapshot(): RoomSnapshot {
    const snapshot = this.readSnapshot();

    if (snapshot === null) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    return snapshot;
  }

  public restoreOperationResult(
    request: NormalizedOperationRequest,
    command: string,
  ): RoomSnapshot | null {
    if (request.requestId === null) {
      return null;
    }

    const existing = this.readProcessedCommand(request.requestId);

    if (existing === null) {
      return null;
    }

    if (
      existing.value.command !== command ||
      existing.payloadJson !== request.payloadJson
    ) {
      throw new FlareLobbyError("CONFLICT", {
        message: "同じ requestId に異なる操作条件を指定できません。",
      });
    }

    return parseRoomSnapshotResult(existing.value.result);
  }

  public async storeOperationResult(
    request: NormalizedOperationRequest,
    command: string,
    snapshot: RoomSnapshot,
  ): Promise<RoomSnapshot> {
    if (request.requestId !== null) {
      const stored = await this.recordProcessedCommand({
        requestId: request.requestId,
        command,
        payload: request.payload,
        result: snapshot as unknown as JsonValue,
      });

      return parseRoomSnapshotResult(stored.result);
    }

    return snapshot;
  }

  public teamExists(teamId: string): boolean {
    return (
      this.deps.storage.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM flarelobby_room_teams WHERE team_id = ?",
          teamId,
        )
        .one().count > 0
    );
  }

  public readPlayerCounts(): {
    readonly total: number;
    readonly ready: number;
  } {
    const row = this.deps.storage.sql
      .exec<{ total: number; ready: number }>(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(ready), 0) AS ready
         FROM flarelobby_room_participants
         WHERE kind = 'player'`,
      )
      .one();

    return { total: row.total, ready: row.ready };
  }

  public setHost(participant: ParticipantRow): void {
    this.deps.storage.sql.exec(
      `UPDATE flarelobby_rooms
       SET host_participant_id = ?, host_player_id = ?
       WHERE singleton_id = 1`,
      participant.participantId,
      participant.playerId,
    );
  }

  public readRoomRow(): RoomRow | undefined {
    return this.deps.storage.sql
      .exec<RoomRow>(
        `SELECT
          room_id AS roomId,
          kind,
          invitation_code AS invitationCode,
          visibility,
          match_id AS matchId,
          pool_json AS poolJson,
          settings_json AS settingsJson,
          metadata_json AS metadataJson,
          state,
          state_started_at AS stateStartedAt,
          revision,
          host_participant_id AS hostParticipantId,
          host_player_id AS hostPlayerId,
          max_players AS maxPlayers,
          max_spectators AS maxSpectators,
          minimum_players AS minimumPlayers,
          require_all_players_ready AS requireAllPlayersReady,
          join_method AS joinMethod,
          join_password_salt AS joinPasswordSalt,
          join_password_hash AS joinPasswordHash,
          finished_room_retention_ms AS finishedRoomRetentionMs,
          created_at AS createdAt,
          resume_token_ttl_ms AS resumeTokenTtlMs,
          disconnect_grace_period_ms AS disconnectGracePeriodMs,
          event_history_limit AS eventHistoryLimit,
          processed_command_retention_ms AS processedCommandRetentionMs
         FROM flarelobby_rooms
         WHERE singleton_id = 1`,
      )
      .toArray()[0];
  }

  public readParticipantById(
    participantId: string,
  ): ParticipantRow | undefined {
    return this.deps.storage.sql
      .exec<ParticipantRow>(
        `SELECT
          participant_id AS participantId,
          kind,
          player_id AS playerId,
          team_id AS teamId,
          ready
         FROM flarelobby_room_participants
         WHERE participant_id = ?`,
        participantId,
      )
      .toArray()[0];
  }

  public readParticipantByPlayerId(
    playerId: string,
  ): ParticipantRow | undefined {
    return this.deps.storage.sql
      .exec<ParticipantRow>(
        `SELECT
          participant_id AS participantId,
          kind,
          player_id AS playerId,
          team_id AS teamId,
          ready
         FROM flarelobby_room_participants
         WHERE player_id = ?`,
        playerId,
      )
      .toArray()[0];
  }

  public readOldestPlayerParticipant(
    excludedParticipantId: string,
  ): ParticipantRow | undefined {
    return this.deps.storage.sql
      .exec<ParticipantRow>(
        `SELECT
          participant_id AS participantId,
          kind,
          player_id AS playerId,
          team_id AS teamId,
          ready
         FROM flarelobby_room_participants
         WHERE kind = 'player' AND participant_id <> ?
         ORDER BY joined_at ASC, participant_id ASC
         LIMIT 1`,
        excludedParticipantId,
      )
      .toArray()[0];
  }

  public incrementRevision(currentRevision: number): void {
    this.deps.storage.sql.exec(
      `UPDATE flarelobby_rooms
       SET revision = ?
       WHERE singleton_id = 1`,
      currentRevision + 1,
    );
  }

  public readSnapshot(): RoomSnapshot | null {
    const room = this.readRoomRow();

    if (room === undefined) {
      return null;
    }

    const participants = this.deps.storage.sql
      .exec<ParticipantRow>(
        `SELECT
          participant_id AS participantId,
          kind,
          player_id AS playerId,
          team_id AS teamId,
          ready
         FROM flarelobby_room_participants
         ORDER BY joined_at ASC, participant_id ASC`,
      )
      .toArray()
      .map((participant) =>
        participant.kind === "player"
          ? Object.freeze({
              kind: "player" as const,
              id: participant.participantId,
              player: Object.freeze({ id: participant.playerId }),
              teamId: participant.teamId,
              ready: participant.ready === 1,
            })
          : Object.freeze({
              kind: "spectator" as const,
              id: participant.participantId,
              player: Object.freeze({ id: participant.playerId }),
            }),
      );

    const teams = this.deps.storage.sql
      .exec<TeamRow>(
        "SELECT team_id AS teamId FROM flarelobby_room_teams ORDER BY team_id ASC",
      )
      .toArray()
      .map((team) => Object.freeze({ id: team.teamId }));

    const state = createRoomState(room.state, room.stateStartedAt);
    const settings = deepFreeze(parseJsonObject(room.settingsJson));
    const metadata = deepFreeze(parseJsonObject(room.metadataJson));

    const baseRoom = {
      id: room.roomId,
      settings,
      metadata,
    };

    const snapshotBase = {
      revision: room.revision,
      state,
      participants: Object.freeze(participants),
      teams: Object.freeze(teams),
    };

    if (room.kind === "custom") {
      if (
        room.invitationCode === null ||
        room.visibility === null ||
        room.hostParticipantId === null ||
        room.hostPlayerId === null
      ) {
        throw new FlareLobbyError("CONNECTION_FAILED");
      }

      const customRoom: CustomRoom = deepFreeze({
        ...baseRoom,
        kind: "custom" as const,
        invitationCode: room.invitationCode,
        visibility: room.visibility,
      });

      return deepFreeze({
        ...snapshotBase,
        room: customRoom,
        host: deepFreeze({
          participantId: room.hostParticipantId,
          playerId: room.hostPlayerId,
        }),
      }) as RoomSnapshot;
    }

    if (room.matchId === null || room.poolJson === null) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const matchRoom: MatchRoom = deepFreeze({
      ...baseRoom,
      kind: "match" as const,
      matchId: room.matchId,
      pool: deepFreeze(parseMatchmakingPool(parseJsonObject(room.poolJson))),
    });

    return deepFreeze({
      ...snapshotBase,
      room: matchRoom,
    }) as RoomSnapshot;
  }

  public readScheduledOperations(): readonly RoomScheduledOperation[] {
    return this.deps.storage.sql
      .exec<ScheduledOperationRow>(
        `SELECT
          operation_id AS operationId,
          due_at AS dueAt,
          kind,
          payload_json AS payloadJson
         FROM flarelobby_room_scheduled_operations
         ORDER BY due_at ASC, operation_id ASC`,
      )
      .toArray()
      .map((operation) =>
        Object.freeze({
          id: operation.operationId,
          dueAt: operation.dueAt,
          kind: operation.kind,
          payload: parseJsonValue(operation.payloadJson),
        }),
      );
  }

  public readProcessedCommand(
    requestId: string,
  ): { value: RoomProcessedCommand; payloadJson: string } | null {
    const row = this.deps.storage.sql
      .exec<ProcessedCommandRow>(
        `SELECT
          request_id AS requestId,
          command,
          payload_json AS payloadJson,
          result_json AS resultJson,
          created_at AS createdAt,
          expires_at AS expiresAt
         FROM flarelobby_processed_commands
         WHERE request_id = ?`,
        requestId,
      )
      .toArray()[0];

    if (row === undefined) {
      return null;
    }

    if (row.expiresAt <= this.deps.now()) {
      this.deps.storage.sql.exec(
        "DELETE FROM flarelobby_processed_commands WHERE request_id = ?",
        requestId,
      );
      return null;
    }

    return {
      payloadJson: row.payloadJson,
      value: Object.freeze({
        requestId: row.requestId,
        command: row.command,
        payload: parseJsonValue(row.payloadJson),
        result: parseJsonValue(row.resultJson),
        createdAt: row.createdAt,
      }),
    };
  }

  public async synchronizeAlarm(): Promise<void> {
    const next = this.deps.storage.sql
      .exec<NextAlarmRow>(
        `SELECT MIN(due_at) AS nextDueAt
         FROM flarelobby_room_scheduled_operations`,
      )
      .one().nextDueAt;
    const current = await this.deps.storage.getAlarm();

    if (next === null) {
      if (current !== null) {
        await this.deps.storage.deleteAlarm();
      }
      return;
    }

    const requested = next;

    if (current === null || requested !== current) {
      await this.deps.storage.setAlarm(requested);
    }
  }

  public readParticipantCounts(): {
    readonly total: number;
    readonly players: number;
    readonly spectators: number;
  } {
    const row = this.deps.storage.sql
      .exec<{ total: number; players: number; spectators: number }>(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN kind = 'player' THEN 1 ELSE 0 END), 0) AS players,
           COALESCE(SUM(CASE WHEN kind = 'spectator' THEN 1 ELSE 0 END), 0) AS spectators
         FROM flarelobby_room_participants`,
      )
      .one();

    return {
      total: row.total,
      players: row.players,
      spectators: row.spectators,
    };
  }
}

export function migrateRoomSchema(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS flarelobby_room_schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);

  const currentVersion = sql
    .exec<SchemaMigrationRow>(
      `SELECT COALESCE(MAX(version), 0) AS version
       FROM flarelobby_room_schema_migrations`,
    )
    .one().version;

  if (currentVersion < 1) {
    sql.exec(
      `
      CREATE TABLE IF NOT EXISTS flarelobby_rooms (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        room_id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('custom', 'match')),
        invitation_code TEXT,
        visibility TEXT CHECK (visibility IN ('public', 'unlisted')),
        match_id TEXT,
        pool_json TEXT,
        settings_json TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('waiting', 'preparing', 'in_progress', 'finished')),
        state_started_at TEXT,
        revision INTEGER NOT NULL,
        host_participant_id TEXT,
        host_player_id TEXT,
        max_players INTEGER,
        finished_room_retention_ms INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS flarelobby_room_participants (
        participant_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('player', 'spectator')),
        player_id TEXT NOT NULL,
        team_id TEXT,
        ready INTEGER NOT NULL CHECK (ready IN (0, 1)),
        joined_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS flarelobby_room_teams (
        team_id TEXT PRIMARY KEY
      );

      INSERT INTO flarelobby_room_schema_migrations (version, applied_at)
      VALUES (1, ?)
    `,
      Date.now(),
    );
  }

  if (currentVersion < 2) {
    sql.exec(
      `
      CREATE TABLE IF NOT EXISTS flarelobby_processed_commands (
        request_id TEXT PRIMARY KEY,
        command TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS flarelobby_room_scheduled_operations (
        operation_id TEXT PRIMARY KEY,
        due_at INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN (
          'noop',
          'room_retention',
          'custom_room_index_upsert',
          'custom_room_index_delete'
        )),
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_flarelobby_room_scheduled_operations_due_at
        ON flarelobby_room_scheduled_operations (due_at, operation_id);

      INSERT INTO flarelobby_room_schema_migrations (version, applied_at)
      VALUES (2, ?)
    `,
      Date.now(),
    );
  }

  if (currentVersion < 3) {
    sql.exec(
      `
      ALTER TABLE flarelobby_rooms
        ADD COLUMN max_spectators INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE flarelobby_rooms
        ADD COLUMN join_method TEXT NOT NULL DEFAULT 'public';

      INSERT INTO flarelobby_room_schema_migrations (version, applied_at)
      VALUES (3, ?)
    `,
      Date.now(),
    );
  }

  if (currentVersion < 4) {
    sql.exec(
      `
      ALTER TABLE flarelobby_rooms
        ADD COLUMN join_password_salt TEXT;
      ALTER TABLE flarelobby_rooms
        ADD COLUMN join_password_hash TEXT;

      CREATE UNIQUE INDEX IF NOT EXISTS
        idx_flarelobby_room_participants_player_id
        ON flarelobby_room_participants (player_id);

      INSERT INTO flarelobby_room_schema_migrations (version, applied_at)
      VALUES (4, ?)
    `,
      Date.now(),
    );
  }

  if (currentVersion < 5) {
    sql.exec(
      `
      ALTER TABLE flarelobby_rooms
        ADD COLUMN minimum_players INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE flarelobby_rooms
        ADD COLUMN require_all_players_ready INTEGER NOT NULL DEFAULT 1;
      UPDATE flarelobby_rooms
         SET minimum_players = COALESCE(max_players, 1);

      INSERT INTO flarelobby_room_schema_migrations (version, applied_at)
      VALUES (5, ?)
    `,
      Date.now(),
    );
  }

  if (currentVersion < 6) {
    sql.exec(
      `
      CREATE TABLE IF NOT EXISTS flarelobby_room_connections (
        resume_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        participant_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('player', 'spectator')),
        connected_at TEXT NOT NULL,
        disconnected_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_flarelobby_room_connections_room
        ON flarelobby_room_connections (room_id, disconnected_at);
      CREATE INDEX IF NOT EXISTS idx_flarelobby_room_connections_participant
        ON flarelobby_room_connections (participant_id, disconnected_at);

      INSERT INTO flarelobby_room_schema_migrations (version, applied_at)
      VALUES (6, ?)
    `,
      Date.now(),
    );
  }

  if (currentVersion < 7) {
    sql.exec(
      `
      ALTER TABLE flarelobby_rooms
        ADD COLUMN resume_token_ttl_ms INTEGER NOT NULL DEFAULT 1800000;
      ALTER TABLE flarelobby_rooms
        ADD COLUMN disconnect_grace_period_ms INTEGER NOT NULL DEFAULT 30000;
      ALTER TABLE flarelobby_rooms
        ADD COLUMN event_history_limit INTEGER NOT NULL DEFAULT 128;
      ALTER TABLE flarelobby_rooms
        ADD COLUMN processed_command_retention_ms INTEGER NOT NULL DEFAULT 600000;

      ALTER TABLE flarelobby_processed_commands
        ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;

      ALTER TABLE flarelobby_room_connections
        ADD COLUMN connection_generation TEXT NOT NULL DEFAULT 'legacy';
      ALTER TABLE flarelobby_room_connections
        ADD COLUMN resume_token_expires_at INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE flarelobby_room_connections
        ADD COLUMN invalidated_at TEXT;

      CREATE TABLE IF NOT EXISTS flarelobby_room_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        revision INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_flarelobby_room_events_revision
        ON flarelobby_room_events (revision, event_id);

      INSERT INTO flarelobby_room_schema_migrations (version, applied_at)
      VALUES (7, ?)
    `,
      Date.now(),
    );
  }

  if (currentVersion < 8) {
    sql.exec(
      `
      ALTER TABLE flarelobby_room_scheduled_operations
        RENAME TO flarelobby_room_scheduled_operations_legacy;

      CREATE TABLE flarelobby_room_scheduled_operations (
        operation_id TEXT PRIMARY KEY,
        due_at INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN (
          'noop',
          'room_retention',
          'custom_room_index_upsert',
          'custom_room_index_delete'
        )),
        payload_json TEXT NOT NULL
      );

      INSERT INTO flarelobby_room_scheduled_operations
        (operation_id, due_at, kind, payload_json)
      SELECT operation_id, due_at, kind, payload_json
      FROM flarelobby_room_scheduled_operations_legacy;

      DROP TABLE flarelobby_room_scheduled_operations_legacy;

      CREATE INDEX IF NOT EXISTS idx_flarelobby_room_scheduled_operations_due_at
        ON flarelobby_room_scheduled_operations (due_at, operation_id);

      INSERT INTO flarelobby_room_schema_migrations (version, applied_at)
      VALUES (8, ?)
    `,
      Date.now(),
    );
  }
}

export function deleteRoomState(sql: SqlStorage): void {
  sql.exec(`
    DELETE FROM flarelobby_room_scheduled_operations;
    DELETE FROM flarelobby_processed_commands;
    DELETE FROM flarelobby_room_connections;
    DELETE FROM flarelobby_room_events;
    DELETE FROM flarelobby_room_participants;
    DELETE FROM flarelobby_room_teams;
    DELETE FROM flarelobby_rooms
     WHERE singleton_id = 1
  `);
}

function parseRoomSnapshotResult(value: JsonValue): RoomSnapshot {
  if (!isJsonObject(value)) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }

  return value as unknown as RoomSnapshot;
}
