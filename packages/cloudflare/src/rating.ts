import {
  FlareLobbyError,
  DEFAULT_ELO_K_FACTOR,
  DEFAULT_GLICKO2_INITIAL_RATING_DEVIATION,
  DEFAULT_GLICKO2_TAU,
  DEFAULT_GLICKO2_VOLATILITY,
  elo,
  glicko2,
} from "@flarelobby/core";
import type { MatchmakingPool, Rating, RatingResult } from "@flarelobby/core";
import {
  calculateDuel,
  calculateTeamParticipants,
} from "./rating-calculation.js";
import { ensureRatingSchema } from "./rating-schema.js";
export { ensureRatingSchema };
import {
  ensureRatingRows,
  readTeamRatingState,
  requireRatingRow,
  findExistingTeamMatch,
  resolveExistingTeamMatch,
  readTeamMatchRecord,
  readTeamMatchRecords,
  TEAM_MATCH_SELECT,
  MATCH_SELECT,
  readRatingState,
  readRatingRow,
  findExistingMatch,
  resolveExistingMatch,
  readMatchRecord,
  readMatchRecords,
  toRating,
  isRatingAlgorithm,
  createRatingUpdateSql,
  createRatingUpdateExtraBinds,
  resultChanges,
  normalizeRatingError,
  isRatingResult,
  isRecord,
  isNonEmptyString,
  isSafeInteger,
} from "./rating-storage.js";

/** Pool/Season で利用するレーティング方式です。省略時は `elo` です。 */
export type RatingAlgorithm = "elo" | "glicko-2";

/**
 * D1 へ保存するレーティングの設定です。省略時は ELO の既定値を使います。
 * `algorithm` を `glicko-2` へ変えると RD とボラティリティも D1 へ保存します。
 */
export interface RatingConfiguration {
  /** 省略時は `elo` です。Season 作成後に変更すると `CONFLICT` になります。 */
  readonly algorithm?: RatingAlgorithm;
  /** 省略時は `1500` です。 */
  readonly initialRating?: number;
  /** ELO の K 係数です。省略時は `24` です。`glicko-2` では使いません。 */
  readonly kFactor?: number;
  /** Glicko-2 の初期 RD です。省略時は `350` です。 */
  readonly initialRatingDeviation?: number;
  /** Glicko-2 のシステム定数です。省略時は `0.5` です。 */
  readonly tau?: number;
  /** Glicko-2 の初期ボラティリティです。省略時は `0.06` です。 */
  readonly volatility?: number;
}

/**
 * 設定の既定値を解決し、Pool 設定として公開できる形へ正規化します。
 * 不正なキーや値は `FlareLobbyError` になります。
 */
export function resolveRatingConfiguration(
  configuration: RatingConfiguration,
): Required<RatingConfiguration> {
  return normalizeRatingConfiguration(configuration);
}

/** サーバー側で認可された試合結果の登録入力です。result は A 側の得点です。 */
export interface MatchResultRegistrationInput {
  readonly resultId: string;
  readonly matchId: string;
  readonly playerAId: string;
  readonly playerBId: string;
  readonly result: RatingResult;
}

/** 試合に参加したプレイヤーのレーティング履歴です。 */
export interface RatingMatchParticipant {
  readonly slot: "A" | "B";
  readonly playerId: string;
  readonly score: RatingResult;
  readonly ratingBefore: number;
  readonly delta: number;
  readonly ratingAfter: number;
  readonly versionBefore: number;
  readonly versionAfter: number;
}

/** D1 へ確定したレーティング試合履歴です。 */
export interface RatingMatchRecord {
  readonly matchId: string;
  readonly resultId: string;
  readonly pool: MatchmakingPool;
  readonly result: RatingResult;
  readonly participants: readonly [
    RatingMatchParticipant,
    RatingMatchParticipant,
  ];
  readonly createdAt: string;
  readonly appliedAt: string;
}

/** 試合結果登録の戻り値です。重複再送時は applied が false になります。 */
export interface MatchResultRegistration {
  readonly match: RatingMatchRecord;
  readonly applied: boolean;
}

/** チーム対応の試合結果登録入力です。result は A 側チームの得点です。 */
export interface TeamMatchResultRegistrationInput {
  readonly resultId: string;
  readonly matchId: string;
  /** スロット A 側のチームと構成員です。 */
  readonly teamAId: string;
  readonly playerAIds: readonly string[];
  /** スロット B 側のチームと構成員です。 */
  readonly teamBId: string;
  readonly playerBIds: readonly string[];
  readonly result: RatingResult;
}

/** チーム対応の試合に参加したプレイヤーのレーティング履歴です。 */
export interface TeamRatingMatchParticipant {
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

/** D1 へ確定したチーム対応の試合履歴です。 */
export interface TeamRatingMatchRecord {
  readonly matchId: string;
  readonly resultId: string;
  readonly pool: MatchmakingPool;
  readonly result: RatingResult;
  readonly teamIds: readonly [string, string];
  readonly participants: readonly TeamRatingMatchParticipant[];
  readonly createdAt: string;
  readonly appliedAt: string;
}

/** チーム対応の試合結果登録の戻り値です。重複再送時は applied が false になります。 */
export interface TeamMatchResultRegistration {
  readonly match: TeamRatingMatchRecord;
  readonly applied: boolean;
}

/** 内部の試合履歴取得条件です。結果は新しい順に返します。 */
export interface MatchHistoryQuery {
  readonly pool: MatchmakingPool;
  readonly playerId?: string;
  readonly cursor?: string;
  readonly limit?: number;
  /** `limit` の説明的な別名です。 */
  readonly pageSize?: number;
}

/** 内部の試合履歴ページです。 */
export interface MatchHistoryPage {
  readonly matches: readonly RatingMatchRecord[];
  readonly nextCursor: string | null;
}

/** レーティング処理で版競合が続いた場合の最大再試行回数です。 */
export const DEFAULT_RATING_CONFLICT_RETRY_COUNT = 3;

const DEFAULT_MATCH_HISTORY_PAGE_SIZE = 20;
const MAX_MATCH_HISTORY_PAGE_SIZE = 100;

interface HistoryCursor {
  readonly appliedAt: number;
  readonly matchId: string;
}

/** 初回参照時に設定済み初期値を保存し、現在のレーティングを返します。 */
export async function getRating(
  database: D1Database,
  pool: MatchmakingPool,
  playerId: string,
  configuration: RatingConfiguration = {},
): Promise<Rating> {
  const normalizedPool = normalizePool(pool);
  const normalizedPlayerId = normalizeIdentifier(playerId, "playerId");
  const normalizedConfiguration = normalizeRatingConfiguration(configuration);
  await ensureRatingSchema(database);

  await ensureRatingRows(
    database,
    normalizedPool,
    [normalizedPlayerId],
    normalizedConfiguration,
  );
  const row = await readRatingRow(database, normalizedPool, normalizedPlayerId);
  if (row === null) throw new FlareLobbyError("CONNECTION_FAILED");
  return toRating(row);
}

/** キュー投入時の構成順で、全員のレートを同じ D1 batch から復元する。 */
export async function getPartyRatings(
  database: D1Database,
  pool: MatchmakingPool,
  memberIds: readonly string[],
  configuration: RatingConfiguration = {},
): Promise<readonly Rating[]> {
  const normalizedPool = normalizePool(pool);
  const ids = normalizePlayerIdList(memberIds, "memberIds");
  const config = normalizeRatingConfiguration(configuration);
  await ensureRatingSchema(database);
  await ensureRatingRows(database, normalizedPool, ids, config);
  const [, rows] = await readTeamRatingState(database, normalizedPool, ids);
  if (!rows) throw new FlareLobbyError("CONNECTION_FAILED");
  const byId = new Map(rows.map((row) => [row.playerId, row]));
  return memberIds.map((id) => toRating(requireRatingRow(byId.get(id))));
}

/** `getRating()` の説明的な別名です。 */
export const getPlayerRating = getRating;

/**
 * 認可済みの試合結果を D1 へ一度だけ適用します。
 *
 * レーティングの読込、版確認、試合行、両参加者、両レーティング更新は
 * 1 回の D1 batch へまとめます。版が先に進んでいた場合は再読込して
 * 有界回数だけ再計算するため、同時更新で片方の更新を失いません。
 */
export async function registerMatchResult(
  database: D1Database,
  pool: MatchmakingPool,
  input: MatchResultRegistrationInput,
  configuration: RatingConfiguration = {},
  maxRetries = DEFAULT_RATING_CONFLICT_RETRY_COUNT,
): Promise<MatchResultRegistration> {
  const normalizedPool = normalizePool(pool);
  const normalizedInput = normalizeMatchResultInput(input);
  const normalizedConfiguration = normalizeRatingConfiguration(configuration);
  const retryCount = normalizeRetryCount(maxRetries);

  if (normalizedInput.playerAId === normalizedInput.playerBId) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  await ensureRatingSchema(database);
  const existing = await findExistingMatch(
    database,
    normalizedInput.matchId,
    normalizedInput.resultId,
  );
  if (existing)
    return resolveExistingMatch(
      existing,
      normalizedPool,
      normalizedInput,
      database,
    );
  await ensureRatingRows(
    database,
    normalizedPool,
    [normalizedInput.playerAId, normalizedInput.playerBId],
    normalizedConfiguration,
  );

  for (let attempt = 0; attempt <= retryCount; attempt += 1) {
    const [season, ratingA, ratingB] = await readRatingState(
      database,
      normalizedPool,
      normalizedInput.playerAId,
      normalizedInput.playerBId,
    );

    if (season && season.algorithm !== normalizedConfiguration.algorithm) {
      throw new FlareLobbyError("CONFLICT", {
        message: "レーティング方式が Season の作成時設定と一致しません。",
      });
    }

    if (!season || !ratingA || !ratingB)
      throw new FlareLobbyError("CONNECTION_FAILED");
    const calculation = calculateDuel(
      normalizedConfiguration,
      ratingA,
      ratingB,
      normalizedInput.result,
    );
    const now = Date.now();

    try {
      const results = await database.batch([
        database
          .prepare(
            `INSERT INTO flarelobby_rating_matches (
               match_id, result_id, game_id, season_id, pool_id, mode, region,
               player_a_id, player_b_id, result,
               rating_a_before, rating_b_before, delta_a, delta_b,
               rating_a_after, rating_b_after, created_at, applied_at
             )
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM flarelobby_team_rating_matches WHERE match_id = ?1 OR result_id = ?2)
             AND EXISTS (
               SELECT 1 FROM flarelobby_ratings
               WHERE player_id = ? AND game_id = ? AND season_id = ?
                 AND pool_id = ? AND mode = ? AND region = ? AND version = ?
             )
             AND EXISTS (
               SELECT 1 FROM flarelobby_ratings
               WHERE player_id = ? AND game_id = ? AND season_id = ?
                 AND pool_id = ? AND mode = ? AND region = ? AND version = ?
             )`,
          )
          .bind(
            normalizedInput.matchId,
            normalizedInput.resultId,
            normalizedPool.gameId,
            normalizedPool.seasonId,
            normalizedPool.id,
            normalizedPool.mode,
            normalizedPool.region,
            normalizedInput.playerAId,
            normalizedInput.playerBId,
            normalizedInput.result,
            ratingA.value,
            ratingB.value,
            calculation.deltaA,
            calculation.deltaB,
            calculation.updatedRatingA,
            calculation.updatedRatingB,
            now,
            now,
            normalizedInput.playerAId,
            normalizedPool.gameId,
            normalizedPool.seasonId,
            normalizedPool.id,
            normalizedPool.mode,
            normalizedPool.region,
            ratingA.version,
            normalizedInput.playerBId,
            normalizedPool.gameId,
            normalizedPool.seasonId,
            normalizedPool.id,
            normalizedPool.mode,
            normalizedPool.region,
            ratingB.version,
          ),
        database
          .prepare(
            createRatingUpdateSql(
              normalizedConfiguration,
              "flarelobby_rating_matches",
            ),
          )
          .bind(
            calculation.updatedRatingA,
            ...createRatingUpdateExtraBinds(
              normalizedConfiguration,
              calculation,
              "A",
            ),
            now,
            normalizedInput.playerAId,
            normalizedPool.gameId,
            normalizedPool.seasonId,
            normalizedPool.id,
            normalizedPool.mode,
            normalizedPool.region,
            ratingA.version,
            normalizedInput.matchId,
          ),
        database
          .prepare(
            createRatingUpdateSql(
              normalizedConfiguration,
              "flarelobby_rating_matches",
            ),
          )
          .bind(
            calculation.updatedRatingB,
            ...createRatingUpdateExtraBinds(
              normalizedConfiguration,
              calculation,
              "B",
            ),
            now,
            normalizedInput.playerBId,
            normalizedPool.gameId,
            normalizedPool.seasonId,
            normalizedPool.id,
            normalizedPool.mode,
            normalizedPool.region,
            ratingB.version,
            normalizedInput.matchId,
          ),
        database
          .prepare(
            `INSERT INTO flarelobby_rating_match_participants (
               match_id, slot, player_id, score, rating_before, delta,
               rating_after, version_before, version_after
             )
             SELECT ?, 'A', ?, ?, ?, ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM flarelobby_rating_matches WHERE match_id = ?
             )`,
          )
          .bind(
            normalizedInput.matchId,
            normalizedInput.playerAId,
            calculation.scoreA,
            ratingA.value,
            calculation.deltaA,
            calculation.updatedRatingA,
            ratingA.version,
            ratingA.version + 1,
            normalizedInput.matchId,
          ),
        database
          .prepare(
            `INSERT INTO flarelobby_rating_match_participants (
               match_id, slot, player_id, score, rating_before, delta,
               rating_after, version_before, version_after
             )
             SELECT ?, 'B', ?, ?, ?, ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM flarelobby_rating_matches WHERE match_id = ?
             )`,
          )
          .bind(
            normalizedInput.matchId,
            normalizedInput.playerBId,
            calculation.scoreB,
            ratingB.value,
            calculation.deltaB,
            calculation.updatedRatingB,
            ratingB.version,
            ratingB.version + 1,
            normalizedInput.matchId,
          ),
      ]);

      if (
        resultChanges(results[0]) === 0 ||
        resultChanges(results[1]) !== 1 ||
        resultChanges(results[2]) !== 1 ||
        resultChanges(results[3]) !== 1 ||
        resultChanges(results[4]) !== 1
      ) {
        if (attempt < retryCount) {
          continue;
        }

        throw new FlareLobbyError("CONFLICT", {
          message: "レーティングの版競合を解決できませんでした。",
        });
      }

      const stored = await readMatchRecord(database, normalizedInput.matchId);
      if (stored === null) {
        throw new FlareLobbyError("CONNECTION_FAILED");
      }

      return Object.freeze({ match: stored, applied: true });
    } catch (error) {
      const raced = await findExistingMatch(
        database,
        normalizedInput.matchId,
        normalizedInput.resultId,
      );
      if (raced !== null) {
        return resolveExistingMatch(
          raced,
          normalizedPool,
          normalizedInput,
          database,
        );
      }

      throw normalizeRatingError(error);
    }
  }

  throw new FlareLobbyError("CONFLICT", {
    message: "レーティングの版競合を解決できませんでした。",
  });
}

/** `registerMatchResult()` の説明的な別名です。 */
export const recordMatchResult = registerMatchResult;

/** `registerMatchResult()` の説明的な別名です。 */
export const applyMatchResult = registerMatchResult;

/**
 * 認可済みのチーム対応試合結果を D1 へ一度だけ適用します。
 *
 * 参照レートは各チームの構成員レートの算術平均とし、各構成員の ELO 更新は
 * 自分のレートと相手チーム平均から計算します (ADR-0005)。丸めは 1 対 1 と
 * 同じ「0.5 はゼロから遠い方向」規則を使います。試合行、全構成員の参加者履歴、
 * 全構成員のレーティング更新は 1 回の D1 batch へまとめ、楽観的版ガードで
 * 同時更新を防ぎます。`matchId` または `resultId` が既存なら再計算せず
 * `applied: false` を返します。
 */
export async function registerTeamMatchResult(
  database: D1Database,
  pool: MatchmakingPool,
  input: TeamMatchResultRegistrationInput,
  configuration: RatingConfiguration = {},
  maxRetries = DEFAULT_RATING_CONFLICT_RETRY_COUNT,
): Promise<TeamMatchResultRegistration> {
  const normalizedPool = normalizePool(pool);
  const normalizedInput = normalizeTeamMatchResultInput(input);
  const normalizedConfiguration = normalizeRatingConfiguration(configuration);
  const retryCount = normalizeRetryCount(maxRetries);

  await ensureRatingSchema(database);
  const existing = await findExistingTeamMatch(
    database,
    normalizedInput.matchId,
    normalizedInput.resultId,
  );
  if (existing)
    return resolveExistingTeamMatch(
      existing,
      normalizedPool,
      normalizedInput,
      database,
    );
  await ensureRatingRows(
    database,
    normalizedPool,
    [...normalizedInput.playerAIds, ...normalizedInput.playerBIds],
    normalizedConfiguration,
  );

  for (let attempt = 0; attempt <= retryCount; attempt += 1) {
    const [season, ratings] = await readTeamRatingState(
      database,
      normalizedPool,
      [...normalizedInput.playerAIds, ...normalizedInput.playerBIds],
    );

    if (season && season.algorithm !== normalizedConfiguration.algorithm) {
      throw new FlareLobbyError("CONFLICT", {
        message: "レーティング方式が Season の作成時設定と一致しません。",
      });
    }

    if (!season || !ratings) throw new FlareLobbyError("CONNECTION_FAILED");
    const participants = calculateTeamParticipants(
      normalizedConfiguration,
      ratings,
      normalizedInput,
    );
    const now = Date.now();

    try {
      const statements: D1PreparedStatement[] = [
        database
          .prepare(
            `INSERT INTO flarelobby_team_rating_matches (
               match_id, result_id, game_id, season_id, pool_id, mode, region,
               team_a_id, team_b_id, result, created_at, applied_at
             )
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM flarelobby_rating_matches WHERE match_id = ?1 OR result_id = ?2)
             AND NOT EXISTS (
               SELECT 1 FROM json_each(?) AS expected
               WHERE NOT EXISTS (
                 SELECT 1 FROM flarelobby_ratings AS r
                 WHERE r.player_id = json_extract(expected.value, '$[0]')
                   AND r.version = json_extract(expected.value, '$[1]')
                   AND r.game_id = ? AND r.season_id = ? AND r.pool_id = ?
                   AND r.mode = ? AND r.region = ?
               )
             )`,
          )
          .bind(
            normalizedInput.matchId,
            normalizedInput.resultId,
            normalizedPool.gameId,
            normalizedPool.seasonId,
            normalizedPool.id,
            normalizedPool.mode,
            normalizedPool.region,
            normalizedInput.teamAId,
            normalizedInput.teamBId,
            normalizedInput.result,
            now,
            now,
            // D1 の変数上限に人数が影響しないよう全員の版を一つに束ねる。
            JSON.stringify(
              participants.map((p) => [p.playerId, p.versionBefore]),
            ),
            normalizedPool.gameId,
            normalizedPool.seasonId,
            normalizedPool.id,
            normalizedPool.mode,
            normalizedPool.region,
          ),
      ];

      for (const participant of participants) {
        statements.push(
          database
            .prepare(
              createRatingUpdateSql(
                normalizedConfiguration,
                "flarelobby_team_rating_matches",
              ),
            )
            .bind(
              participant.ratingBefore + participant.delta,
              ...(participant.updatedDeviation === null ||
              participant.updatedVolatility === null
                ? []
                : [
                    participant.updatedDeviation,
                    participant.updatedVolatility,
                  ]),
              now,
              participant.playerId,
              normalizedPool.gameId,
              normalizedPool.seasonId,
              normalizedPool.id,
              normalizedPool.mode,
              normalizedPool.region,
              participant.versionBefore,
              normalizedInput.matchId,
            ),
        );
      }

      for (const participant of participants) {
        statements.push(
          database
            .prepare(
              `INSERT INTO flarelobby_team_rating_match_participants (
                 match_id, slot, player_id, team_id, score, rating_before,
                 delta, rating_after, version_before, version_after
               )
               SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
               WHERE EXISTS (
                 SELECT 1 FROM flarelobby_team_rating_matches WHERE match_id = ?
               )`,
            )
            .bind(
              normalizedInput.matchId,
              participant.slot,
              participant.playerId,
              participant.teamId,
              participant.score,
              participant.ratingBefore,
              participant.delta,
              participant.ratingBefore + participant.delta,
              participant.versionBefore,
              participant.versionBefore + 1,
              normalizedInput.matchId,
            ),
        );
      }

      const results = await database.batch(statements);

      if (
        resultChanges(results[0]) === 0 ||
        results.slice(1).some((result) => resultChanges(result) !== 1)
      ) {
        if (attempt < retryCount) {
          continue;
        }

        throw new FlareLobbyError("CONFLICT", {
          message: "レーティングの版競合を解決できませんでした。",
        });
      }

      const stored = await readTeamMatchRecord(
        database,
        normalizedInput.matchId,
      );
      if (stored === null) {
        throw new FlareLobbyError("CONNECTION_FAILED");
      }

      return Object.freeze({ match: stored, applied: true });
    } catch (error) {
      const raced = await findExistingTeamMatch(
        database,
        normalizedInput.matchId,
        normalizedInput.resultId,
      );
      if (raced !== null) {
        return resolveExistingTeamMatch(
          raced,
          normalizedPool,
          normalizedInput,
          database,
        );
      }

      throw normalizeRatingError(error);
    }
  }

  throw new FlareLobbyError("CONFLICT", {
    message: "レーティングの版競合を解決できませんでした。",
  });
}

/** `registerTeamMatchResult()` の説明的な別名です。 */
export const recordTeamMatchResult = registerTeamMatchResult;

/** 試合履歴をページング取得します。履歴は D1 の確定時刻で安定ソートします。 */
export function listMatchHistory(
  database: D1Database,
  query: MatchHistoryQuery,
): Promise<MatchHistoryPage> {
  return readHistory(database, query, MATCH_SELECT, readMatchRecords);
}

export interface TeamMatchHistoryPage {
  readonly matches: readonly TeamRatingMatchRecord[];
  readonly nextCursor: string | null;
}

/** チーム戦の履歴をプレイヤー単位または Pool 全体で取得します。 */
export function getTeamMatchHistory(
  database: D1Database,
  query: MatchHistoryQuery,
): Promise<TeamMatchHistoryPage> {
  return readHistory(database, query, TEAM_MATCH_SELECT, readTeamMatchRecords);
}

async function readHistory<Row extends HistoryCursor, RecordType>(
  database: D1Database,
  query: MatchHistoryQuery,
  select: string,
  load: (
    db: D1Database,
    rows: readonly Row[],
  ) => Promise<readonly RecordType[]>,
) {
  const pool = normalizePool(query?.pool);
  const playerId =
    query?.playerId === undefined
      ? undefined
      : normalizeIdentifier(query.playerId, "playerId");
  const limit = normalizeHistoryLimit(query?.limit ?? query?.pageSize);
  const cursor =
    query?.cursor === undefined ? null : parseHistoryCursor(query.cursor);
  await ensureRatingSchema(database);

  try {
    const where = [
      "game_id = ?",
      "season_id = ?",
      "pool_id = ?",
      "mode = ?",
      "region = ?",
    ];
    const values: unknown[] = [
      pool.gameId,
      pool.seasonId,
      pool.id,
      pool.mode,
      pool.region,
    ];

    if (playerId !== undefined) {
      if (select === TEAM_MATCH_SELECT) {
        where.push(
          "EXISTS (SELECT 1 FROM flarelobby_team_rating_match_participants p WHERE p.match_id = flarelobby_team_rating_matches.match_id AND p.player_id = ?)",
        );
        values.push(playerId);
      } else {
        where.push("(player_a_id = ? OR player_b_id = ?)");
        values.push(playerId, playerId);
      }
    }

    if (cursor !== null) {
      where.push("(applied_at < ? OR (applied_at = ? AND match_id < ?))");
      values.push(cursor.appliedAt, cursor.appliedAt, cursor.matchId);
    }

    values.push(limit + 1);
    const rows = await database
      .prepare(`${select}
         WHERE ${where.join(" AND ")}
         ORDER BY applied_at DESC, match_id DESC
         LIMIT ?`)
      .bind(...values)
      .all<Row>();

    const hasNext = rows.results.length > limit;
    const matchRows = hasNext ? rows.results.slice(0, limit) : rows.results;
    const records = await load(database, matchRows);
    const last = matchRows[matchRows.length - 1];

    return Object.freeze({
      matches: Object.freeze(records),
      nextCursor:
        hasNext && last !== undefined
          ? encodeHistoryCursor({
              appliedAt: last.appliedAt,
              matchId: last.matchId,
            })
          : null,
    });
  } catch (error) {
    throw normalizeRatingError(error);
  }
}

/** `listMatchHistory()` の説明的な別名です。 */
export const getMatchHistory = listMatchHistory;

function normalizeTeamMatchResultInput(
  input: TeamMatchResultRegistrationInput,
): TeamMatchResultRegistrationInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const resultId = normalizeIdentifier(input.resultId, "resultId");
  const matchId = normalizeIdentifier(input.matchId, "matchId");
  const teamAId = normalizeIdentifier(input.teamAId, "teamAId");
  const teamBId = normalizeIdentifier(input.teamBId, "teamBId");
  if (teamAId === teamBId) throw new FlareLobbyError("INVALID_PAYLOAD");
  const playerAIds = normalizePlayerIdList(input.playerAIds, "playerAIds");
  const playerBIds = normalizePlayerIdList(input.playerBIds, "playerBIds");

  for (const playerId of playerAIds) {
    if (playerBIds.includes(playerId)) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "同じ構成員を両チームへ含められません。",
      });
    }
  }

  if (!isRatingResult(input.result)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return Object.freeze({
    resultId,
    matchId,
    teamAId,
    playerAIds,
    teamBId,
    playerBIds,
    result: input.result,
  });
}

function normalizePlayerIdList(
  value: unknown,
  fieldName: string,
): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some(
      (playerId) => typeof playerId !== "string" || playerId.length === 0,
    )
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `${fieldName} は 1 人以上のプレイヤー ID の配列で指定してください。`,
    });
  }
  const unique = Object.freeze(
    [...new Set(value as string[])].sort(compareStrings),
  );
  if (unique.length !== value.length) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `${fieldName} に重複したプレイヤー ID を指定できません。`,
    });
  }
  return unique;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeRatingConfiguration(
  configuration: RatingConfiguration,
): Required<RatingConfiguration> {
  if (!isRecord(configuration)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const algorithm = configuration["algorithm"] ?? "elo";
  if (!isRatingAlgorithm(algorithm)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  // 正規化済み設定を再入力しても同じ結果になるよう、両方式のキーを許可します。
  // 各値は数値として検証され、アルゴリズムごとに不要なキーは無視されます。
  const allowedKeys = [
    "algorithm",
    "initialRating",
    "kFactor",
    "initialRatingDeviation",
    "tau",
    "volatility",
  ];
  for (const key of Object.keys(configuration)) {
    if (!allowedKeys.includes(key)) {
      throw new FlareLobbyError("INVALID_PAYLOAD");
    }
  }

  try {
    if (algorithm === "glicko-2") {
      const engine = glicko2({
        ...(hasOwn(configuration, "initialRating")
          ? { initialRating: configuration["initialRating"] as number }
          : {}),
        ...(hasOwn(configuration, "initialRatingDeviation")
          ? {
              initialRatingDeviation: configuration[
                "initialRatingDeviation"
              ] as number,
            }
          : {}),
        ...(hasOwn(configuration, "tau")
          ? { tau: configuration["tau"] as number }
          : {}),
        ...(hasOwn(configuration, "volatility")
          ? { volatility: configuration["volatility"] as number }
          : {}),
      });
      return Object.freeze({
        algorithm,
        initialRating: engine.initialRating,
        kFactor: DEFAULT_ELO_K_FACTOR,
        initialRatingDeviation: engine.initialRatingDeviation,
        tau: engine.tau,
        volatility: engine.volatility,
      });
    }

    const engine = elo({
      ...(hasOwn(configuration, "initialRating")
        ? { initialRating: configuration["initialRating"] as number }
        : {}),
      ...(hasOwn(configuration, "kFactor")
        ? { kFactor: configuration["kFactor"] as number }
        : {}),
    });
    return Object.freeze({
      algorithm,
      initialRating: engine.initialRating,
      kFactor: engine.kFactor,
      initialRatingDeviation: DEFAULT_GLICKO2_INITIAL_RATING_DEVIATION,
      tau: DEFAULT_GLICKO2_TAU,
      volatility: DEFAULT_GLICKO2_VOLATILITY,
    });
  } catch {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }
}

function hasOwn(configuration: Record<string, unknown>, key: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(configuration, key)) {
    return false;
  }

  if (typeof configuration[key] !== "number") {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return true;
}

function normalizeMatchResultInput(
  input: MatchResultRegistrationInput,
): MatchResultRegistrationInput {
  if (!isRecord(input)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const resultId = normalizeIdentifier(input.resultId, "resultId");
  const matchId = normalizeIdentifier(input.matchId, "matchId");
  const playerAId = normalizeIdentifier(input.playerAId, "playerAId");
  const playerBId = normalizeIdentifier(input.playerBId, "playerBId");

  if (!isRatingResult(input.result)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return Object.freeze({
    resultId,
    matchId,
    playerAId,
    playerBId,
    result: input.result,
  });
}

function normalizePool(pool: MatchmakingPool): MatchmakingPool {
  if (!isRecord(pool)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const fields = ["id", "gameId", "seasonId", "mode", "region"] as const;
  if (!fields.every((field) => isNonEmptyString(pool[field]))) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return Object.freeze({
    id: pool.id,
    gameId: pool.gameId,
    seasonId: pool.seasonId,
    mode: pool.mode,
    region: pool.region,
  });
}

function normalizeIdentifier(value: unknown, _fieldName: string): string {
  if (!isNonEmptyString(value) || value.length > 512) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return value;
}

function normalizeRetryCount(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 0 ||
    (value as number) > 8
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return value as number;
}

function normalizeHistoryLimit(value: unknown): number {
  const limit = value ?? DEFAULT_MATCH_HISTORY_PAGE_SIZE;
  if (
    !Number.isSafeInteger(limit) ||
    (limit as number) < 1 ||
    (limit as number) > MAX_MATCH_HISTORY_PAGE_SIZE
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return limit as number;
}

function encodeHistoryCursor(cursor: HistoryCursor): string {
  return encodeURIComponent(JSON.stringify(cursor));
}

function parseHistoryCursor(value: unknown): HistoryCursor {
  if (!isNonEmptyString(value) || value.length > 1_024) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(value));
    if (
      !isRecord(parsed) ||
      !isSafeInteger(parsed["appliedAt"]) ||
      !isNonEmptyString(parsed["matchId"])
    ) {
      throw new Error("invalid cursor");
    }

    return Object.freeze({
      appliedAt: parsed["appliedAt"],
      matchId: parsed["matchId"],
    });
  } catch {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }
}
