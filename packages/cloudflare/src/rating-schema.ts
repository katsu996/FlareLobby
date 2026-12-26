import { FlareLobbyError } from "@flarelobby/core";

const RATING_SCHEMA_STATEMENTS = Object.freeze([
  `CREATE TABLE IF NOT EXISTS flarelobby_rating_seasons (
     game_id TEXT NOT NULL,
     season_id TEXT NOT NULL,
     pool_id TEXT NOT NULL,
     initial_rating REAL NOT NULL,
     k_factor REAL NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (game_id, season_id, pool_id)
   )`,
  `CREATE TABLE IF NOT EXISTS flarelobby_ratings (
     player_id TEXT NOT NULL,
     game_id TEXT NOT NULL,
     season_id TEXT NOT NULL,
     pool_id TEXT NOT NULL,
     mode TEXT NOT NULL,
     region TEXT NOT NULL,
     rating_value REAL NOT NULL,
     version INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (player_id, game_id, season_id, pool_id, mode, region),
     FOREIGN KEY (game_id, season_id, pool_id)
       REFERENCES flarelobby_rating_seasons (game_id, season_id, pool_id)
   )`,
  `CREATE TABLE IF NOT EXISTS flarelobby_rating_matches (
     match_id TEXT PRIMARY KEY,
     result_id TEXT NOT NULL UNIQUE,
     game_id TEXT NOT NULL,
     season_id TEXT NOT NULL,
     pool_id TEXT NOT NULL,
     mode TEXT NOT NULL,
     region TEXT NOT NULL,
     player_a_id TEXT NOT NULL,
     player_b_id TEXT NOT NULL,
     result REAL NOT NULL CHECK (result IN (0, 0.5, 1)),
     rating_a_before REAL NOT NULL,
     rating_b_before REAL NOT NULL,
     delta_a INTEGER NOT NULL,
     delta_b INTEGER NOT NULL,
     rating_a_after REAL NOT NULL,
     rating_b_after REAL NOT NULL,
     created_at INTEGER NOT NULL,
     applied_at INTEGER NOT NULL,
     FOREIGN KEY (game_id, season_id, pool_id)
       REFERENCES flarelobby_rating_seasons (game_id, season_id, pool_id)
   )`,
  `CREATE TABLE IF NOT EXISTS flarelobby_rating_match_participants (
     match_id TEXT NOT NULL,
     slot TEXT NOT NULL CHECK (slot IN ('A', 'B')),
     player_id TEXT NOT NULL,
     score REAL NOT NULL CHECK (score IN (0, 0.5, 1)),
     rating_before REAL NOT NULL,
     delta INTEGER NOT NULL,
     rating_after REAL NOT NULL,
     version_before INTEGER NOT NULL,
     version_after INTEGER NOT NULL,
     PRIMARY KEY (match_id, slot),
     UNIQUE (match_id, player_id),
     FOREIGN KEY (match_id) REFERENCES flarelobby_rating_matches (match_id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_flarelobby_ratings_pool_player
     ON flarelobby_ratings (game_id, season_id, pool_id, player_id)`,
  `CREATE INDEX IF NOT EXISTS idx_flarelobby_rating_matches_pool_time
     ON flarelobby_rating_matches (
       game_id, season_id, pool_id, applied_at DESC, match_id DESC
     )`,
  `CREATE INDEX IF NOT EXISTS idx_flarelobby_rating_matches_player_a_time
     ON flarelobby_rating_matches (
       game_id, season_id, pool_id, player_a_id,
       applied_at DESC, match_id DESC
     )`,
  `CREATE INDEX IF NOT EXISTS idx_flarelobby_rating_matches_player_b_time
     ON flarelobby_rating_matches (
       game_id, season_id, pool_id, player_b_id,
       applied_at DESC, match_id DESC
     )`,
  `CREATE TABLE IF NOT EXISTS flarelobby_team_rating_matches (
     match_id TEXT PRIMARY KEY,
     result_id TEXT NOT NULL UNIQUE,
     game_id TEXT NOT NULL,
     season_id TEXT NOT NULL,
     pool_id TEXT NOT NULL,
     mode TEXT NOT NULL,
     region TEXT NOT NULL,
     team_a_id TEXT NOT NULL,
     team_b_id TEXT NOT NULL,
     result REAL NOT NULL CHECK (result IN (0, 0.5, 1)),
     created_at INTEGER NOT NULL,
     applied_at INTEGER NOT NULL,
     FOREIGN KEY (game_id, season_id, pool_id)
       REFERENCES flarelobby_rating_seasons (game_id, season_id, pool_id)
   )`,
  `CREATE TABLE IF NOT EXISTS flarelobby_team_rating_match_participants (
     match_id TEXT NOT NULL,
     slot TEXT NOT NULL CHECK (slot IN ('A', 'B')),
     player_id TEXT NOT NULL,
     team_id TEXT NOT NULL,
     score REAL NOT NULL CHECK (score IN (0, 0.5, 1)),
     rating_before REAL NOT NULL,
     delta INTEGER NOT NULL,
     rating_after REAL NOT NULL,
     version_before INTEGER NOT NULL,
     version_after INTEGER NOT NULL,
     PRIMARY KEY (match_id, player_id),
     FOREIGN KEY (match_id)
       REFERENCES flarelobby_team_rating_matches (match_id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_flarelobby_team_rating_matches_pool_time
     ON flarelobby_team_rating_matches (
       game_id, season_id, pool_id, applied_at DESC, match_id DESC
     )`,
  `CREATE INDEX IF NOT EXISTS idx_flarelobby_team_rating_match_participants_player
     ON flarelobby_team_rating_match_participants (
       player_id, match_id
     )`,
] as const);

/**
 * 既存テーブルへの列追加です。`migrations/0005_rating_algorithm.sql` と
 * 同じ内容を Worker 実行時に冪等へ適用します。列が既に存在する場合は
 * 何もしません。
 */
const RATING_SCHEMA_UPGRADES = Object.freeze([
  {
    table: "flarelobby_rating_seasons",
    column: "algorithm",
    statement:
      "ALTER TABLE flarelobby_rating_seasons ADD COLUMN algorithm TEXT NOT NULL DEFAULT 'elo'",
  },
  {
    table: "flarelobby_ratings",
    column: "rating_deviation",
    statement:
      "ALTER TABLE flarelobby_ratings ADD COLUMN rating_deviation REAL",
  },
  {
    table: "flarelobby_ratings",
    column: "rating_volatility",
    statement:
      "ALTER TABLE flarelobby_ratings ADD COLUMN rating_volatility REAL",
  },
] as const);

const schemaInitialization = new WeakMap<D1Database, Promise<unknown>>();

/** レーティング用の D1 テーブルを Worker 実行ごとに一度だけ作成します。 */
export async function ensureRatingSchema(database: D1Database): Promise<void> {
  const cached = schemaInitialization.get(database);
  if (cached !== undefined) {
    await cached;
    return;
  }

  const initialization = (async () => {
    await database.batch(
      RATING_SCHEMA_STATEMENTS.map((statement) => database.prepare(statement)),
    );
    await applyRatingSchemaUpgrades(database);
  })().catch(() => {
    schemaInitialization.delete(database);
    throw new FlareLobbyError("CONNECTION_FAILED");
  });
  schemaInitialization.set(database, initialization);
  await initialization;
}

/** 既存テーブルへ不足しているレーティング列を追加します。 */
async function applyRatingSchemaUpgrades(database: D1Database): Promise<void> {
  const tables = [
    ...new Set(RATING_SCHEMA_UPGRADES.map((upgrade) => upgrade.table)),
  ];
  const existingColumns = new Map<string, Set<string>>();

  for (const table of tables) {
    const result = await database
      .prepare(`PRAGMA table_info(${table})`)
      .all<{ name: unknown }>();
    existingColumns.set(
      table,
      new Set(result.results.map((row) => String(row["name"]))),
    );
  }

  const statements = RATING_SCHEMA_UPGRADES.filter(
    (upgrade) => !existingColumns.get(upgrade.table)?.has(upgrade.column),
  ).map((upgrade) => database.prepare(upgrade.statement));

  if (statements.length > 0) {
    try {
      await database.batch(statements);
    } catch (error) {
      // 同時実行では同じ列への ALTER TABLE ADD COLUMN が競合しうるため、
      // duplicate column エラーだけは無視して列の存在確認へ進みます。
      if (!isDuplicateColumnError(error)) {
        throw error;
      }
    }
  }

  await assertUpgradeColumnsExist(database);
}

function isDuplicateColumnError(error: unknown): boolean {
  return error instanceof Error && /duplicate column/i.test(error.message);
}

/** 必要な列がすべて存在することを再読込して確認します。 */
async function assertUpgradeColumnsExist(database: D1Database): Promise<void> {
  const tables = [
    ...new Set(RATING_SCHEMA_UPGRADES.map((upgrade) => upgrade.table)),
  ];
  for (const table of tables) {
    const required = RATING_SCHEMA_UPGRADES.filter(
      (upgrade) => upgrade.table === table,
    ).map((upgrade) => upgrade.column);
    const result = await database
      .prepare(`PRAGMA table_info(${table})`)
      .all<{ name: unknown }>();
    const columns = new Set(result.results.map((row) => String(row["name"])));

    for (const column of required) {
      if (!columns.has(column)) {
        throw new Error(
          `レーティングスキーマの列 ${table}.${column} を確認できませんでした。`,
        );
      }
    }
  }
}
