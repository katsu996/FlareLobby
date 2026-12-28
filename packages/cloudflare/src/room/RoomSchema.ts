import type { SchemaMigrationRow } from "./RoomTypes.js";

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
