import { FlareLobbyError } from "@flarelobby/core";
import {
  createObservabilityContext,
  createObservabilitySink,
  recordQualityMetric,
} from "../observability.js";
import { getRating } from "../rating.js";
import type {
  PartyQueueStub,
  MatchmakingTicketRecord,
  MatchmakingTicketCreationOptions,
  MatchmakingTicketMember,
  MatchmakingTicketCancellationOptions,
  PoolRow,
  TicketRow,
  InFlightCreateRequest,
} from "./MatchTypes.js";
import {
  toPool,
  normalizeCreation,
  normalizeCancellation,
  normalizeTicketId,
  parseStoredTicketResult,
  isRecord,
  isNonEmptyString,
  normalizeNow,
  roundHalfAwayFromZero,
} from "./MatchInput.js";
import { SELECT_TICKET, type TicketPersistence } from "./TicketPersistence.js";
import type { MatchSearch } from "./MatchSearch.js";
import type { MatchSettlement } from "./MatchSettlement.js";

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
    const observability =
      options.observability ?? createObservabilityContext(undefined);
    const principal = await this.store.requireGatewayPrincipal(options);
    const pool = this.store.requirePool();
    const normalized = normalizeCreation(options, pool, principal);
    const existingCommand = this.store.readProcessedCommand(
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
      await this.settlement.processPendingMatches({ observability });
      const currentTicket = this.store.readTicket(storedTicket.id);
      await this.search.synchronizeAlarm();
      return currentTicket ?? storedTicket;
    }

    const inFlight = this.inFlightCreateRequests.get(normalized.requestId);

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

    let resolveInFlight!: (ticket: MatchmakingTicketRecord) => void;
    let rejectInFlight!: (error: unknown) => void;
    const inFlightPromise = new Promise<MatchmakingTicketRecord>(
      (resolve, reject) => {
        resolveInFlight = resolve;
        rejectInFlight = reject;
      },
    );
    inFlightPromise.catch(() => undefined);
    this.inFlightCreateRequests.set(normalized.requestId, {
      playerId: principal.playerId,
      payloadJson: normalized.requestPayloadJson,
      promise: inFlightPromise,
    });

    try {
      const ticketId = `ticket_${crypto.randomUUID()}`;
      const createdAt = new Date(normalized.createdAtMs).toISOString();
      const searchAttributesJson = normalized.searchAttributesJson;

      const active = this.store.readActiveTicketByPlayer(principal.playerId);

      if (active !== undefined) {
        throw new FlareLobbyError("CONFLICT", {
          message: "同じマッチングプールで有効なチケットが既に存在します。",
        });
      }

      // パーティーチケットは、まず Party DO 側で構成を凍結してから保存します。
      // 以降の失敗では、凍結を必ず解除して補償します。
      let ownerId = principal.playerId;
      let membersJson: string | null = null;
      let ratingValue = normalized.ratingValue;
      let partyId: string | null = null;
      let partyRevision: number | null = null;
      let memberIds: readonly string[] = [principal.playerId];
      const requestedParty = options.party;
      let ticket: MatchmakingTicketRecord;

      try {
        if (
          isRecord(requestedParty) &&
          isNonEmptyString(requestedParty["partyId"])
        ) {
          partyId = requestedParty["partyId"];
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
              message:
                "パーティーの人数が Pool の maxPartySize を超えています。",
            });
          }

          ownerId = queueStart.leaderPlayerId;
          partyRevision = queueStart.partyRevision;
          memberIds = queueStart.memberIds;
          const members = await this.snapshotMemberRatings(
            pool,
            memberIds,
            options.ratingConfiguration,
          );
          membersJson = JSON.stringify(members);
          ratingValue = roundHalfAwayFromZero(
            members.reduce((sum, member) => sum + member.ratingValue, 0) /
              members.length,
          );
        }

        if (memberIds.length !== pool.teamSize) {
          throw new FlareLobbyError("INVALID_PAYLOAD", {
            message:
              "チケットの人数は Pool の teamSize と一致する必要があります。",
          });
        }
        ticket = this.ctx.storage.transactionSync(() => {
          try {
            if (partyId !== null) {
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
              ownerId,
              ratingValue,
              createdAt,
              null,
              normalized.region,
              normalized.inputMethod,
              searchAttributesJson,
              normalized.expiresAtMs,
              membersJson,
              partyId,
              partyRevision,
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
            if (
              this.store.readActiveTicketByPlayer(principal.playerId) !==
              undefined
            ) {
              throw new FlareLobbyError("CONFLICT", {
                message:
                  "同じマッチングプールで有効なチケットが既に存在します。",
              });
            }

            throw new FlareLobbyError("CONFLICT", {
              message:
                "パーティーの構成員の一部が既にマッチング待機中のため、キュー投入できません。",
            });
          }
          this.store.incrementPoolRevision();
          this.store.appendTicketEvent(
            ticketId,
            "creating",
            normalized.createdAtMs,
          );

          this.ctx.storage.sql.exec(
            `UPDATE flarelobby_matchmaking_tickets
         SET status = 'waiting', queued_at = ?
         WHERE ticket_id = ?`,
            createdAt,
            ticketId,
          );
          this.store.incrementPoolRevision();
          this.store.appendTicketEvent(
            ticketId,
            "waiting",
            normalized.createdAtMs,
          );

          // チケット追加時は待機中の全体から決定論的な候補を探索します。
          // この処理は await を挟まず SQLite 状態変更まで完了するため、候補の
          // 重複確保が同じ Durable Object の入力ゲート内で起こりません。
          this.search.searchAndReserveCandidatesAt(Date.now());
          const created = this.store.readTicket(ticketId);

          if (created === null) {
            throw new FlareLobbyError("CONNECTION_FAILED");
          }

          this.store.recordProcessedCommand({
            requestId: normalized.requestId,
            command: "matchmaking.create",
            playerId: principal.playerId,
            payloadJson: normalized.requestPayloadJson,
            resultJson: JSON.stringify(created),
            createdAt: normalized.createdAtMs,
          });
          return created;
        });
      } catch (error) {
        if (partyId !== null) {
          await this.store.releaseParty(ticketId, partyId);
          await this.search.synchronizeAlarm();
        }
        throw error;
      }
      await this.search.synchronizeAlarm();
      await this.settlement.processPendingMatches({ observability });
      const current = this.store.readTicket(ticketId) ?? ticket;
      resolveInFlight(current);
      return current;
    } catch (error) {
      rejectInFlight(error);
      throw error;
    } finally {
      if (
        this.inFlightCreateRequests.get(normalized.requestId)?.promise ===
        inFlightPromise
      ) {
        this.inFlightCreateRequests.delete(normalized.requestId);
      }
    }
  }

  /** 構成員の現在のレートを D1 から読み込み、キュー投入時点で凍結します。 */
  private async snapshotMemberRatings(
    pool: PoolRow,
    memberIds: readonly string[],
    configuration: MatchmakingTicketCreationOptions["ratingConfiguration"],
  ): Promise<readonly MatchmakingTicketMember[]> {
    const members: MatchmakingTicketMember[] = [];
    for (const memberId of memberIds) {
      const rating = await getRating(
        this.env.FLARE_LOBBY_DB,
        toPool(pool),
        memberId,
        configuration,
      );
      members.push(Object.freeze({ id: memberId, ratingValue: rating.value }));
    }
    return members;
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
        : this.store.readProcessedCommand(normalized.requestId);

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

    let ticket: MatchmakingTicketRecord;
    let cancelledNow = false;

    if (row.status === "cancelled" || row.status === "expired") {
      ticket = this.store.toTicket(row);
    } else if (row.status === "creating" || row.status === "waiting") {
      const cancelledAtMs = Date.now();
      const cancelledAt = new Date(cancelledAtMs).toISOString();
      this.ctx.storage.sql.exec(
        `UPDATE flarelobby_matchmaking_tickets
         SET status = 'cancelled', cancelled_at = ?
         WHERE ticket_id = ? AND status IN ('creating', 'waiting')`,
        cancelledAt,
        normalized.ticketId,
      );
      this.store.incrementPoolRevision();
      this.store.appendTicketEvent(
        normalized.ticketId,
        "cancelled",
        cancelledAtMs,
      );
      cancelledNow = true;
      ticket =
        this.store.readTicket(normalized.ticketId) ??
        (() => {
          throw new FlareLobbyError("CONNECTION_FAILED");
        })();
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
        resultJson: JSON.stringify(ticket),
        createdAt: Date.now(),
      });
    }
    if (cancelledNow) await this.store.releaseTicketQueues([row]);
    await this.search.synchronizeAlarm();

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
    await this.search.synchronizeAlarm();

    if (ticket === undefined) throw new FlareLobbyError("CONNECTION_FAILED");
    return ticket;
  }

  public async expireDueTickets(
    now = Date.now(),
  ): Promise<readonly MatchmakingTicketRecord[]> {
    const normalizedNow = normalizeNow(now);
    const expired = await this.expireDueTicketsAt(normalizedNow);
    await this.search.synchronizeAlarm();
    return Object.freeze(expired);
  }

  private async expireDueTicketsAt(
    normalizedNow: number,
  ): Promise<MatchmakingTicketRecord[]> {
    const due = this.ctx.storage.sql
      .exec<TicketRow>(
        `${SELECT_TICKET}
         WHERE status IN ('creating', 'waiting') AND expires_at_ms <= ?
         ORDER BY expires_at_ms ASC, ticket_id ASC`,
        normalizedNow,
      )
      .toArray();
    return this.expireRows(due, normalizedNow);
  }

  private async expireRows(
    due: readonly TicketRow[],
    normalizedNow: number,
  ): Promise<MatchmakingTicketRecord[]> {
    const expired: MatchmakingTicketRecord[] = [];

    for (const row of due) {
      this.ctx.storage.sql.exec(
        `UPDATE flarelobby_matchmaking_tickets
         SET status = 'expired', expired_at = ?
         WHERE ticket_id = ? AND status IN ('creating', 'waiting')`,
        new Date(normalizedNow).toISOString(),
        row.ticketId,
      );
      this.store.incrementPoolRevision();
      this.store.appendTicketEvent(row.ticketId, "expired", normalizedNow);
      const ticket = this.store.readTicket(row.ticketId);

      if (ticket !== null) {
        expired.push(ticket);
      }
    }

    await this.store.releaseTicketQueues(due);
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
    await this.expireDueTicketsAt(now);
    this.search.searchAndReserveCandidatesAt(now);
    await this.settlement.processPendingMatches({ now });
    await this.search.synchronizeAlarm();
  }
}
