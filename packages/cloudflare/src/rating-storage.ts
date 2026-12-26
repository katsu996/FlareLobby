import { FlareLobbyError } from "@flarelobby/core";
import type { MatchmakingPool, Rating, RatingResult } from "@flarelobby/core";
import type {
  RatingAlgorithm,
  RatingConfiguration,
  MatchResultRegistrationInput,
  RatingMatchParticipant,
  RatingMatchRecord,
  MatchResultRegistration,
  TeamMatchResultRegistrationInput,
  TeamRatingMatchParticipant,
  TeamRatingMatchRecord,
  TeamMatchResultRegistration,
} from "./rating.js";

interface SeasonRow extends Record<string, unknown> {
  gameId: string;
  seasonId: string;
  poolId: string;
  initialRating: number;
  kFactor: number;
  algorithm: RatingAlgorithm;
}

export interface RatingRow extends Record<string, unknown> {
  playerId: string;
  gameId: string;
  seasonId: string;
  poolId: string;
  mode: string;
  region: string;
  value: number;
  version: number;
  /** Glicko-2 の現在の RD です。ELO のみの Pool や旧データでは null です。 */
  deviation: number | null;
  /** Glicko-2 の現在のボラティリティです。ELO のみの Pool や旧データでは null です。 */
  volatility: number | null;
}

export interface MatchRow extends Record<string, unknown> {
  matchId: string;
  resultId: string;
  gameId: string;
  seasonId: string;
  poolId: string;
  mode: string;
  region: string;
  playerAId: string;
  playerBId: string;
  result: RatingResult;
  ratingABefore: number;
  ratingBBefore: number;
  deltaA: number;
  deltaB: number;
  ratingAAfter: number;
  ratingBAfter: number;
  createdAt: number;
  appliedAt: number;
}

interface ParticipantRow extends Record<string, unknown> {
  matchId: string;
  slot: "A" | "B";
  playerId: string;
  score: RatingResult;
  ratingBefore: number;
  delta: number;
  ratingAfter: number;
  versionBefore: number;
  versionAfter: number;
}

export async function ensureRatingRows(
  database: D1Database,
  pool: MatchmakingPool,
  playerIds: readonly string[],
  configuration: Required<RatingConfiguration>,
): Promise<void> {
  const now = Date.now();

  try {
    const results = await database.batch([
      database
        .prepare(
          `INSERT OR IGNORE INTO flarelobby_rating_seasons (
             game_id, season_id, pool_id, initial_rating, k_factor,
             algorithm, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          pool.gameId,
          pool.seasonId,
          pool.id,
          configuration.initialRating,
          configuration.kFactor,
          configuration.algorithm,
          now,
          now,
        ),
      prepareSeasonRead(database, pool),
      ...playerIds.map((playerId) =>
        createRatingInsert(database, pool, playerId, configuration, now),
      ),
    ]);
    const season = toSeasonRow(firstResultRow(results[1]));
    if (!season) throw new FlareLobbyError("CONNECTION_FAILED");
    if (season.algorithm !== configuration.algorithm)
      throw new FlareLobbyError("CONFLICT", {
        message: "レーティング方式が Season の作成時設定と一致しません。",
      });
  } catch (error) {
    throw normalizeRatingError(error);
  }
}

function prepareSeasonRead(
  database: D1Database,
  pool: MatchmakingPool,
): D1PreparedStatement {
  return database
    .prepare(
      `SELECT
         game_id AS gameId,
         season_id AS seasonId,
         pool_id AS poolId,
         initial_rating AS initialRating,
         k_factor AS kFactor,
         algorithm AS algorithm
       FROM flarelobby_rating_seasons
       WHERE game_id = ? AND season_id = ? AND pool_id = ?`,
    )
    .bind(pool.gameId, pool.seasonId, pool.id);
}

export async function readTeamRatingState(
  database: D1Database,
  pool: MatchmakingPool,
  playerIds: readonly string[],
): Promise<readonly [SeasonRow | null, readonly RatingRow[] | null]> {
  const seasonStatement = prepareSeasonRead(database, pool);
  const ratingStatement = database.prepare(
    `SELECT
       player_id AS playerId,
       game_id AS gameId,
       season_id AS seasonId,
       pool_id AS poolId,
       mode,
       region,
       rating_value AS value,
       version,
       rating_deviation AS deviation,
       rating_volatility AS volatility
     FROM flarelobby_ratings
     WHERE game_id = ? AND season_id = ? AND pool_id = ?
       AND mode = ? AND region = ?
       AND player_id IN (SELECT value FROM json_each(?))`,
  );

  try {
    const results = await database.batch([
      seasonStatement,
      ratingStatement.bind(
        pool.gameId,
        pool.seasonId,
        pool.id,
        pool.mode,
        pool.region,
        JSON.stringify(playerIds),
      ),
    ]);
    const season = toSeasonRow(firstResultRow(results[0]));
    const ratings = (results[1]?.results ?? [])
      .map((row) => toRatingRow(asRecord(row)))
      .filter((row): row is RatingRow => row !== null);

    if (season === null || ratings.length !== playerIds.length) {
      return [season, null];
    }

    return [season, ratings];
  } catch (error) {
    throw normalizeRatingError(error);
  }
}

export function requireRatingRow(row: RatingRow | undefined): RatingRow {
  if (row === undefined) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
  return row;
}

export async function findExistingTeamMatch(
  database: D1Database,
  matchId: string,
  resultId: string,
): Promise<TeamMatchRow | null> {
  try {
    const matchStatement = database
      .prepare(`${TEAM_MATCH_SELECT} WHERE match_id = ?`)
      .bind(matchId);
    const resultStatement = database
      .prepare(`${TEAM_MATCH_SELECT} WHERE result_id = ?`)
      .bind(resultId);
    const results = await database.batch([
      matchStatement,
      resultStatement,
      database
        .prepare(
          "SELECT 1 FROM flarelobby_rating_matches WHERE match_id=? OR result_id=? LIMIT 1",
        )
        .bind(matchId, resultId),
    ]);
    if (firstResultRow(results[2])) throw new FlareLobbyError("CONFLICT");
    return (
      toTeamMatchRow(firstResultRow(results[0])) ??
      toTeamMatchRow(firstResultRow(results[1]))
    );
  } catch (error) {
    throw normalizeRatingError(error);
  }
}

export async function resolveExistingTeamMatch(
  existing: TeamMatchRow,
  pool: MatchmakingPool,
  input: TeamMatchResultRegistrationInput,
  database: D1Database,
): Promise<TeamMatchResultRegistration> {
  if (
    existing.matchId !== input.matchId ||
    existing.resultId !== input.resultId ||
    existing.gameId !== pool.gameId ||
    existing.seasonId !== pool.seasonId ||
    existing.poolId !== pool.id ||
    existing.mode !== pool.mode ||
    existing.region !== pool.region ||
    existing.teamAId !== input.teamAId ||
    existing.teamBId !== input.teamBId ||
    existing.result !== input.result
  ) {
    throw new FlareLobbyError("CONFLICT", {
      message: "同じ試合または結果識別子へ異なる結果を適用できません。",
    });
  }

  const record = await readTeamMatchRecord(database, existing.matchId);
  if (record === null) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }

  for (const slot of ["A", "B"] as const) {
    const expected = slot === "A" ? input.playerAIds : input.playerBIds;
    const stored = record.participants
      .filter((p) => p.slot === slot)
      .map((p) => p.playerId)
      .sort();
    if (
      stored.length !== expected.length ||
      stored.some((id, i) => id !== expected[i])
    )
      throw new FlareLobbyError("CONFLICT");
  }
  return Object.freeze({ match: record, applied: false });
}

export async function readTeamMatchRecords(
  database: D1Database,
  matches: readonly TeamMatchRow[],
): Promise<readonly TeamRatingMatchRecord[]> {
  if (!matches.length) return [];
  const rows = await database
    .prepare(`${TEAM_PARTICIPANT_SELECT}
    WHERE match_id IN (SELECT value FROM json_each(?)) ORDER BY slot, player_id`)
    .bind(JSON.stringify(matches.map((m) => m.matchId)))
    .all<Record<string, unknown>>();
  const participants = new Map<string, TeamParticipantRow[]>();
  for (const row of rows.results) {
    const participant = requireTeamParticipantRow(toTeamParticipantRow(row));
    const group = participants.get(participant.matchId) ?? [];
    group.push(participant);
    participants.set(participant.matchId, group);
  }
  return matches.map((match) =>
    toTeamMatchRecord(match, participants.get(match.matchId) ?? []),
  );
}

export async function readTeamMatchRecord(
  database: D1Database,
  matchId: string,
): Promise<TeamRatingMatchRecord | null> {
  try {
    const match = await database
      .prepare(`${TEAM_MATCH_SELECT} WHERE match_id = ?`)
      .bind(matchId)
      .first<Record<string, unknown>>();

    if (match === null) {
      return null;
    }

    const records = await readTeamMatchRecords(database, [
      requireTeamMatchRow(toTeamMatchRow(match)),
    ]);
    return records[0] ?? null;
  } catch (error) {
    throw normalizeRatingError(error);
  }
}

export const TEAM_MATCH_SELECT = `SELECT
  match_id AS matchId,
  result_id AS resultId,
  game_id AS gameId,
  season_id AS seasonId,
  pool_id AS poolId,
  mode,
  region,
  team_a_id AS teamAId,
  team_b_id AS teamBId,
  result,
  created_at AS createdAt,
  applied_at AS appliedAt
FROM flarelobby_team_rating_matches`;

const TEAM_PARTICIPANT_SELECT = `SELECT
  match_id AS matchId,
  slot,
  player_id AS playerId,
  team_id AS teamId,
  score,
  rating_before AS ratingBefore,
  delta,
  rating_after AS ratingAfter,
  version_before AS versionBefore,
  version_after AS versionAfter
FROM flarelobby_team_rating_match_participants`;

export interface TeamMatchRow {
  readonly matchId: string;
  readonly resultId: string;
  readonly gameId: string;
  readonly seasonId: string;
  readonly poolId: string;
  readonly mode: string;
  readonly region: string;
  readonly teamAId: string;
  readonly teamBId: string;
  readonly result: RatingResult;
  readonly createdAt: number;
  readonly appliedAt: number;
}

interface TeamParticipantRow {
  readonly matchId: string;
  readonly slot: "A" | "B";
  readonly playerId: string;
  readonly teamId: string;
  readonly score: RatingResult;
  readonly ratingBefore: number;
  readonly delta: number;
  readonly ratingAfter: number;
  readonly versionBefore: number;
  readonly versionAfter: number;
}

function toTeamMatchRow(
  row: Record<string, unknown> | null,
): TeamMatchRow | null {
  if (
    row === null ||
    !isNonEmptyString(row["matchId"]) ||
    !isNonEmptyString(row["resultId"]) ||
    !isNonEmptyString(row["gameId"]) ||
    !isNonEmptyString(row["seasonId"]) ||
    !isNonEmptyString(row["poolId"]) ||
    !isNonEmptyString(row["mode"]) ||
    !isNonEmptyString(row["region"]) ||
    !isNonEmptyString(row["teamAId"]) ||
    !isNonEmptyString(row["teamBId"]) ||
    !isRatingResult(row["result"]) ||
    !isSafeInteger(row["createdAt"]) ||
    !isSafeInteger(row["appliedAt"])
  ) {
    return null;
  }

  return {
    matchId: row["matchId"],
    resultId: row["resultId"],
    gameId: row["gameId"],
    seasonId: row["seasonId"],
    poolId: row["poolId"],
    mode: row["mode"],
    region: row["region"],
    teamAId: row["teamAId"],
    teamBId: row["teamBId"],
    result: row["result"],
    createdAt: row["createdAt"],
    appliedAt: row["appliedAt"],
  };
}

function toTeamParticipantRow(
  row: Record<string, unknown> | null,
): TeamParticipantRow | null {
  if (
    row === null ||
    !isNonEmptyString(row["matchId"]) ||
    (row["slot"] !== "A" && row["slot"] !== "B") ||
    !isNonEmptyString(row["playerId"]) ||
    !isNonEmptyString(row["teamId"]) ||
    !isRatingResult(row["score"]) ||
    !isFiniteNumber(row["ratingBefore"]) ||
    !isSafeIntegerValue(row["delta"]) ||
    !isFiniteNumber(row["ratingAfter"]) ||
    !isSafeInteger(row["versionBefore"]) ||
    !isSafeInteger(row["versionAfter"])
  ) {
    return null;
  }

  return {
    matchId: row["matchId"],
    slot: row["slot"],
    playerId: row["playerId"],
    teamId: row["teamId"],
    score: row["score"],
    ratingBefore: row["ratingBefore"],
    delta: row["delta"],
    ratingAfter: row["ratingAfter"],
    versionBefore: row["versionBefore"],
    versionAfter: row["versionAfter"],
  };
}

function toTeamMatchRecord(
  row: TeamMatchRow,
  participantRows: readonly TeamParticipantRow[],
): TeamRatingMatchRecord {
  return Object.freeze({
    matchId: row.matchId,
    resultId: row.resultId,
    pool: Object.freeze({
      id: row.poolId,
      gameId: row.gameId,
      seasonId: row.seasonId,
      mode: row.mode,
      region: row.region,
    }),
    result: row.result,
    teamIds: Object.freeze([row.teamAId, row.teamBId]) as readonly [
      string,
      string,
    ],
    participants: Object.freeze(participantRows.map(toTeamParticipantRecord)),
    createdAt: new Date(row.createdAt).toISOString(),
    appliedAt: new Date(row.appliedAt).toISOString(),
  });
}

function toTeamParticipantRecord(
  row: TeamParticipantRow,
): TeamRatingMatchParticipant {
  return Object.freeze({
    slot: row.slot,
    playerId: row.playerId,
    teamId: row.teamId,
    score: row.score,
    ratingBefore: row.ratingBefore,
    delta: row.delta,
    ratingAfter: row.ratingAfter,
    versionBefore: row.versionBefore,
    versionAfter: row.versionAfter,
  });
}

export function toRatingResult(value: number): RatingResult {
  if (!isRatingResult(value)) {
    throw new Error("ELO の内部計算結果が不正です。");
  }

  return value;
}

function requireTeamMatchRow(row: TeamMatchRow | null): TeamMatchRow {
  if (row === null) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
  return row;
}

function requireTeamParticipantRow(
  row: TeamParticipantRow | null,
): TeamParticipantRow {
  if (row === null) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
  return row;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isSafeIntegerValue(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function createRatingInsert(
  database: D1Database,
  pool: MatchmakingPool,
  playerId: string,
  configuration: Required<RatingConfiguration>,
  now: number,
): D1PreparedStatement {
  return database
    .prepare(
      `INSERT OR IGNORE INTO flarelobby_ratings (
         player_id, game_id, season_id, pool_id, mode, region,
         rating_value, version, created_at, updated_at,
         rating_deviation, rating_volatility
       ) SELECT ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM flarelobby_rating_seasons
           WHERE game_id = ? AND season_id = ? AND pool_id = ? AND algorithm = ?)`,
    )
    .bind(
      playerId,
      pool.gameId,
      pool.seasonId,
      pool.id,
      pool.mode,
      pool.region,
      configuration.initialRating,
      now,
      now,
      ...createDeviationBinds(configuration),
      pool.gameId,
      pool.seasonId,
      pool.id,
      configuration.algorithm,
    );
}

export async function readRatingState(
  database: D1Database,
  pool: MatchmakingPool,
  playerAId: string,
  playerBId: string,
): Promise<readonly [SeasonRow | null, RatingRow | null, RatingRow | null]> {
  const seasonStatement = prepareSeasonRead(database, pool);
  const ratingStatement = database.prepare(
    `SELECT
       player_id AS playerId,
       game_id AS gameId,
       season_id AS seasonId,
       pool_id AS poolId,
       mode,
       region,
       rating_value AS value,
       version,
       rating_deviation AS deviation,
       rating_volatility AS volatility
     FROM flarelobby_ratings
     WHERE player_id = ? AND game_id = ? AND season_id = ?
       AND pool_id = ? AND mode = ? AND region = ?`,
  );

  try {
    const results = await database.batch([
      seasonStatement,
      ratingStatement.bind(
        playerAId,
        pool.gameId,
        pool.seasonId,
        pool.id,
        pool.mode,
        pool.region,
      ),
      ratingStatement.bind(
        playerBId,
        pool.gameId,
        pool.seasonId,
        pool.id,
        pool.mode,
        pool.region,
      ),
    ]);

    return [
      toSeasonRow(firstResultRow(results[0])),
      toRatingRow(firstResultRow(results[1])),
      toRatingRow(firstResultRow(results[2])),
    ];
  } catch (error) {
    throw normalizeRatingError(error);
  }
}

export async function readRatingRow(
  database: D1Database,
  pool: MatchmakingPool,
  playerId: string,
): Promise<RatingRow | null> {
  try {
    const row = await database
      .prepare(
        `SELECT
           player_id AS playerId,
           game_id AS gameId,
           season_id AS seasonId,
           pool_id AS poolId,
           mode,
           region,
           rating_value AS value,
           version,
           rating_deviation AS deviation,
           rating_volatility AS volatility
         FROM flarelobby_ratings
         WHERE player_id = ? AND game_id = ? AND season_id = ?
           AND pool_id = ? AND mode = ? AND region = ?`,
      )
      .bind(
        playerId,
        pool.gameId,
        pool.seasonId,
        pool.id,
        pool.mode,
        pool.region,
      )
      .first<Record<string, unknown>>();
    return toRatingRow(row);
  } catch (error) {
    throw normalizeRatingError(error);
  }
}

export async function findExistingMatch(
  database: D1Database,
  matchId: string,
  resultId: string,
): Promise<MatchRow | null> {
  try {
    const matchStatement = database
      .prepare(`${MATCH_SELECT} WHERE match_id = ?`)
      .bind(matchId);
    const resultStatement = database
      .prepare(`${MATCH_SELECT} WHERE result_id = ?`)
      .bind(resultId);
    const results = await database.batch([
      matchStatement,
      resultStatement,
      database
        .prepare(
          "SELECT 1 FROM flarelobby_team_rating_matches WHERE match_id=? OR result_id=? LIMIT 1",
        )
        .bind(matchId, resultId),
    ]);
    if (firstResultRow(results[2])) throw new FlareLobbyError("CONFLICT");
    return (
      toMatchRow(firstResultRow(results[0])) ??
      toMatchRow(firstResultRow(results[1]))
    );
  } catch (error) {
    throw normalizeRatingError(error);
  }
}

export async function resolveExistingMatch(
  existing: MatchRow,
  pool: MatchmakingPool,
  input: MatchResultRegistrationInput,
  database: D1Database,
): Promise<MatchResultRegistration> {
  if (
    existing.matchId !== input.matchId ||
    existing.resultId !== input.resultId ||
    existing.gameId !== pool.gameId ||
    existing.seasonId !== pool.seasonId ||
    existing.poolId !== pool.id ||
    existing.mode !== pool.mode ||
    existing.region !== pool.region ||
    existing.playerAId !== input.playerAId ||
    existing.playerBId !== input.playerBId ||
    existing.result !== input.result
  ) {
    throw new FlareLobbyError("CONFLICT", {
      message: "同じ試合または結果識別子へ異なる結果を適用できません。",
    });
  }

  const record = await readMatchRecord(database, existing.matchId);
  if (record === null) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }

  return Object.freeze({ match: record, applied: false });
}

export async function readMatchRecord(
  database: D1Database,
  matchId: string,
): Promise<RatingMatchRecord | null> {
  try {
    const match = await database
      .prepare(`${MATCH_SELECT} WHERE match_id = ?`)
      .bind(matchId)
      .first<MatchRow>();

    if (match === null) {
      return null;
    }

    const participants = await database
      .prepare(
        `${PARTICIPANT_SELECT}
         WHERE match_id = ?
         ORDER BY slot ASC`,
      )
      .bind(matchId)
      .all<ParticipantRow>();

    return toMatchRecord(match, participants.results);
  } catch (error) {
    throw normalizeRatingError(error);
  }
}

export async function readMatchRecords(
  database: D1Database,
  matches: readonly MatchRow[],
): Promise<readonly RatingMatchRecord[]> {
  if (matches.length === 0) {
    return [];
  }

  const placeholders = matches.map(() => "?").join(", ");
  try {
    const participants = await database
      .prepare(
        `${PARTICIPANT_SELECT}
         WHERE match_id IN (${placeholders})
         ORDER BY match_id ASC, slot ASC`,
      )
      .bind(...matches.map((match) => match.matchId))
      .all<ParticipantRow>();
    const byMatch = new Map<string, ParticipantRow[]>();

    for (const participant of participants.results) {
      const rows = byMatch.get(participant.matchId) ?? [];
      rows.push(participant);
      byMatch.set(participant.matchId, rows);
    }

    return matches.map((match) =>
      toMatchRecord(match, byMatch.get(match.matchId) ?? []),
    );
  } catch (error) {
    throw normalizeRatingError(error);
  }
}

export const MATCH_SELECT = `SELECT
  match_id AS matchId,
  result_id AS resultId,
  game_id AS gameId,
  season_id AS seasonId,
  pool_id AS poolId,
  mode,
  region,
  player_a_id AS playerAId,
  player_b_id AS playerBId,
  result,
  rating_a_before AS ratingABefore,
  rating_b_before AS ratingBBefore,
  delta_a AS deltaA,
  delta_b AS deltaB,
  rating_a_after AS ratingAAfter,
  rating_b_after AS ratingBAfter,
  created_at AS createdAt,
  applied_at AS appliedAt
FROM flarelobby_rating_matches`;

const PARTICIPANT_SELECT = `SELECT
  match_id AS matchId,
  slot,
  player_id AS playerId,
  score,
  rating_before AS ratingBefore,
  delta,
  rating_after AS ratingAfter,
  version_before AS versionBefore,
  version_after AS versionAfter
FROM flarelobby_rating_match_participants`;

export function toRating(row: RatingRow): Rating {
  return Object.freeze({
    playerId: row.playerId,
    poolId: row.poolId,
    value: row.value,
  });
}

function toMatchRecord(
  row: MatchRow,
  participantRows: readonly ParticipantRow[],
): RatingMatchRecord {
  const participants = participantRows
    .slice()
    .sort((left, right) => left.slot.localeCompare(right.slot));

  if (
    participants.length !== 2 ||
    participants[0]?.slot !== "A" ||
    participants[1]?.slot !== "B"
  ) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }

  return Object.freeze({
    matchId: row.matchId,
    resultId: row.resultId,
    pool: Object.freeze({
      id: row.poolId,
      gameId: row.gameId,
      seasonId: row.seasonId,
      mode: row.mode,
      region: row.region,
    }),
    result: row.result,
    participants: Object.freeze([
      toParticipantRecord(participants[0]),
      toParticipantRecord(participants[1]),
    ]) as readonly [RatingMatchParticipant, RatingMatchParticipant],
    createdAt: new Date(row.createdAt).toISOString(),
    appliedAt: new Date(row.appliedAt).toISOString(),
  });
}

function toParticipantRecord(row: ParticipantRow): RatingMatchParticipant {
  return Object.freeze({
    slot: row.slot,
    playerId: row.playerId,
    score: row.score,
    ratingBefore: row.ratingBefore,
    delta: row.delta,
    ratingAfter: row.ratingAfter,
    versionBefore: row.versionBefore,
    versionAfter: row.versionAfter,
  });
}

function toSeasonRow(row: Record<string, unknown> | null): SeasonRow | null {
  if (
    row === null ||
    !isNonEmptyString(row["gameId"]) ||
    !isNonEmptyString(row["seasonId"]) ||
    !isNonEmptyString(row["poolId"]) ||
    !isFiniteNumber(row["initialRating"]) ||
    !isFiniteNumber(row["kFactor"]) ||
    !isRatingAlgorithm(row["algorithm"])
  ) {
    return null;
  }

  return {
    gameId: row["gameId"],
    seasonId: row["seasonId"],
    poolId: row["poolId"],
    initialRating: row["initialRating"],
    kFactor: row["kFactor"],
    algorithm: row["algorithm"],
  };
}

function toRatingRow(row: Record<string, unknown> | null): RatingRow | null {
  if (
    row === null ||
    !isNonEmptyString(row["playerId"]) ||
    !isNonEmptyString(row["gameId"]) ||
    !isNonEmptyString(row["seasonId"]) ||
    !isNonEmptyString(row["poolId"]) ||
    !isNonEmptyString(row["mode"]) ||
    !isNonEmptyString(row["region"]) ||
    !isFiniteNumber(row["value"]) ||
    !isNonNegativeSafeInteger(row["version"])
  ) {
    return null;
  }

  return {
    playerId: row["playerId"],
    gameId: row["gameId"],
    seasonId: row["seasonId"],
    poolId: row["poolId"],
    mode: row["mode"],
    region: row["region"],
    // 旧版の負レートは履歴を書き換えず、次回更新から下限を適用する。
    value: Math.max(0, row["value"]),
    version: row["version"],
    deviation:
      row["deviation"] === null || row["deviation"] === undefined
        ? null
        : isFiniteNumber(row["deviation"]) && row["deviation"] >= 0
          ? row["deviation"]
          : null,
    volatility:
      row["volatility"] === null || row["volatility"] === undefined
        ? null
        : isFiniteNumber(row["volatility"]) && row["volatility"] > 0
          ? row["volatility"]
          : null,
  };
}

function toMatchRow(row: Record<string, unknown> | null): MatchRow | null {
  if (
    row === null ||
    !isNonEmptyString(row["matchId"]) ||
    !isNonEmptyString(row["resultId"]) ||
    !isNonEmptyString(row["gameId"]) ||
    !isNonEmptyString(row["seasonId"]) ||
    !isNonEmptyString(row["poolId"]) ||
    !isNonEmptyString(row["mode"]) ||
    !isNonEmptyString(row["region"]) ||
    !isNonEmptyString(row["playerAId"]) ||
    !isNonEmptyString(row["playerBId"]) ||
    !isRatingResult(row["result"]) ||
    !isFiniteNumber(row["ratingABefore"]) ||
    !isFiniteNumber(row["ratingBBefore"]) ||
    !isSafeIntegerValue(row["deltaA"]) ||
    !isSafeIntegerValue(row["deltaB"]) ||
    !isFiniteNumber(row["ratingAAfter"]) ||
    !isFiniteNumber(row["ratingBAfter"]) ||
    !isNonNegativeSafeInteger(row["createdAt"]) ||
    !isNonNegativeSafeInteger(row["appliedAt"])
  ) {
    return null;
  }

  return {
    matchId: row["matchId"],
    resultId: row["resultId"],
    gameId: row["gameId"],
    seasonId: row["seasonId"],
    poolId: row["poolId"],
    mode: row["mode"],
    region: row["region"],
    playerAId: row["playerAId"],
    playerBId: row["playerBId"],
    result: row["result"],
    ratingABefore: row["ratingABefore"],
    ratingBBefore: row["ratingBBefore"],
    deltaA: row["deltaA"],
    deltaB: row["deltaB"],
    ratingAAfter: row["ratingAAfter"],
    ratingBAfter: row["ratingBAfter"],
    createdAt: row["createdAt"],
    appliedAt: row["appliedAt"],
  };
}

export function isRatingAlgorithm(value: unknown): value is RatingAlgorithm {
  return value === "elo" || value === "glicko-2";
}

/** INSERT 用の RD・ボラティリティ束縛値です。ELO では null を保存します。 */
function createDeviationBinds(
  configuration: Required<RatingConfiguration>,
): readonly (number | null)[] {
  if (configuration.algorithm === "glicko-2") {
    return [configuration.initialRatingDeviation, configuration.volatility];
  }

  return [null, null];
}
/** 版条件付きレーティング更新の SQL です。Glicko-2 では RD とボラティリティも更新します。 */
export function prepareRatingUpdates(
  database: D1Database,
  gateTable: "flarelobby_rating_matches" | "flarelobby_team_rating_matches",
  pool: MatchmakingPool,
  matchId: string,
  now: number,
  participants: readonly {
    playerId: string;
    ratingBefore: number;
    delta: number;
    versionBefore: number;
    updatedDeviation: number | null;
    updatedVolatility: number | null;
  }[],
): D1PreparedStatement[] {
  return participants.map((participant) => {
    const { updatedDeviation, updatedVolatility } = participant;
    const state =
      updatedDeviation === null || updatedVolatility === null
        ? []
        : [updatedDeviation, updatedVolatility];
    const setState =
      state.length > 0
        ? `SET rating_value = ?, rating_deviation = ?, rating_volatility = ?,
               version = version + 1, updated_at = ?`
        : `SET rating_value = ?, version = version + 1, updated_at = ?`;

    return database
      .prepare(`UPDATE flarelobby_ratings
             ${setState}
             WHERE player_id = ? AND game_id = ? AND season_id = ?
               AND pool_id = ? AND mode = ? AND region = ? AND version = ?
               AND EXISTS (
                 SELECT 1 FROM ${gateTable}
                 WHERE match_id = ?
               )`)
      .bind(
        participant.ratingBefore + participant.delta,
        ...state,
        now,
        participant.playerId,
        pool.gameId,
        pool.seasonId,
        pool.id,
        pool.mode,
        pool.region,
        participant.versionBefore,
        matchId,
      );
  });
}

function firstResultRow(
  result: D1Result<unknown> | undefined,
): Record<string, unknown> | null {
  const row = result?.results[0];
  return isRecord(row) ? row : null;
}

export function resultChanges(result: D1Result<unknown> | undefined): number {
  return result?.meta.changes ?? 0;
}

export function normalizeRatingError(error: unknown): FlareLobbyError {
  return error instanceof FlareLobbyError
    ? error
    : new FlareLobbyError("CONNECTION_FAILED");
}

export function isRatingResult(value: unknown): value is RatingResult {
  return value === 0 || value === 0.5 || value === 1;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return isSafeInteger(value);
}
