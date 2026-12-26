import {
  FlareLobbyError,
  getMatchmakingSearchWidth,
  isFlareLobbyErrorCode,
} from "@flarelobby/core";
import type {
  FlareLobbyErrorCode,
  MatchCandidate,
  RoomSnapshot,
} from "@flarelobby/core";
import {
  createObservabilityContext,
  createObservabilitySink,
  observeOperation,
  recordQualityMetric,
} from "../observability.js";
import type { FlareLobbyObservabilityContext } from "../observability.js";
import type {
  MatchmakingMatchResult,
  MatchmakingMatchIntent,
  MatchmakingMatchProcessingOptions,
  MatchmakingTicketRecord,
  MatchmakingTicketMatchOptions,
  PoolRow,
  TicketRow,
  MatchIntentRow,
  MatchRoomGatewayStub,
} from "./MatchTypes.js";
import {
  DEFAULT_MATCHMAKING_MATCH_RETRY_DELAY_MS,
  parseSearchPolicy,
  parseStoredRoomInitialization,
  normalizeMatchIntentIdentifier,
  normalizePositiveSafeInteger,
  getMatchSettlementErrorCode,
  isRetryableMatchSettlementError,
  getMatchSettlementRetryDelay,
  normalizeMatchResult,
  normalizeMatchRoom,
  parseCandidate,
  parseMatchResult,
  normalizeNow,
  deepFreeze,
} from "./MatchInput.js";
import type { TicketPersistence } from "./TicketPersistence.js";
import type { MatchSearch } from "./MatchSearch.js";

export class MatchSettlement {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly store: TicketPersistence,
    private readonly search: MatchSearch,
  ) {}

  public async getMatchIntent(
    matchIdOrCandidateId:
      | string
      | { readonly matchId?: string; readonly candidateId?: string },
  ): Promise<MatchmakingMatchIntent | null> {
    const identifier = normalizeMatchIntentIdentifier(matchIdOrCandidateId);
    const row =
      identifier.kind === "match"
        ? this.store.readMatchIntentByMatchId(identifier.value)
        : this.store.readMatchIntentByCandidateId(identifier.value);
    return row === undefined ? null : this.toMatchIntent(row);
  }

  public async processPendingMatches(
    options: MatchmakingMatchProcessingOptions = {},
  ): Promise<readonly MatchmakingMatchIntent[]> {
    const context =
      options.observability ?? createObservabilityContext(undefined);
    const sink = createObservabilitySink(this.env.FLARE_LOBBY_ANALYTICS);

    return observeOperation(sink, context, "matchmaking.settle", async () => {
      const now = normalizeNow(options?.now);
      const maxMatches =
        options?.maxMatches === undefined
          ? 32
          : normalizePositiveSafeInteger(options.maxMatches, "maxMatches");

      // マイグレーション前に予約された候補や、インスタンス再生成直後の
      // `reserved` 行からも成立意図を復元できるようにします。
      this.ensureMatchIntentsForReservedTickets(now);

      const rows = this.ctx.storage.sql
        .exec<MatchIntentRow>(
          `SELECT
          match_id AS matchId,
          candidate_id AS candidateId,
          pool_id AS poolId,
          room_id AS roomId,
          candidate_json AS candidateJson,
          initialization_json AS initializationJson,
          status,
          attempt_count AS attemptCount,
          max_attempts AS maxAttempts,
          next_attempt_at AS nextAttemptAt,
          last_error_code AS lastErrorCode,
          result_json AS resultJson,
          created_at AS createdAt,
          updated_at AS updatedAt,
          completed_at AS completedAt
         FROM flarelobby_matchmaking_match_intents
         WHERE status IN ('pending', 'initializing')
           AND next_attempt_at IS NOT NULL
           AND next_attempt_at <= ?
         ORDER BY next_attempt_at ASC, match_id ASC
         LIMIT ?`,
          now,
          maxMatches,
        )
        .toArray();
      const processed: MatchmakingMatchIntent[] = [];

      for (const row of rows) {
        const claimed = this.claimMatchIntent(row.matchId, now);

        if (!claimed) {
          continue;
        }

        await this.processClaimedMatchIntent(claimed, context);
        const updated = this.store.readMatchIntentByMatchId(row.matchId);

        if (updated !== undefined) {
          processed.push(this.toMatchIntent(updated));
        }
      }

      await this.search.synchronizeAlarm();
      return Object.freeze(processed);
    });
  }

  public async matchCandidate(
    options: MatchmakingTicketMatchOptions,
  ): Promise<readonly [MatchmakingTicketRecord, MatchmakingTicketRecord]> {
    const pool = this.store.requirePool();
    const result = normalizeMatchResult(options?.result, pool);
    return this.applyMatchResult(result, pool, true, options.observability);
  }

  private async applyMatchResult(
    result: MatchmakingMatchResult,
    pool: PoolRow,
    verifyRoom: boolean,
    observability?: FlareLobbyObservabilityContext,
  ): Promise<readonly [MatchmakingTicketRecord, MatchmakingTicketRecord]> {
    const firstId = result.candidate.ticketIds[0];
    const secondId = result.candidate.ticketIds[1];
    const readRows = (): readonly [TicketRow, TicketRow] => {
      const first = this.store.readTicketRow(firstId);
      const second = this.store.readTicketRow(secondId);

      if (first === undefined || second === undefined || firstId === secondId) {
        throw new FlareLobbyError("CONFLICT", {
          message: "成立結果に指定されたチケットが存在しません。",
        });
      }

      return [first, second];
    };

    let [first, second] = readRows();

    if (first.status === "matched" && second.status === "matched") {
      if (
        first.matchResultJson === JSON.stringify(result) &&
        second.matchResultJson === JSON.stringify(result)
      ) {
        this.completeMatchIntent(result);
        return [this.store.toTicket(first), this.store.toTicket(second)];
      }

      throw new FlareLobbyError("CONFLICT", {
        message: "成立済みチケットへ異なる結果を適用できません。",
      });
    }

    if (
      first.status !== "reserved" ||
      second.status !== "reserved" ||
      first.reservedCandidateJson === null ||
      second.reservedCandidateJson === null ||
      parseCandidate(first.reservedCandidateJson).id !== result.candidate.id ||
      parseCandidate(second.reservedCandidateJson).id !== result.candidate.id
    ) {
      throw new FlareLobbyError("CONFLICT", {
        message: "予約済みではない候補を成立させることはできません。",
      });
    }

    if (verifyRoom) {
      await this.verifyMatchRoomInitialized(result, pool);
      [first, second] = readRows();

      if (first.status === "matched" && second.status === "matched") {
        if (
          first.matchResultJson === JSON.stringify(result) &&
          second.matchResultJson === JSON.stringify(result)
        ) {
          this.completeMatchIntent(result);
          return [this.store.toTicket(first), this.store.toTicket(second)];
        }

        throw new FlareLobbyError("CONFLICT", {
          message: "成立済みチケットへ異なる結果を適用できません。",
        });
      }

      if (
        first.status !== "reserved" ||
        second.status !== "reserved" ||
        first.reservedCandidateJson === null ||
        second.reservedCandidateJson === null ||
        parseCandidate(first.reservedCandidateJson).id !==
          result.candidate.id ||
        parseCandidate(second.reservedCandidateJson).id !== result.candidate.id
      ) {
        throw new FlareLobbyError("CONFLICT", {
          message: "予約済みではない候補を成立させることはできません。",
        });
      }
    }

    const matchedAtMs = Date.now();
    const matchedAt = new Date(matchedAtMs).toISOString();
    const resultJson = JSON.stringify(result);
    const searchPolicy = parseSearchPolicy(pool.searchPolicyJson);
    const firstQueuedAtMs = Date.parse(first.queuedAt ?? first.createdAt);
    const secondQueuedAtMs = Date.parse(second.queuedAt ?? second.createdAt);
    const firstWaitTimeMs = Number.isFinite(firstQueuedAtMs)
      ? Math.max(0, matchedAtMs - firstQueuedAtMs)
      : 0;
    const secondWaitTimeMs = Number.isFinite(secondQueuedAtMs)
      ? Math.max(0, matchedAtMs - secondQueuedAtMs)
      : 0;
    const waitTimeMs = Math.max(firstWaitTimeMs, secondWaitTimeMs);
    const ratingDifference = Math.abs(first.ratingValue - second.ratingValue);
    const searchWidth = Math.max(
      getMatchmakingSearchWidth(searchPolicy, firstWaitTimeMs),
      getMatchmakingSearchWidth(searchPolicy, secondWaitTimeMs),
    );

    for (const ticketId of [firstId, secondId]) {
      this.ctx.storage.sql.exec(
        `UPDATE flarelobby_matchmaking_tickets
         SET status = 'matched', match_result_json = ?, matched_at = ?
         WHERE ticket_id = ? AND status = 'reserved'`,
        resultJson,
        matchedAt,
        ticketId,
      );
      this.store.incrementPoolRevision();
      this.store.appendTicketEvent(ticketId, "matched", matchedAtMs);
    }

    this.completeMatchIntent(result);
    await this.store.releaseTicketQueues([first, second]);

    await this.search.synchronizeAlarm();

    const matchedFirst = this.store.readTicket(firstId);
    const matchedSecond = this.store.readTicket(secondId);

    if (matchedFirst === null || matchedSecond === null) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const sink = createObservabilitySink(this.env.FLARE_LOBBY_ANALYTICS);
    const context = observability ?? createObservabilityContext(undefined);
    recordQualityMetric(sink, {
      context,
      name: "match_wait_time_ms",
      value: waitTimeMs,
      operation: "matchmaking.match",
      result: "success",
      attributes: { waitTimeMs },
    });
    recordQualityMetric(sink, {
      context,
      name: "match_rating_difference",
      value: ratingDifference,
      operation: "matchmaking.match",
      result: "success",
      attributes: { ratingDifference },
    });
    recordQualityMetric(sink, {
      context,
      name: "match_search_width",
      value: searchWidth,
      operation: "matchmaking.match",
      result: "success",
      attributes: { searchWidth },
    });
    recordQualityMetric(sink, {
      context,
      name: "match_succeeded",
      value: 1,
      operation: "matchmaking.match",
      result: "success",
      attributes: { matched: true },
    });
    recordQualityMetric(sink, {
      context,
      name: "match_outcome",
      value: 1,
      operation: "matchmaking.match",
      result: "success",
      attributes: { status: "matched" },
    });

    return [matchedFirst, matchedSecond];
  }

  private async verifyMatchRoomInitialized(
    result: MatchmakingMatchResult,
    pool: PoolRow,
  ): Promise<void> {
    const room = this.env.FLARE_LOBBY_ROOMS.getByName(
      result.room.id,
    ) as unknown as MatchRoomGatewayStub;
    const snapshot = await room.getSnapshot();

    if (
      snapshot === null ||
      snapshot.room.kind !== "match" ||
      snapshot.room.id !== result.room.id ||
      snapshot.room.matchId !== result.matchId
    ) {
      throw new FlareLobbyError("CONFLICT", {
        message: "対戦 Room の初期化が完了していません。",
      });
    }

    normalizeMatchRoom(snapshot.room, pool);
  }

  private ensureMatchIntentsForReservedTickets(nowMs: number): void {
    const candidates = this.ctx.storage.sql
      .exec<{ candidateJson: string }>(
        `SELECT DISTINCT reserved_candidate_json AS candidateJson
         FROM flarelobby_matchmaking_tickets
         WHERE status = 'reserved' AND reserved_candidate_json IS NOT NULL`,
      )
      .toArray();

    for (const row of candidates) {
      this.store.ensureMatchIntent(parseCandidate(row.candidateJson), nowMs);
    }
  }

  private claimMatchIntent(
    matchId: string,
    nowMs: number,
  ): MatchIntentRow | undefined {
    const retryAt = nowMs + DEFAULT_MATCHMAKING_MATCH_RETRY_DELAY_MS;
    const updated = this.ctx.storage.sql
      .exec<MatchIntentRow>(
        `UPDATE flarelobby_matchmaking_match_intents
         SET status = 'initializing',
             attempt_count = attempt_count + 1,
             next_attempt_at = ?,
             updated_at = ?
         WHERE match_id = ?
           AND status IN ('pending', 'initializing')
           AND next_attempt_at IS NOT NULL
           AND next_attempt_at <= ?
         RETURNING
           match_id AS matchId,
           candidate_id AS candidateId,
           pool_id AS poolId,
           room_id AS roomId,
           candidate_json AS candidateJson,
           initialization_json AS initializationJson,
           status,
           attempt_count AS attemptCount,
           max_attempts AS maxAttempts,
           next_attempt_at AS nextAttemptAt,
           last_error_code AS lastErrorCode,
           result_json AS resultJson,
           created_at AS createdAt,
           updated_at AS updatedAt,
           completed_at AS completedAt`,
        retryAt,
        nowMs,
        matchId,
        nowMs,
      )
      .toArray()[0];

    return updated;
  }

  private async processClaimedMatchIntent(
    intent: MatchIntentRow,
    observability?: FlareLobbyObservabilityContext,
  ): Promise<void> {
    const current = this.store.readMatchIntentByMatchId(intent.matchId);

    if (current === undefined || current.status !== "initializing") {
      return;
    }

    try {
      const initialization = parseStoredRoomInitialization(
        current.initializationJson,
      );
      const room = this.env.FLARE_LOBBY_ROOMS.getByName(
        current.roomId,
      ) as unknown as MatchRoomGatewayStub;
      const snapshot = await room.initialize({
        ...initialization,
        ...(observability === undefined ? {} : { observability }),
      });
      const result = this.createMatchResultFromSnapshot(current, snapshot);

      // Room の初期化が成功した後にだけチケットを matched へ進めます。
      await this.applyMatchResult(
        result,
        this.store.requirePool(),
        false,
        observability,
      );
    } catch (error) {
      const code = getMatchSettlementErrorCode(error);
      const latest = this.store.readMatchIntentByMatchId(intent.matchId);

      if (latest === undefined || latest.status === "matched") {
        return;
      }

      if (
        !isRetryableMatchSettlementError(code) ||
        latest.attemptCount >= latest.maxAttempts
      ) {
        await this.failMatchIntent(latest, code);
        return;
      }

      const nowMs = Date.now();
      const nextAttemptAt =
        nowMs + getMatchSettlementRetryDelay(latest.attemptCount);
      this.ctx.storage.sql.exec(
        `UPDATE flarelobby_matchmaking_match_intents
         SET status = 'pending',
             next_attempt_at = ?,
             last_error_code = ?,
             updated_at = ?
         WHERE match_id = ? AND status = 'initializing'`,
        nextAttemptAt,
        code,
        nowMs,
        latest.matchId,
      );
    }
  }

  private createMatchResultFromSnapshot(
    intent: MatchIntentRow,
    snapshot: RoomSnapshot,
  ): MatchmakingMatchResult {
    const pool = this.store.requirePool();

    if (
      snapshot.room.kind !== "match" ||
      snapshot.room.id !== intent.roomId ||
      snapshot.room.matchId !== intent.matchId
    ) {
      throw new FlareLobbyError("CONFLICT", {
        message: "初期化された Room が成立意図と一致しません。",
      });
    }

    const room = normalizeMatchRoom(snapshot.room, pool);

    if (room.id !== intent.roomId || room.matchId !== intent.matchId) {
      throw new FlareLobbyError("CONFLICT", {
        message: "初期化された Room の識別子が成立意図と一致しません。",
      });
    }

    return deepFreeze({
      matchId: intent.matchId,
      candidate: parseCandidate(intent.candidateJson),
      room,
      createdAt: new Date().toISOString(),
    });
  }

  private completeMatchIntent(result: MatchmakingMatchResult): void {
    const nowMs = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE flarelobby_matchmaking_match_intents
       SET status = 'matched',
           next_attempt_at = NULL,
           last_error_code = NULL,
           result_json = ?,
           updated_at = ?,
           completed_at = ?
       WHERE candidate_id = ?
         AND status <> 'failed'`,
      JSON.stringify(result),
      nowMs,
      nowMs,
      result.candidate.id,
    );
  }

  private async failMatchIntent(
    intent: MatchIntentRow,
    code: FlareLobbyErrorCode,
  ): Promise<void> {
    const nowMs = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE flarelobby_matchmaking_match_intents
       SET status = 'failed',
           next_attempt_at = NULL,
           last_error_code = ?,
           updated_at = ?
       WHERE match_id = ? AND status <> 'matched'`,
      code,
      nowMs,
      intent.matchId,
    );

    await this.releaseReservedCandidate(
      parseCandidate(intent.candidateJson),
      nowMs,
    );
  }

  private async releaseReservedCandidate(
    candidate: MatchCandidate,
    cancelledAtMs: number,
  ): Promise<void> {
    const cancelledAt = new Date(cancelledAtMs).toISOString();

    for (const ticketId of candidate.ticketIds) {
      const row = this.store.readTicketRow(ticketId);

      if (
        row === undefined ||
        row.status !== "reserved" ||
        row.reservedCandidateJson === null ||
        parseCandidate(row.reservedCandidateJson).id !== candidate.id
      ) {
        continue;
      }

      this.ctx.storage.sql.exec(
        `UPDATE flarelobby_matchmaking_tickets
         SET status = 'cancelled', cancelled_at = ?
         WHERE ticket_id = ? AND status = 'reserved'`,
        cancelledAt,
        ticketId,
      );
      this.store.incrementPoolRevision();
      this.store.appendTicketEvent(ticketId, "cancelled", cancelledAtMs);
    }

    await this.store.releaseTicketQueues(
      candidate.ticketIds
        .map((ticketId) => this.store.readTicketRow(ticketId))
        .filter(
          (row): row is TicketRow =>
            row !== undefined && row.status === "cancelled",
        ),
    );
  }

  private toMatchIntent(row: MatchIntentRow): MatchmakingMatchIntent {
    const pool = this.store.requirePool();
    const initialization = parseStoredRoomInitialization(
      row.initializationJson,
    );
    const candidate = parseCandidate(row.candidateJson);
    const room = normalizeMatchRoom(initialization.room, pool);
    const result =
      row.resultJson === null ? null : parseMatchResult(row.resultJson);
    const lastErrorCode = isFlareLobbyErrorCode(row.lastErrorCode)
      ? row.lastErrorCode
      : null;

    return deepFreeze({
      matchId: row.matchId,
      candidate,
      room,
      teamIds: initialization.teams?.map((team) => team.id) ?? [],
      status: row.status,
      attemptCount: row.attemptCount,
      maxAttempts: row.maxAttempts,
      nextAttemptAt: row.nextAttemptAt,
      lastErrorCode,
      result,
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
      completedAt:
        row.completedAt === null
          ? null
          : new Date(row.completedAt).toISOString(),
    });
  }
}
