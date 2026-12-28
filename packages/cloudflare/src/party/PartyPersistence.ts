import { FlareLobbyError, type Principal } from "@flarelobby/core";
import type {
  PartyMemberRole,
  PartyEvent,
  PartyInvite,
  PartySnapshot,
} from "../party.js";
interface StateRow extends Record<string, SqlStorageValue> {
  partyId: string;
  revision: number;
  maxPartySize: number;
  queuedTicketId: string | null;
  queuedPoolKey: string | null;
  createdAt: number;
  updatedAt: number;
}

interface MemberRow extends Record<string, SqlStorageValue> {
  playerId: string;
  role: PartyMemberRole;
  joinedAt: string;
}

interface InviteRow extends Record<string, SqlStorageValue> {
  playerId: string;
  token: string;
  expiresAtMs: number;
  usedAtMs: number | null;
  createdAt: number;
}

interface EventRow extends Record<string, SqlStorageValue> {
  sequence: number;
  type: PartyEvent["type"];
  snapshotJson: string;
  partyRevision: number;
  occurredAt: string;
}

interface ProcessedCommandRow extends Record<string, SqlStorageValue> {
  requestId: string;
  command: string;
  playerId: string;
  payloadJson: string;
  resultJson: string;
  createdAt: number;
}

const EVENT_HISTORY_LIMIT = 128;
const COMMAND_RETENTION_MS = 24 * 60 * 60 * 1000;

function trimEvents(sql: SqlStorage, limit = EVENT_HISTORY_LIMIT): void {
  sql.exec(
    `DELETE FROM flarelobby_party_events WHERE event_id <= (
    SELECT event_id FROM flarelobby_party_events ORDER BY event_id DESC LIMIT 1 OFFSET ?
  )`,
    limit,
  );
}

export class PartyPersistence {
  constructor(
    private readonly sql: SqlStorage,
    private readonly partyName: string,
  ) {}
  public createParty(
    maxPartySize: number,
    leaderId: string,
    now: number,
  ): void {
    this.sql.exec(
      `INSERT INTO flarelobby_party_state (
         singleton_id, party_id, revision, max_party_size,
         queued_ticket_id, queued_pool_key, created_at, updated_at
       ) VALUES (1, ?, 1, ?, NULL, NULL, ?, ?)`,
      this.partyName,
      maxPartySize,
      now,
      now,
    );
    this.insertMember(leaderId, "leader", now);
  }

  private insertMember(
    playerId: string,
    role: PartyMemberRole,
    now: number,
  ): void {
    this.sql.exec(
      `INSERT INTO flarelobby_party_members (party_id, player_id, role, joined_at)
       VALUES (?, ?, ?, ?)`,
      this.partyName,
      playerId,
      role,
      new Date(now).toISOString(),
    );
  }

  public saveInvite(invite: PartyInvite): void {
    this.sql.exec(
      `INSERT INTO flarelobby_party_invites (
         party_id, player_id, token, expires_at_ms, used_at_ms, created_at
       ) VALUES (?, ?, ?, ?, NULL, ?)
       ON CONFLICT(party_id, player_id) DO UPDATE SET token = excluded.token,
         expires_at_ms = excluded.expires_at_ms, used_at_ms = NULL, created_at = excluded.created_at`,
      this.partyName,
      invite.playerId,
      invite.token,
      Date.parse(invite.expiresAt),
      Date.parse(invite.createdAt),
    );
  }

  public acceptInvite(playerId: string, token: string, now: number): void {
    this.sql.exec(
      `UPDATE flarelobby_party_invites SET used_at_ms = ?
       WHERE party_id = ? AND player_id = ? AND token = ?`,
      now,
      this.partyName,
      playerId,
      token,
    );
    this.insertMember(playerId, "member", now);
  }

  public updateLeader(playerId: string): void {
    this.sql.exec(
      `UPDATE flarelobby_party_members SET role = 'member'
       WHERE party_id = ? AND role = 'leader'`,
      this.partyName,
    );
    this.sql.exec(
      `UPDATE flarelobby_party_members SET role = 'leader'
       WHERE party_id = ? AND player_id = ?`,
      this.partyName,
      playerId,
    );
  }

  public setQueue(
    ticketId: string | null,
    poolKey: string | null,
    now: number,
  ): void {
    this.sql.exec(
      `UPDATE flarelobby_party_state
       SET queued_ticket_id = ?, queued_pool_key = ?, updated_at = ? WHERE singleton_id = 1`,
      ticketId,
      poolKey,
      now,
    );
  }

  public purgeInvites(now: number): boolean {
    return this.sql
      .exec(
        `DELETE FROM flarelobby_party_invites
       WHERE party_id = ? AND (used_at_ms IS NOT NULL OR expires_at_ms <= ?) RETURNING used_at_ms`,
        this.partyName,
        now,
      )
      .toArray()
      .some((row) => row["used_at_ms"] === null);
  }

  public nextInviteExpiry(): number | null {
    return this.sql
      .exec<{ nextExpiresAt: number | null }>(
        `SELECT MIN(expires_at_ms) AS nextExpiresAt FROM flarelobby_party_invites
         WHERE party_id = ? AND used_at_ms IS NULL`,
        this.partyName,
      )
      .one().nextExpiresAt;
  }

  public queueMembershipRelease(playerId: string): void {
    this.sql.exec(
      "INSERT OR IGNORE INTO flarelobby_party_releases (player_id) VALUES (?)",
      playerId,
    );
  }

  public pendingReleases(limit: number) {
    return this.sql
      .exec<{ playerId: string }>(
        "SELECT player_id AS playerId FROM flarelobby_party_releases LIMIT ?",
        limit,
      )
      .toArray();
  }

  public finishRelease(playerId: string): void {
    this.sql.exec(
      "DELETE FROM flarelobby_party_releases WHERE player_id=?",
      playerId,
    );
  }

  public removeMember(playerId: string): void {
    this.queueMembershipRelease(playerId);
    this.sql.exec(
      "DELETE FROM flarelobby_party_members WHERE party_id=? AND player_id=?",
      this.partyName,
      playerId,
    );
  }

  public deletePartyState(): void {
    this.sql.exec(
      "DELETE FROM flarelobby_party_invites WHERE party_id = ?",
      this.partyName,
    );
    this.sql.exec("DELETE FROM flarelobby_party_state WHERE singleton_id = 1");
  }

  public appendEvent(
    type: PartyEvent["type"],
    snapshot: PartySnapshot,
    occurredAtMs: number,
  ): PartyEvent {
    const occurredAt = new Date(occurredAtMs).toISOString();
    const sequence = this.sql
      .exec<{ sequence: number }>(
        `INSERT INTO flarelobby_party_events (
           type, snapshot_json, party_revision, occurred_at
         ) VALUES (?, ?, ?, ?)
         RETURNING event_id AS sequence`,
        type,
        JSON.stringify(snapshot),
        snapshot.revision,
        occurredAt,
      )
      .one().sequence;

    trimEvents(this.sql, type === "dissolved" ? 1 : EVENT_HISTORY_LIMIT);
    return Object.freeze({
      sequence,
      partyRevision: snapshot.revision,
      type,
      snapshot,
      occurredAt,
    });
  }

  public readEvents(afterSequence: number): readonly PartyEvent[] {
    // 保持範囲外の購読者には最新の完全 Snapshot 一つだけを読み出す。
    const first = this.sql
      .exec<{ id: number | null }>(
        "SELECT MIN(event_id) AS id FROM flarelobby_party_events",
      )
      .one().id;
    if (first === null) return [];
    const gap = first > afterSequence + 1;
    return this.sql
      .exec<EventRow>(
        `SELECT event_id AS sequence, type, snapshot_json AS snapshotJson,
                party_revision AS partyRevision, occurred_at AS occurredAt
         FROM flarelobby_party_events
         WHERE event_id > ?
         ORDER BY event_id ${gap ? "DESC LIMIT 1" : "ASC"}`,
        afterSequence,
      )
      .toArray()
      .map((row) =>
        Object.freeze({
          sequence: row.sequence,
          partyRevision: row.partyRevision,
          type: row.type,
          snapshot: JSON.parse(row.snapshotJson) as PartySnapshot,
          occurredAt: row.occurredAt,
        }),
      );
  }

  public bumpRevision(now: number): void {
    this.sql.exec(
      `UPDATE flarelobby_party_state SET revision = revision + 1, updated_at = ?
       WHERE singleton_id = 1`,
      now,
    );
  }

  public readStateRow(): StateRow | undefined {
    return this.sql
      .exec<StateRow>(
        `SELECT party_id AS partyId, revision, max_party_size AS maxPartySize,
                queued_ticket_id AS queuedTicketId, queued_pool_key AS queuedPoolKey,
                created_at AS createdAt, updated_at AS updatedAt
         FROM flarelobby_party_state WHERE singleton_id = 1`,
      )
      .toArray()[0];
  }

  public requireState(): StateRow {
    const state = this.readStateRow();
    if (state === undefined) {
      throw new FlareLobbyError("CONFLICT", {
        message: "存在しないパーティーです。",
      });
    }
    return state;
  }

  public readMemberRows(): readonly MemberRow[] {
    return this.sql
      .exec<MemberRow>(
        `SELECT player_id AS playerId, role, joined_at AS joinedAt
         FROM flarelobby_party_members
         WHERE party_id = ?
         ORDER BY joined_at ASC, player_id ASC`,
        this.partyName,
      )
      .toArray();
  }

  public readSnapshot(): PartySnapshot | null {
    const state = this.readStateRow();
    if (state === undefined) {
      return null;
    }
    const members = this.readMemberRows().map((row) =>
      Object.freeze({
        playerId: row.playerId,
        role: row.role,
        joinedAt: row.joinedAt,
      }),
    );
    const invites = this.sql
      .exec<InviteRow>(
        `SELECT player_id AS playerId, token, expires_at_ms AS expiresAtMs,
                created_at AS createdAt
         FROM flarelobby_party_invites
         WHERE party_id = ? AND used_at_ms IS NULL AND expires_at_ms > ?
         ORDER BY created_at ASC, player_id ASC`,
        this.partyName,
        Date.now(),
      )
      .toArray()
      .map((row) =>
        Object.freeze({
          playerId: row.playerId,
          token: row.token,
          expiresAt: new Date(row.expiresAtMs).toISOString(),
          createdAt: new Date(row.createdAt).toISOString(),
        }),
      );
    return Object.freeze({
      partyId: state.partyId,
      revision: state.revision,
      maxPartySize: state.maxPartySize,
      members,
      invites,
      queuedTicket:
        state.queuedTicketId === null || state.queuedPoolKey === null
          ? null
          : Object.freeze({
              ticketId: state.queuedTicketId,
              poolKey: state.queuedPoolKey,
            }),
      createdAt: new Date(state.createdAt).toISOString(),
      updatedAt: new Date(state.updatedAt).toISOString(),
    });
  }

  public requireSnapshot(): PartySnapshot {
    const snapshot = this.readSnapshot();
    if (snapshot === null) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }
    return snapshot;
  }

  public readActiveInvite(playerId: string): PartyInvite | null {
    const row = this.sql
      .exec<InviteRow>(
        `SELECT player_id AS playerId, token, expires_at_ms AS expiresAtMs,
                created_at AS createdAt
         FROM flarelobby_party_invites
         WHERE party_id = ? AND player_id = ? AND used_at_ms IS NULL
           AND expires_at_ms > ?
         ORDER BY created_at ASC LIMIT 1`,
        this.partyName,
        playerId,
        Date.now(),
      )
      .toArray()[0];
    if (row === undefined) {
      return null;
    }
    return Object.freeze({
      playerId: row.playerId,
      token: row.token,
      expiresAt: new Date(row.expiresAtMs).toISOString(),
      createdAt: new Date(row.createdAt).toISOString(),
    });
  }

  public readInviteByToken(token: string): InviteRow | undefined {
    return this.sql
      .exec<InviteRow>(
        `SELECT player_id AS playerId, token, expires_at_ms AS expiresAtMs,
                used_at_ms AS usedAtMs, created_at AS createdAt
         FROM flarelobby_party_invites
         WHERE party_id = ? AND token = ?`,
        this.partyName,
        token,
      )
      .toArray()[0];
  }

  // 作成 ID は同じ DO に解決されるため、作成結果だけは解散後の再作成防止に残す。
  public purgeCommands(now: number): void {
    this.sql.exec(
      `DELETE FROM flarelobby_party_processed_commands WHERE command <> 'party.create' AND created_at <= ?`,
      now - COMMAND_RETENTION_MS,
    );
  }

  public nextCommandExpiry(): number | null {
    const created = this.sql
      .exec<{ at: number | null }>(
        `SELECT MIN(created_at) AS at FROM flarelobby_party_processed_commands WHERE command <> 'party.create'`,
      )
      .one().at;
    return created === null ? null : created + COMMAND_RETENTION_MS;
  }

  public readProcessedCommand(
    command: string,
    principal: Principal,
    normalized: {
      readonly requestId: string | null;
      readonly payloadJson: string;
    },
  ): ProcessedCommandRow | undefined {
    if (normalized.requestId === null) return undefined;
    this.purgeCommands(Date.now());
    const replayed = this.sql
      .exec<ProcessedCommandRow>(
        `SELECT request_id AS requestId, command, player_id AS playerId,
                payload_json AS payloadJson, result_json AS resultJson,
                created_at AS createdAt
         FROM flarelobby_party_processed_commands
         WHERE request_id = ?`,
        normalized.requestId,
      )
      .toArray()[0];
    if (
      replayed !== undefined &&
      (replayed.command !== command ||
        replayed.playerId !== principal.playerId ||
        replayed.payloadJson !== normalized.payloadJson)
    ) {
      return rejectProcessedCommandConflict();
    }
    return replayed;
  }

  public recordProcessedCommand(command: ProcessedCommandRow): void {
    this.sql.exec(
      `INSERT INTO flarelobby_party_processed_commands (
         request_id, command, player_id, payload_json, result_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
      command.requestId,
      command.command,
      command.playerId,
      command.payloadJson,
      command.resultJson,
      command.createdAt,
    );
  }
}

export function migratePartySchema(sql: SqlStorage): void {
  const upgrade =
    sql
      .exec(
        `SELECT 1 FROM sqlite_schema WHERE name='flarelobby_party_events' AND sql NOT LIKE '%invite_expired%'`,
      )
      .toArray().length > 0;
  if (upgrade)
    sql.exec(`DROP INDEX IF EXISTS idx_flarelobby_party_events_event;
    ALTER TABLE flarelobby_party_events RENAME TO flarelobby_party_events_v1;`);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS flarelobby_party_schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS flarelobby_party_state (
      singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
      party_id TEXT NOT NULL UNIQUE,
      revision INTEGER NOT NULL,
      max_party_size INTEGER NOT NULL,
      queued_ticket_id TEXT,
      queued_pool_key TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS flarelobby_party_members (
      party_id TEXT NOT NULL,
      player_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('leader', 'member')),
      joined_at TEXT NOT NULL,
      PRIMARY KEY (party_id, player_id)
    );

    CREATE TABLE IF NOT EXISTS flarelobby_party_releases (player_id TEXT PRIMARY KEY);
    CREATE TRIGGER IF NOT EXISTS flarelobby_party_claim_committed AFTER INSERT ON flarelobby_party_members
      BEGIN DELETE FROM flarelobby_party_releases WHERE player_id=NEW.player_id; END;

    CREATE TABLE IF NOT EXISTS flarelobby_party_invites (
      party_id TEXT NOT NULL,
      player_id TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      expires_at_ms INTEGER NOT NULL,
      used_at_ms INTEGER,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (party_id, player_id)
    );

    CREATE TABLE IF NOT EXISTS flarelobby_party_events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL CHECK (type IN (
        'created', 'member_joined', 'member_left', 'leader_transferred',
        'invite_created', 'invite_expired', 'queue_started', 'queue_ended', 'dissolved'
      )),
      snapshot_json TEXT NOT NULL,
      party_revision INTEGER NOT NULL,
      occurred_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_flarelobby_party_events_event
      ON flarelobby_party_events (event_id);

    CREATE TABLE IF NOT EXISTS flarelobby_party_processed_commands (
      request_id TEXT PRIMARY KEY,
      command TEXT NOT NULL,
      player_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_party_command_cleanup ON flarelobby_party_processed_commands(created_at) WHERE command <> 'party.create';
  `);
  if (upgrade)
    sql.exec(`INSERT INTO flarelobby_party_events SELECT * FROM flarelobby_party_events_v1;
    DROP TABLE flarelobby_party_events_v1;`);
  trimEvents(sql);
}

function rejectProcessedCommandConflict(): never {
  throw new FlareLobbyError("CONFLICT", {
    message: "同じ requestId に異なる操作内容を指定できません。",
  });
}

export function parseReplayLeaveResult(
  resultJson: string,
): PartySnapshot | null {
  const parsed: unknown = JSON.parse(resultJson);
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    "dissolved" in parsed &&
    parsed.dissolved === true
  ) {
    return null;
  }
  return parsed as PartySnapshot;
}

export function parseReplayDissolveResult(resultJson: string): PartySnapshot {
  const parsed: unknown = JSON.parse(resultJson);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return rejectProcessedCommandConflict();
  }
  return parsed as PartySnapshot;
}
