import { normalizeMatchmakingSearchPolicy } from "@flarelobby/core";
import type { SchemaMigrationRow } from "./MatchTypes.js";
import { normalizeMatchmakingMatchRoomOptions } from "./MatchInput.js";

export function migrateMatchPoolSchema(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS flarelobby_matchmaking_schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);

  const currentVersion = sql
    .exec<SchemaMigrationRow>(
      `SELECT COALESCE(MAX(version), 0) AS version
       FROM flarelobby_matchmaking_schema_migrations`,
    )
    .one().version;

  if (currentVersion < 1) {
    sql.exec(
      `
      CREATE TABLE IF NOT EXISTS flarelobby_matchmaking_pools (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        pool_id TEXT NOT NULL UNIQUE,
        pool_key TEXT NOT NULL UNIQUE,
        game_id TEXT NOT NULL,
        season_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        region TEXT NOT NULL,
        revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS flarelobby_matchmaking_tickets (
        ticket_id TEXT PRIMARY KEY,
        pool_id TEXT NOT NULL,
        player_id TEXT NOT NULL,
        rating_value REAL NOT NULL,
        created_at TEXT NOT NULL,
        queued_at TEXT,
        region TEXT NOT NULL,
        input_method TEXT NOT NULL,
        search_attributes_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('creating', 'waiting', 'reserved', 'matched', 'cancelled', 'expired')),
        expires_at_ms INTEGER NOT NULL,
        reserved_candidate_json TEXT,
        reserved_at TEXT,
        match_result_json TEXT,
        matched_at TEXT,
        cancelled_at TEXT,
        expired_at TEXT
      );

      CREATE UNIQUE INDEX IF NOT EXISTS
        idx_flarelobby_matchmaking_active_player
        ON flarelobby_matchmaking_tickets (player_id)
        WHERE status IN ('creating', 'waiting', 'reserved');

      CREATE INDEX IF NOT EXISTS
        idx_flarelobby_matchmaking_ticket_expiry
        ON flarelobby_matchmaking_tickets (status, expires_at_ms, ticket_id);

      CREATE TABLE IF NOT EXISTS flarelobby_matchmaking_processed_commands (
        request_id TEXT PRIMARY KEY,
        command TEXT NOT NULL,
        player_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS flarelobby_matchmaking_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('creating', 'waiting', 'reserved', 'matched', 'cancelled', 'expired')),
        ticket_json TEXT NOT NULL,
        pool_revision INTEGER NOT NULL,
        waiting_count INTEGER NOT NULL,
        active_count INTEGER NOT NULL,
        occurred_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS
        idx_flarelobby_matchmaking_events_ticket
        ON flarelobby_matchmaking_events (ticket_id, event_id);

      INSERT INTO flarelobby_matchmaking_schema_migrations (version, applied_at)
      VALUES (1, ?)
    `,
      Date.now(),
    );
  }

  if (currentVersion < 2) {
    sql.exec(
      `ALTER TABLE flarelobby_matchmaking_pools
       ADD COLUMN search_policy_json TEXT`,
    );
    sql.exec(
      `UPDATE flarelobby_matchmaking_pools
       SET search_policy_json = ?
       WHERE search_policy_json IS NULL`,
      JSON.stringify(normalizeMatchmakingSearchPolicy()),
    );
    sql.exec(
      `INSERT INTO flarelobby_matchmaking_schema_migrations (version, applied_at)
       VALUES (2, ?)`,
      Date.now(),
    );
  }

  if (currentVersion < 3) {
    sql.exec(
      `ALTER TABLE flarelobby_matchmaking_pools
       ADD COLUMN match_room_json TEXT`,
    );
    sql.exec(
      `UPDATE flarelobby_matchmaking_pools
       SET match_room_json = ?
       WHERE match_room_json IS NULL`,
      JSON.stringify(normalizeMatchmakingMatchRoomOptions()),
    );
    sql.exec(
      `
      CREATE TABLE IF NOT EXISTS flarelobby_matchmaking_match_intents (
        match_id TEXT PRIMARY KEY,
        candidate_id TEXT NOT NULL UNIQUE,
        pool_id TEXT NOT NULL,
        room_id TEXT NOT NULL UNIQUE,
        candidate_json TEXT NOT NULL,
        initialization_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'initializing', 'matched', 'failed')),
        attempt_count INTEGER NOT NULL,
        max_attempts INTEGER NOT NULL,
        next_attempt_at INTEGER,
        last_error_code TEXT,
        result_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS
        idx_flarelobby_matchmaking_match_intents_retry
        ON flarelobby_matchmaking_match_intents (status, next_attempt_at, match_id);

      INSERT INTO flarelobby_matchmaking_schema_migrations (version, applied_at)
      VALUES (3, ?)
    `,
      Date.now(),
    );
  }

  if (currentVersion < 4) {
    sql.exec(
      `ALTER TABLE flarelobby_matchmaking_pools
       ADD COLUMN max_party_size INTEGER NOT NULL DEFAULT 1`,
    );
    sql.exec(
      `ALTER TABLE flarelobby_matchmaking_pools
       ADD COLUMN team_size INTEGER NOT NULL DEFAULT 1`,
    );
    sql.exec(
      `
      ALTER TABLE flarelobby_matchmaking_tickets ADD COLUMN members_json TEXT;

      ALTER TABLE flarelobby_matchmaking_tickets ADD COLUMN party_id TEXT;

      ALTER TABLE flarelobby_matchmaking_tickets ADD COLUMN party_revision INTEGER;

      CREATE TABLE IF NOT EXISTS flarelobby_matchmaking_queue_players (
        player_id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL
      );

      INSERT INTO flarelobby_matchmaking_schema_migrations (version, applied_at)
      VALUES (4, ?)
    `,
      Date.now(),
    );
  }

  if (currentVersion < 5) {
    sql.exec(
      `
      CREATE TABLE flarelobby_queue_releases (
        ticket_id TEXT PRIMARY KEY, party_id TEXT NOT NULL, retry_at INTEGER NOT NULL
      );
      CREATE INDEX idx_queue_retry ON flarelobby_queue_releases(retry_at);
      CREATE INDEX idx_queue_ticket ON flarelobby_matchmaking_queue_players(ticket_id);
      DELETE FROM flarelobby_matchmaking_queue_players WHERE NOT EXISTS (
        SELECT 1 FROM flarelobby_matchmaking_tickets t WHERE t.ticket_id=flarelobby_matchmaking_queue_players.ticket_id
          AND t.status IN ('creating','waiting','reserved')
      );
      CREATE INDEX idx_terminal_time ON flarelobby_matchmaking_tickets(COALESCE(matched_at, cancelled_at, expired_at));
      CREATE INDEX idx_command_ticket ON flarelobby_matchmaking_processed_commands(json_extract(result_json,'$.id')) WHERE json_valid(result_json);
      INSERT INTO flarelobby_matchmaking_schema_migrations (version, applied_at) VALUES (5, ?)
    `,
      Date.now(),
    );
  }

  if (currentVersion < 6) {
    sql.exec(
      `
      ALTER TABLE flarelobby_matchmaking_events ADD COLUMN search_width INTEGER;
      ALTER TABLE flarelobby_matchmaking_pools ADD COLUMN continue_search_at INTEGER;
      INSERT INTO flarelobby_matchmaking_schema_migrations (version, applied_at) VALUES (6, ?)
    `,
      Date.now(),
    );
  }

  if (currentVersion < 7) {
    sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_flarelobby_matchmaking_waiting_order
        ON flarelobby_matchmaking_tickets (queued_at, ticket_id)
        WHERE status = 'waiting' AND queued_at IS NOT NULL;
      INSERT INTO flarelobby_matchmaking_schema_migrations (version, applied_at) VALUES (7, ?)`,
      Date.now(),
    );
  }

  if (currentVersion < 8) {
    sql.exec(
      `
      CREATE TABLE flarelobby_commands_v8 (
        request_id TEXT NOT NULL, command TEXT NOT NULL, player_id TEXT NOT NULL,
        payload_json TEXT NOT NULL, result_json TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (player_id, request_id)
      );
      INSERT INTO flarelobby_commands_v8
        SELECT request_id, command, player_id, payload_json, result_json, created_at
        FROM flarelobby_matchmaking_processed_commands;
      DROP TABLE flarelobby_matchmaking_processed_commands;
      ALTER TABLE flarelobby_commands_v8 RENAME TO flarelobby_matchmaking_processed_commands;
      CREATE INDEX idx_command_ticket ON flarelobby_matchmaking_processed_commands(json_extract(result_json,'$.id')) WHERE json_valid(result_json);
      INSERT INTO flarelobby_matchmaking_schema_migrations (version, applied_at) VALUES (8, ?)`,
      Date.now(),
    );
  }
}
