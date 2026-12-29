import { parseStoredTicketResult } from "./MatchRecords.js";
import { averageMemberRating, FlareLobbyError } from "@flarelobby/core";
import {
  createObservabilityContext,
  createObservabilitySink,
  recordQualityMetric,
} from "../observability.js";
import { getPartyRatings } from "../rating.js";
import type { PartyQueueStartResult } from "../party.js";
import type {
  PartyQueueStub,
  NormalizedCreation,
  PoolRow,
  MatchmakingTicketRecord,
  MatchmakingTicketCreationOptions,
  MatchmakingTicketCancellationOptions,
  TicketRow,
  InFlightCreateRequest,
} from "./MatchTypes.js";
import {
  toPool,
  normalizeCreation,
  normalizeCancellation,
  normalizeTicketId,
  isRecord,
  isNonEmptyString,
  normalizeNow,
  roundHalfAwayFromZero,
} from "./MatchInput.js";
import { SELECT_TICKET, type TicketPersistence } from "./TicketPersistence.js";
import type { MatchSearch } from "./MatchSearch.js";
import type { MatchSettlement } from "./MatchSettlement.js";

interface FrozenParty extends PartyQueueStartResult {
  readonly partyId: string;
  readonly membersJson: string;
  readonly ratingValue: number;
}

export class TicketQueue {
  private readonly inFlightCreateRequests = new Map<
    string,
    InFlightCreateRequest
  >();

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly store: TicketPersistence,
    private readonly search: MatchSearch,
    private readonly settlement: MatchSettlement,
  ) {}

  public async createTicket(
    options: MatchmakingTicketCreationOptions,
  ): Promise<MatchmakingTicketRecord> {
    const principal = await this.store.requireGatewayPrincipal(options);
    const pool = this.store.requirePool();
    const normalized = normalizeCreation(options, pool, principal);
    const existingCommand = this.store.readProcessedCommand(
      principal.playerId,
      normalized.requestId,
    );

    if (existingCommand !== undefined) {
      if (
        existingCommand.command !== "matchmaking.create" ||
        existingCommand.playerId !== principal.playerId ||
        existingCommand.payloadJson !== normalized.requestPayloadJson
      ) {
        throw new FlareLobbyError("CONFLICT", {
          message: "同じ requestId に異なるマッチング条件を指定できません。",
        });
      }

      const storedTicket = parseStoredTicketResult(existingCommand.resultJson);
      await this.settlement.processPendingMatches({
        observability:
          options.observability ?? createObservabilityContext(undefined),
      });
      const currentTicket = this.store.readTicket(storedTicket.id);
      return currentTicket ?? storedTicket;
    }

    const key = JSON.stringify([principal.playerId, normalized.requestId]);
    const inFlight = this.inFlightCreateRequests.get(key);

    if (inFlight !== undefined) {
      if (
        inFlight.playerId !== principal.playerId ||
        inFlight.payloadJson !== normalized.requestPayloadJson
      ) {
        throw new FlareLobbyError("CONFLICT", {
          message: "同じ requestId に異なるマッチング条件を指定できません。",
        });
      }

      return inFlight.promise;
    }

    const promise = this.createNewTicket(
      options,
      pool,
      principal.playerId,
      normalized,
    );
    this.inFlightCreateRequests.set(key, {
      playerId: principal.playerId,
      payloadJson: normalized.requestPayloadJson,
      promise,
    });
    try {
      return await promise;
    } finally {
      this.inFlightCreateRequests.delete(key);
    }
  }

  private async createNewTicket(
    options: MatchmakingTicketCreationOptions,
    pool: PoolRow,
    playerId: string,
    normalized: NormalizedCreation,
  ): Promise<MatchmakingTicketRecord> {
    const ticketId = `ticket_${crypto.randomUUID()}`;
    const active = this.store.readActiveTicketByPlayer(playerId);

    if (active !== undefined) {
      throw new FlareLobbyError("CONFLICT", {
        message: "同じマッチングプールで有効なチケットが既に存在します。",
      });
    }

    // パーティーチケットは、まず Party DO 側で構成を凍結してから保存します。
    // 以降の失敗では、凍結を必ず解除して補償します。
    const partyId =
      isRecord(options.party) && isNonEmptyString(options.party["partyId"])
        ? options.party["partyId"]
        : null;
    let ticket: MatchmakingTicketRecord;
    try {
      const party =
        partyId === null
          ? null
          : await this.freezeParty(options, pool, ticketId, partyId);
      ticket = this.insertTicket(pool, playerId, normalized, ticketId, party);
    } catch (error) {
      if (partyId !== null) {
        await this.store.releaseParty(ticketId, partyId);
        await this.search.synchronizeAlarm();
      }
      throw error;
    }
    await this.search.synchronizeAlarm();
    await this.settlement.processPendingMatches({
      observability:
        options.observability ?? createObservabilityContext(undefined),
    });
    return this.store.readTicket(ticketId) ?? ticket;
  }

  private async freezeParty(
    options: MatchmakingTicketCreationOptions,
    pool: PoolRow,
    ticketId: string,
    partyId: string,
  ): Promise<FrozenParty> {
    const partyStub = this.env.FLARE_LOBBY_PARTIES.getByName(
      partyId,
    ) as unknown as PartyQueueStub;
    // 凍結の応答が失われた場合も、同じ ticketId に限り解除する。
    this.store.scheduleRelease(ticketId, partyId);
    await this.search.synchronizeAlarm();
    const queueStart = await partyStub.beginQueueTicket({
      gatewayPrincipal: options.gatewayPrincipal,
      ticketId,
      poolKey: pool.poolKey,
    });

    if (queueStart.memberIds.length > pool.maxPartySize) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "パーティーの人数が Pool の maxPartySize を超えています。",
      });
    }

    const { memberIds } = queueStart;
    const ratings = await getPartyRatings(
      this.env.FLARE_LOBBY_DB,
      toPool(pool),
      memberIds,
      options.ratingConfiguration,
    );
    const members = ratings.map(({ playerId, value }) => ({
      id: playerId,
      ratingValue: value,
    }));
    const ratingValue = roundHalfAwayFromZero(averageMemberRating(members));
    return {
      ...queueStart,
      partyId,
      membersJson: JSON.stringify(members),
      ratingValue,
    };
  }

  private insertTicket(
    pool: PoolRow,
    playerId: string,
    normalized: NormalizedCreation,
    ticketId: string,
    party: FrozenParty | null,
  ): MatchmakingTicketRecord {
    const createdAt = new Date(normalized.createdAtMs).toISOString();
    const memberIds = party?.memberIds ?? [playerId];
    if (memberIds.length !== pool.teamSize) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "チケットの人数は Pool の teamSize と一致する必要があります。",
      });
    }
    return this.store.commit((events) => {
      try {
        if (party !== null) {
          if (
            !this.ctx.storage.sql
              .exec(
                "SELECT 1 FROM flarelobby_queue_releases WHERE ticket_id=? AND retry_at>?",
                ticketId,
                Date.now(),
              )
              .toArray().length
          )
            throw new FlareLobbyError("CONFLICT");
          this.store.clearRelease(ticketId);
        }
        this.ctx.storage.sql.exec(
          `INSERT INTO flarelobby_matchmaking_tickets (
            ticket_id,
            pool_id,
            player_id,
            rating_value,
            created_at,
            queued_at,
            region,
            input_method,
            search_attributes_json,
            status,
            expires_at_ms,
            reserved_candidate_json,
            reserved_at,
            match_result_json,
            matched_at,
            cancelled_at,
            expired_at,
            members_json,
            party_id,
            party_revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'creating', ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
          ticketId,
          pool.poolId,
          party?.leaderPlayerId ?? playerId,
          party?.ratingValue ?? normalized.ratingValue,
          createdAt,
          null,
          normalized.region,
          normalized.inputMethod,
          normalized.searchAttributesJson,
          normalized.expiresAtMs,
          party?.membersJson ?? null,
          party?.partyId ?? null,
          party?.partyRevision ?? null,
        );

        for (const memberId of memberIds) {
          this.ctx.storage.sql.exec(
            `INSERT INTO flarelobby_matchmaking_queue_players (
              player_id, ticket_id
            ) VALUES (?, ?)`,
            memberId,
            ticketId,
          );
        }
      } catch {
        if (this.store.readActiveTicketByPlayer(playerId) !== undefined) {
          throw new FlareLobbyError("CONFLICT", {
            message: "同じマッチングプールで有効なチケットが既に存在します。",
          });
        }

        throw new FlareLobbyError("CONFLICT", {
          message:
            "パーティーの構成員の一部が既にマッチング待機中のため、キュー投入できません。",
        });
      }
      const progress = this.store.readProgress();
      this.store.appendTicketEvent(
        events,
        ticketId,
        "creating",
        normalized.createdAtMs,
        progress,
      );

      this.ctx.storage.sql.exec(
        `UPDATE flarelobby_matchmaking_tickets
         SET status = 'waiting', queued_at = ?
         WHERE ticket_id = ?`,
        createdAt,
        ticketId,
      );
      progress.waitingCount++;
      this.store.appendTicketEvent(
        events,
        ticketId,
        "waiting",
        normalized.createdAtMs,
        progress,
      );

      // チケット追加時は待機中の全体から決定論的な候補を探索します。
      // この処理は await を挟まず SQLite 状態変更まで完了するため、候補の
      // 重複確保が同じ Durable Object の入力ゲート内で起こりません。
      this.search.searchCandidatesAt(Date.now(), events);
      const created = this.store.readTicket(ticketId);

      if (created === null) {
        throw new FlareLobbyError("CONNECTION_FAILED");
      }

      this.store.recordProcessedCommand({
        requestId: normalized.requestId,
        command: "matchmaking.create",
        playerId,
        payloadJson: normalized.requestPayloadJson,
        resultJson: JSON.stringify(created),
        createdAt: normalized.createdAtMs,
      });
      return created;
    });
  }

  public async cancelTicket(
    options: MatchmakingTicketCancellationOptions,
  ): Promise<MatchmakingTicketRecord> {
    const observability =
      options.observability ?? createObservabilityContext(undefined);
    const principal = await this.store.requireGatewayPrincipal(options);
    const normalized = normalizeCancellation(options);
    const existingCommand =
      normalized.requestId === null
        ? null
        : this.store.readProcessedCommand(
            principal.playerId,
            normalized.requestId,
          );

    if (existingCommand !== null && existingCommand !== undefined) {
      if (
        existingCommand.command !== "matchmaking.cancel" ||
        existingCommand.playerId !== principal.playerId ||
        existingCommand.payloadJson !== normalized.requestPayloadJson
      ) {
        throw new FlareLobbyError("CONFLICT", {
          message: "同じ requestId に異なるキャンセル条件を指定できません。",
        });
      }

      await this.search.synchronizeAlarm();
      const previous = parseStoredTicketResult(existingCommand.resultJson);
      if (previous.id !== normalized.ticketId)
        throw new FlareLobbyError("CONFLICT");
      return previous;
    }

    const row = this.store.readTicketRow(normalized.ticketId);

    if (row === undefined) {
      throw new FlareLobbyError("CONFLICT", {
        message: "存在しないマッチングチケットはキャンセルできません。",
      });
    }

    if (row.playerId !== principal.playerId) {
      throw new FlareLobbyError("FORBIDDEN");
    }

    const cancelledNow = row.status === "creating" || row.status === "waiting";
    const ticket = this.store.commit((events) => {
      let result: MatchmakingTicketRecord;

      if (row.status === "cancelled" || row.status === "expired") {
        result = this.store.toTicket(row);
      } else if (cancelledNow) {
        const cancelledAtMs = Date.now();
        const cancelledAt = new Date(cancelledAtMs).toISOString();
        this.ctx.storage.sql.exec(
          `UPDATE flarelobby_matchmaking_tickets
         SET status = 'cancelled', cancelled_at = ?
         WHERE ticket_id = ? AND status IN ('creating', 'waiting')`,
          cancelledAt,
          normalized.ticketId,
        );
        result = this.store.appendTicketEvent(
          events,
          normalized.ticketId,
          "cancelled",
          cancelledAtMs,
        ).ticket;
        this.store.releaseTicketQueues([row]);
      } else {
        throw new FlareLobbyError("CONFLICT", {
          message: "候補確保後または成立後のチケットはキャンセルできません。",
        });
      }

      if (normalized.requestId !== null) {
        this.store.recordProcessedCommand({
          requestId: normalized.requestId,
          command: "matchmaking.cancel",
          playerId: principal.playerId,
          payloadJson: normalized.requestPayloadJson,
          resultJson: JSON.stringify(result),
          createdAt: Date.now(),
        });
      }
      return result;
    });
    if (cancelledNow) await this.store.flushPartyReleases([row]);
    await this.search.synchronizeAlarm(cancelledNow);

    if (cancelledNow) {
      const sink = createObservabilitySink(this.env.FLARE_LOBBY_ANALYTICS);
      recordQualityMetric(sink, {
        context: observability,
        name: "match_cancelled",
        value: 1,
        operation: "matchmaking.cancel",
        result: "success",
        attributes: { cancelled: true },
      });
      recordQualityMetric(sink, {
        context: observability,
        name: "match_outcome",
        value: 1,
        operation: "matchmaking.cancel",
        result: "success",
        attributes: { status: "cancelled" },
      });
    }

    return ticket;
  }

  public async expireTicket(options: {
    readonly ticketId: string;
    readonly now?: number;
  }): Promise<MatchmakingTicketRecord> {
    const ticketId = normalizeTicketId(options?.ticketId);
    const row = this.store.readTicketRow(ticketId);

    if (row === undefined) {
      throw new FlareLobbyError("CONFLICT", {
        message: "存在しないマッチングチケットは期限切れにできません。",
      });
    }

    if (row.status === "expired" || row.status === "cancelled") {
      return this.store.toTicket(row);
    }

    if (row.status !== "creating" && row.status !== "waiting") {
      throw new FlareLobbyError("CONFLICT", {
        message: "候補確保後または成立後のチケットは期限切れにできません。",
      });
    }

    const now = normalizeNow(options?.now);

    if (row.expiresAtMs > now) {
      throw new FlareLobbyError("CONFLICT", {
        message: "チケットの期限がまだ到達していません。",
      });
    }

    const [ticket] = await this.expireRows([row], now);
    await this.search.synchronizeAlarm(true);

    if (ticket === undefined) throw new FlareLobbyError("CONNECTION_FAILED");
    return ticket;
  }

  public async expireDueTickets(
    now = Date.now(),
  ): Promise<readonly MatchmakingTicketRecord[]> {
    const normalizedNow = normalizeNow(now);
    const expired = await this.expireDueTicketsAt(normalizedNow);
    await this.search.synchronizeAlarm(expired.length > 0);
    return Object.freeze(expired);
  }

  private async expireDueTicketsAt(
    normalizedNow: number,
    limit = -1,
  ): Promise<MatchmakingTicketRecord[]> {
    const due = this.ctx.storage.sql
      .exec<TicketRow>(
        `${SELECT_TICKET}
         WHERE status IN ('creating', 'waiting') AND expires_at_ms <= ?
         ORDER BY expires_at_ms ASC, ticket_id ASC LIMIT ?`,
        normalizedNow,
        limit,
      )
      .toArray();
    return this.expireRows(due, normalizedNow);
  }

  private async expireRows(
    due: readonly TicketRow[],
    normalizedNow: number,
  ): Promise<MatchmakingTicketRecord[]> {
    if (!due.length) return [];
    const expired: MatchmakingTicketRecord[] = [];
    const progress = this.store.readProgress();
    const expiredAt = new Date(normalizedNow).toISOString();
    this.store.commit((events) => {
      for (const row of due) {
        this.ctx.storage.sql.exec(
          `UPDATE flarelobby_matchmaking_tickets
         SET status = 'expired', expired_at = ?
         WHERE ticket_id = ? AND status IN ('creating', 'waiting')`,
          expiredAt,
          row.ticketId,
        );
        progress.activeCount--;
        if (row.status === "waiting") progress.waitingCount--;
        expired.push(
          this.store.appendTicketEvent(
            events,
            row.ticketId,
            "expired",
            normalizedNow,
            progress,
          ).ticket,
        );
      }

      this.store.releaseTicketQueues(due);
    });
    await this.store.flushPartyReleases(due);
    return expired;
  }

  public async alarm(): Promise<void> {
    const now = Date.now();
    const pending = this.ctx.storage.sql
      .exec<{ ticketId: string; partyId: string }>(
        "SELECT ticket_id AS ticketId,party_id AS partyId FROM flarelobby_queue_releases WHERE retry_at<=? ORDER BY retry_at LIMIT 32",
        now,
      )
      .toArray();
    for (const row of pending)
      await this.store.releaseParty(row.ticketId, row.partyId);
    // 未処理分は processPendingMatches の Alarm 再計算で次回に引き継ぐ。
    await this.expireDueTicketsAt(now, 64);
    this.search.searchAndReserveCandidatesAt(now);
    await this.settlement.processPendingMatches({ now });
  }
}
