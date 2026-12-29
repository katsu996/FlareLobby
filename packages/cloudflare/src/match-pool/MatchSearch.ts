import {
  getNextMatchmakingSearchAt,
  shouldContinueMatchmakingSearch,
  selectMatchCandidates,
} from "@flarelobby/core";
import type {
  MatchmakingCandidateEvaluation,
  MatchCandidate,
  NormalizedMatchmakingSearchPolicy,
} from "@flarelobby/core";
import type {
  MatchmakingSearchResult,
  MatchmakingTicketEvent,
  PoolRow,
  TicketRow,
} from "./MatchTypes.js";
import { toPool, parseSearchPolicy, deepFreeze } from "./MatchInput.js";
import type { TicketPersistence } from "./TicketPersistence.js";

export class MatchSearch {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly store: TicketPersistence,
  ) {}

  public searchCandidatesAt(
    nowMs: number,
    events?: MatchmakingTicketEvent[],
  ): MatchmakingSearchResult {
    const pool = this.store.requirePool();
    const policy = parseSearchPolicy(pool.searchPolicyJson);
    const rows = this.store.readWaitingTicketRows(
      policy.maxTicketsPerSearch,
      nowMs,
    );
    const searchPool = toPool(pool);
    const candidates = selectMatchCandidates(
      rows.map((row) => this.store.toSearchTicket(row, searchPool)),
      { now: nowMs, policy },
    );

    const progress =
      events && candidates.length ? this.store.readProgress() : undefined;
    const selected = events
      ? candidates.filter(({ candidate }) =>
          this.reserveCandidateRows(candidate, nowMs, events, progress),
        )
      : candidates;
    // 上限到達時だけ追加探索を予約。成立がなければ再予約せず、DO 再生成後も継続できる。
    if (events) {
      const next = shouldContinueMatchmakingSearch(
        policy,
        rows.length,
        selected.length,
        progress?.waitingCount ?? 0,
      )
        ? nowMs + 1
        : null;
      if (pool.continueSearchAt !== next) {
        this.ctx.storage.sql.exec(
          "UPDATE flarelobby_matchmaking_pools SET continue_search_at = ? WHERE singleton_id = 1",
          next,
        );
        pool.continueSearchAt = next;
      }
    }
    return this.createSearchResult(
      pool,
      policy,
      nowMs,
      selected,
      rows,
      events !== undefined && selected.length > 0,
    );
  }

  public searchAndReserveCandidatesAt(nowMs: number): MatchmakingSearchResult {
    return this.store.commit((events) =>
      this.searchCandidatesAt(nowMs, events),
    );
  }

  private createSearchResult(
    pool: PoolRow,
    policy: NormalizedMatchmakingSearchPolicy,
    nowMs: number,
    candidates: readonly MatchmakingCandidateEvaluation[],
    rows: readonly TicketRow[],
    changed: boolean,
  ): MatchmakingSearchResult {
    const nextSearchAt = this.getNextSearchAtForWaitingTickets(
      nowMs,
      policy,
      pool.continueSearchAt,
      changed ? undefined : rows,
    );

    return deepFreeze({
      pool: toPool(pool),
      searchPolicy: policy,
      searchedAt: new Date(nowMs).toISOString(),
      candidates,
      inspectedTicketCount: rows.length,
      nextSearchAt:
        nextSearchAt === null ? null : new Date(nextSearchAt).toISOString(),
    });
  }

  private getNextSearchAtForWaitingTickets(
    nowMs: number,
    policy: NormalizedMatchmakingSearchPolicy,
    continueSearchAt: number | null,
    rows = this.store.readWaitingTicketRows(policy.maxTicketsPerSearch, nowMs),
  ): number | null {
    let nextSearchAt = rows.length >= 2 ? continueSearchAt : null;

    for (const row of rows) {
      if (row.queuedAt === null) {
        continue;
      }

      const candidate = getNextMatchmakingSearchAt(policy, row.queuedAt, nowMs);

      if (
        candidate !== null &&
        (nextSearchAt === null || candidate < nextSearchAt)
      ) {
        nextSearchAt = candidate;
      }
    }

    return nextSearchAt;
  }

  public reserveCandidateRows(
    candidate: MatchCandidate,
    reservedAtMs: number,
    events: MatchmakingTicketEvent[],
    progress = this.store.readProgress(),
  ): boolean {
    const firstId = candidate.ticketIds[0];
    const secondId = candidate.ticketIds[1];
    const first = this.store.readTicketRow(firstId);
    const second = this.store.readTicketRow(secondId);

    if (
      first === undefined ||
      second === undefined ||
      firstId === secondId ||
      first.status !== "waiting" ||
      second.status !== "waiting" ||
      first.expiresAtMs <= reservedAtMs ||
      second.expiresAtMs <= reservedAtMs
    ) {
      return false;
    }

    // 再送は予約済みの経路で処理する。待機中の組に既存の成立意図は使えない。
    if (this.store.readMatchIntentByCandidateId(candidate.id)) return false;
    const reservedAt = new Date(reservedAtMs).toISOString();
    this.ctx.storage.sql.exec(
      `UPDATE flarelobby_matchmaking_tickets
         SET status = 'reserved', reserved_candidate_json = ?, reserved_at = ?
         WHERE ticket_id IN (?, ?) AND status = 'waiting'`,
      JSON.stringify(candidate),
      reservedAt,
      firstId,
      secondId,
    );
    this.store.ensureMatchIntent(candidate, reservedAtMs);
    for (const ticketId of candidate.ticketIds) {
      progress.waitingCount--;
      this.store.appendTicketEvent(
        events,
        ticketId,
        "reserved",
        reservedAtMs,
        progress,
      );
    }

    return true;
  }

  public async synchronizeAlarm(queueShrank = false): Promise<void> {
    // 先頭の削除で探索上限の外にいた組が入る。次の探索で一度だけ消費する。
    if (queueShrank)
      this.ctx.storage.sql.exec(
        "UPDATE flarelobby_matchmaking_pools SET continue_search_at = ? WHERE singleton_id = 1",
        Date.now() + 1,
      );
    const nextExpiry = this.ctx.storage.sql
      .exec<{ nextExpiresAt: number | null }>(
        `SELECT MIN(expires_at_ms) AS nextExpiresAt
         FROM flarelobby_matchmaking_tickets
         WHERE status IN ('creating', 'waiting')`,
      )
      .one().nextExpiresAt;
    const pool = this.store.readPoolRow();
    const nextSearchAt =
      pool === undefined
        ? null
        : this.getNextSearchAtForWaitingTickets(
            Date.now(),
            parseSearchPolicy(pool.searchPolicyJson),
            pool.continueSearchAt,
          );
    const nextMatchAttemptAt = this.ctx.storage.sql
      .exec<{ nextAttemptAt: number | null }>(
        `SELECT MIN(next_attempt_at) AS nextAttemptAt
         FROM flarelobby_matchmaking_match_intents
         WHERE status IN ('pending', 'initializing')
           AND next_attempt_at IS NOT NULL`,
      )
      .one().nextAttemptAt;
    const nextRelease = this.ctx.storage.sql
      .exec<{ at: number | null }>(
        "SELECT MIN(retry_at) AS at FROM flarelobby_queue_releases",
      )
      .one().at;
    const nextValues = [
      nextExpiry,
      nextSearchAt,
      nextMatchAttemptAt,
      nextRelease,
    ].filter((value): value is number => value !== null);
    const current = await this.ctx.storage.getAlarm();

    if (nextValues.length === 0) {
      if (current !== null) {
        await this.ctx.storage.deleteAlarm();
      }
      return;
    }

    // 期限 0 も処理対象だが、setAlarm は正の時刻だけを受け付ける。
    const next = Math.max(1, Math.min(...nextValues));

    if (current === null || current !== next) {
      await this.ctx.storage.setAlarm(next);
    }
  }
}
