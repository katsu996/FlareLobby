import {
  FlareLobbyError,
  PROTOCOL_VERSION,
  getMatchmakingSearchWidth,
} from "@flarelobby/core";
import type {
  MatchCandidate,
  MatchmakingSearchTicket,
  MatchmakingTicketStatus,
  NormalizedMatchmakingSearchPolicy,
  Principal,
} from "@flarelobby/core";
import { verifyGatewayPrincipalEnvelope } from "../security.js";
import type { GatewayPrincipalEnvelope } from "../security.js";
import type {
  PartyQueueStub,
  MatchmakingTicketRecord,
  MatchmakingTicketEvent,
  PoolRow,
  TicketRow,
  ProcessedCommandRow,
  EventRow,
  MatchIntentRow,
  ProgressRow,
} from "./MatchTypes.js";
import {
  createMatchmakingMatchId,
  parseTicketMembers,
  toPool,
  parseSearchPolicy,
  parseMatchRoomOptions,
  createMatchRoomRecord,
  createMatchRoomInitialization,
  toMatchmakingAttributeObject,
  parseJsonObject,
  parseStoredTicketResult,
  parseCandidate,
  parseMatchResult,
  isGatewayPrincipalEnvelope,
  deepFreeze,
} from "./MatchInput.js";

export const SELECT_TICKET = `SELECT
          ticket_id AS ticketId,
          pool_id AS poolId,
          player_id AS playerId,
          MAX(0, rating_value) AS ratingValue,
          created_at AS createdAt,
          queued_at AS queuedAt,
          region,
          input_method AS inputMethod,
          search_attributes_json AS searchAttributesJson,
          status,
          expires_at_ms AS expiresAtMs,
          reserved_candidate_json AS reservedCandidateJson,
          reserved_at AS reservedAt,
          match_result_json AS matchResultJson,
          matched_at AS matchedAt,
          cancelled_at AS cancelledAt,
          expired_at AS expiredAt,
          members_json AS membersJson,
          party_id AS partyId,
          party_revision AS partyRevision
         FROM flarelobby_matchmaking_tickets`;

export class TicketPersistence {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
  ) {}

  public async resolveGatewayPrincipal(
    gatewayPrincipal: GatewayPrincipalEnvelope,
  ): Promise<Principal | null> {
    return verifyGatewayPrincipalEnvelope(
      this.env.FLARE_LOBBY_TOKEN_SECRET,
      gatewayPrincipal,
    );
  }

  public scheduleRelease(ticketId: string, partyId: string): void {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO flarelobby_queue_releases(ticket_id,party_id,retry_at) VALUES (?,?,?)`,
      ticketId,
      partyId,
      Date.now() + 30_000,
    );
  }

  public clearRelease(ticketId: string): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM flarelobby_queue_releases WHERE ticket_id=?",
      ticketId,
    );
  }

  public async releaseParty(ticketId: string, partyId: string): Promise<void> {
    try {
      const stub = this.env.FLARE_LOBBY_PARTIES.getByName(
        partyId,
      ) as unknown as PartyQueueStub;
      await stub.endQueueTicket({ ticketId });
      this.clearRelease(ticketId);
    } catch {
      this.scheduleRelease(ticketId, partyId);
      console.warn("Party のキュー解除を Alarm で再試行します。");
    }
  }

  /** Party への解除通知が失敗してもチケット遷移は妨げません。 */
  public async releaseTicketQueues(rows: readonly TicketRow[]): Promise<void> {
    for (const row of rows) {
      if (row.partyId !== null) this.scheduleRelease(row.ticketId, row.partyId);
      this.ctx.storage.sql.exec(
        `DELETE FROM flarelobby_matchmaking_queue_players
         WHERE ticket_id = ?`,
        row.ticketId,
      );
    }

    if (!rows.some((row) => row.partyId !== null)) return;
    // RPC の途中で停止しても、確定済みチケットの凍結解除を再開する。
    const retryAt = this.ctx.storage.sql
      .exec<{ at: number }>(
        "SELECT MIN(retry_at) AS at FROM flarelobby_queue_releases",
      )
      .one().at;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || retryAt < current)
      await this.ctx.storage.setAlarm(retryAt);
    for (const row of rows) {
      if (row.partyId !== null)
        await this.releaseParty(row.ticketId, row.partyId);
    }
  }

  public ensureMatchIntent(
    candidate: MatchCandidate,
    createdAtMs: number,
  ): MatchIntentRow {
    const existing = this.readMatchIntentByCandidateId(candidate.id);

    if (existing !== undefined) {
      return existing;
    }

    const pool = this.requirePool();
    const first = this.readTicketRow(candidate.ticketIds[0]);
    const second = this.readTicketRow(candidate.ticketIds[1]);

    if (
      first === undefined ||
      second === undefined ||
      first.status !== "reserved" ||
      second.status !== "reserved"
    ) {
      throw new FlareLobbyError("CONFLICT", {
        message:
          "成立意図を作成するには、2 件のチケットが予約済みである必要があります。",
      });
    }

    const matchRoom = parseMatchRoomOptions(pool.matchRoomJson);
    const matchId = createMatchmakingMatchId(candidate.id);
    const room = createMatchRoomRecord(
      matchId,
      candidate,
      toPool(pool),
      matchRoom,
    );
    const initialization = createMatchRoomInitialization(
      matchId,
      room,
      first,
      second,
      matchRoom,
    );
    const initializationJson = JSON.stringify(initialization);
    const roomId = room.id;

    this.ctx.storage.sql.exec(
      `INSERT INTO flarelobby_matchmaking_match_intents (
        match_id,
        candidate_id,
        pool_id,
        room_id,
        candidate_json,
        initialization_json,
        status,
        attempt_count,
        max_attempts,
        next_attempt_at,
        last_error_code,
        result_json,
        created_at,
        updated_at,
        completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, NULL, NULL, ?, ?, NULL)
      ON CONFLICT(candidate_id) DO NOTHING`,
      matchId,
      candidate.id,
      pool.poolId,
      roomId,
      JSON.stringify(candidate),
      initializationJson,
      matchRoom.maxAttempts,
      createdAtMs,
      createdAtMs,
      createdAtMs,
    );

    const stored = this.readMatchIntentByCandidateId(candidate.id);

    if (stored === undefined) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    return stored;
  }

  public readMatchIntentByMatchId(matchId: string): MatchIntentRow | undefined {
    return this.ctx.storage.sql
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
         WHERE match_id = ?`,
        matchId,
      )
      .toArray()[0];
  }

  public readMatchIntentByCandidateId(
    candidateId: string,
  ): MatchIntentRow | undefined {
    return this.ctx.storage.sql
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
         WHERE candidate_id = ?`,
        candidateId,
      )
      .toArray()[0];
  }

  public async requireGatewayPrincipal(options: {
    readonly gatewayPrincipal?: GatewayPrincipalEnvelope;
  }): Promise<Principal> {
    if (!isGatewayPrincipalEnvelope(options?.gatewayPrincipal)) {
      throw new FlareLobbyError("UNAUTHENTICATED");
    }

    const principal = await this.resolveGatewayPrincipal(
      options.gatewayPrincipal,
    );

    if (principal === null) {
      throw new FlareLobbyError("UNAUTHENTICATED");
    }

    return principal;
  }

  public requirePool(): PoolRow {
    const pool = this.readPoolRow();

    if (pool === undefined) {
      throw new FlareLobbyError("CONFLICT", {
        message: "初期化されていない Match Pool は操作できません。",
      });
    }

    return pool;
  }

  public readPoolRow(): PoolRow | undefined {
    return this.ctx.storage.sql
      .exec<PoolRow>(
        `SELECT
          pool_id AS poolId,
          pool_key AS poolKey,
          game_id AS gameId,
          season_id AS seasonId,
          mode,
          region,
          search_policy_json AS searchPolicyJson,
          match_room_json AS matchRoomJson,
          revision,
          max_party_size AS maxPartySize,
          team_size AS teamSize
         FROM flarelobby_matchmaking_pools
         WHERE singleton_id = 1`,
      )
      .toArray()[0];
  }

  public readTicketRow(ticketId: string): TicketRow | undefined {
    return this.ctx.storage.sql
      .exec<TicketRow>(
        `${SELECT_TICKET}
         WHERE ticket_id = ?`,
        ticketId,
      )
      .toArray()[0];
  }

  public readWaitingTicketRows(
    limit: number,
    nowMs: number,
  ): readonly TicketRow[] {
    return this.ctx.storage.sql
      .exec<TicketRow>(
        `${SELECT_TICKET}
         WHERE status = 'waiting'
           AND queued_at IS NOT NULL
           AND COALESCE(json_array_length(members_json), 1) = (SELECT team_size FROM flarelobby_matchmaking_pools WHERE singleton_id = 1)
           AND expires_at_ms > ?
         ORDER BY queued_at ASC, ticket_id ASC
         LIMIT ?`,
        nowMs,
        limit,
      )
      .toArray();
  }

  public readActiveTicketByPlayer(playerId: string): TicketRow | undefined {
    return this.ctx.storage.sql
      .exec<TicketRow>(
        `${SELECT_TICKET}
         WHERE player_id = ? AND status IN ('creating', 'waiting', 'reserved')
         ORDER BY created_at ASC, ticket_id ASC
         LIMIT 1`,
        playerId,
      )
      .toArray()[0];
  }

  public readTicket(ticketId: string): MatchmakingTicketRecord | null {
    const row = this.readTicketRow(ticketId);
    return row === undefined ? null : this.toTicket(row);
  }

  public toTicket(row: TicketRow): MatchmakingTicketRecord {
    const pool = this.readPoolRow();

    if (pool === undefined || row.poolId !== pool.poolId) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const common = {
      id: row.ticketId,
      pool: toPool(pool),
      player: { id: row.playerId },
      rating: {
        playerId: row.playerId,
        poolId: pool.poolId,
        value: row.ratingValue,
      },
      createdAt: row.createdAt,
      region: row.region,
      inputMethod: row.inputMethod,
      searchAttributes: toMatchmakingAttributeObject(
        parseJsonObject(row.searchAttributesJson),
      ),
      expiresAt: new Date(row.expiresAtMs).toISOString(),
      expiresAtMs: row.expiresAtMs,
      ...(row.membersJson === null
        ? {}
        : { players: parseTicketMembers(row.membersJson) }),
      ...(row.partyId === null || row.partyRevision === null
        ? {}
        : {
            party: { partyId: row.partyId, revision: row.partyRevision },
          }),
    } as const;

    switch (row.status) {
      case "creating":
        return deepFreeze({ ...common, status: "creating" });
      case "waiting":
        if (row.queuedAt === null) {
          throw new FlareLobbyError("CONNECTION_FAILED");
        }
        return deepFreeze({
          ...common,
          status: "waiting",
          queuedAt: row.queuedAt,
        });
      case "reserved":
        if (row.reservedCandidateJson === null || row.reservedAt === null) {
          throw new FlareLobbyError("CONNECTION_FAILED");
        }
        return deepFreeze({
          ...common,
          status: "reserved",
          candidate: parseCandidate(row.reservedCandidateJson),
          reservedAt: row.reservedAt,
        });
      case "matched":
        if (row.matchResultJson === null || row.matchedAt === null) {
          throw new FlareLobbyError("CONNECTION_FAILED");
        }
        return deepFreeze({
          ...common,
          status: "matched",
          result: parseMatchResult(row.matchResultJson),
          matchedAt: row.matchedAt,
        });
      case "cancelled":
        if (row.cancelledAt === null) {
          throw new FlareLobbyError("CONNECTION_FAILED");
        }
        return deepFreeze({
          ...common,
          status: "cancelled",
          cancelledAt: row.cancelledAt,
        });
      case "expired":
        if (row.expiredAt === null) {
          throw new FlareLobbyError("CONNECTION_FAILED");
        }
        return deepFreeze({
          ...common,
          status: "expired",
          expiredAt: row.expiredAt,
        });
      default:
        throw new FlareLobbyError("CONNECTION_FAILED");
    }
  }

  public toSearchTicket(row: TicketRow): MatchmakingSearchTicket {
    const pool = this.readPoolRow();

    if (
      pool === undefined ||
      row.poolId !== pool.poolId ||
      row.queuedAt === null
    ) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    return {
      id: row.ticketId,
      pool: toPool(pool),
      player: { id: row.playerId },
      rating: {
        playerId: row.playerId,
        poolId: pool.poolId,
        value: row.ratingValue,
      },
      ...(row.membersJson === null
        ? {}
        : { players: parseTicketMembers(row.membersJson) }),
      queuedAt: row.queuedAt,
      region: row.region,
      inputMethod: row.inputMethod,
      searchAttributes: parseJsonObject(row.searchAttributesJson),
    };
  }

  public incrementPoolRevision(): number {
    this.ctx.storage.sql.exec(
      `UPDATE flarelobby_matchmaking_pools
       SET revision = revision + 1
       WHERE singleton_id = 1`,
    );
    return this.readPoolRow()?.revision ?? 0;
  }

  public appendTicketEvent(
    ticketId: string,
    type: MatchmakingTicketStatus,
    occurredAtMs: number,
  ): MatchmakingTicketEvent {
    const ticket = this.readTicket(ticketId);
    const pool = this.readPoolRow();

    if (ticket === null || pool === undefined) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const progress = this.readProgress();
    const occurredAt = new Date(occurredAtMs).toISOString();
    const searchPolicy = parseSearchPolicy(pool.searchPolicyJson);
    const searchWidth = getTicketSearchWidth(
      ticket,
      searchPolicy,
      occurredAtMs,
    );
    const sequence = this.ctx.storage.sql
      .exec<{ sequence: number }>(
        `INSERT INTO flarelobby_matchmaking_events (
          ticket_id,
          type,
          ticket_json,
          pool_revision,
          waiting_count,
          active_count,
          occurred_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        RETURNING event_id AS sequence`,
        ticketId,
        type,
        JSON.stringify(ticket),
        pool.revision,
        progress.waitingCount,
        progress.activeCount,
        occurredAt,
      )
      .one().sequence;

    const event = deepFreeze({
      sequence,
      poolRevision: pool.revision,
      type,
      ticketId,
      ticket,
      waitingCount: progress.waitingCount,
      activeCount: progress.activeCount,
      searchWidth,
      occurredAt,
    });

    this.notifyTicketEvent(event);
    return event;
  }

  public readProgress(): ProgressRow {
    return this.ctx.storage.sql
      .exec<ProgressRow>(
        `SELECT
          COUNT(*) FILTER (WHERE status='waiting') AS waitingCount,
          COUNT(*) AS activeCount
         FROM flarelobby_matchmaking_tickets WHERE status IN ('creating','waiting','reserved')`,
      )
      .one();
  }

  private notifyTicketEvent(event: MatchmakingTicketEvent): void {
    const message = JSON.stringify({
      protocolVersion: PROTOCOL_VERSION,
      kind: "event",
      event: "matchmaking.ticket",
      revision: event.poolRevision,
      payload: {
        ticket: event.ticket,
        waitingCount: event.waitingCount,
        activeCount: event.activeCount,
        sequence: event.sequence,
        occurredAt: event.occurredAt,
        searchWidth: event.searchWidth,
      },
    });

    for (const webSocket of this.ctx.getWebSockets(
      ticketEventTag(event.ticketId),
    )) {
      try {
        webSocket.send(message);
      } catch {
        try {
          webSocket.close(1011, "通知の送信に失敗しました。");
        } catch {
          // 既に閉じた接続は次回の Hibernation 復帰時に破棄されます。
        }
      }
    }
  }

  public readTicketEvents(
    ticketId: string,
    afterSequence: number,
  ): readonly MatchmakingTicketEvent[] {
    return this.ctx.storage.sql
      .exec<EventRow>(
        `SELECT
          event_id AS sequence,
          pool_revision AS poolRevision,
          ticket_id AS ticketId,
          type,
          ticket_json AS ticketJson,
          waiting_count AS waitingCount,
          active_count AS activeCount,
          occurred_at AS occurredAt
         FROM flarelobby_matchmaking_events
         WHERE ticket_id = ? AND event_id > ?
         ORDER BY event_id ASC`,
        ticketId,
        afterSequence,
      )
      .toArray()
      .map((row) =>
        deepFreeze({
          ...(() => {
            const ticket = parseStoredTicketResult(row.ticketJson);
            const pool = this.readPoolRow();
            if (pool === undefined) {
              throw new FlareLobbyError("CONNECTION_FAILED");
            }
            return {
              ticket,
              searchWidth: getTicketSearchWidth(
                ticket,
                parseSearchPolicy(pool.searchPolicyJson),
                Date.parse(row.occurredAt),
              ),
            };
          })(),
          sequence: row.sequence,
          poolRevision: row.poolRevision,
          type: row.type,
          ticketId: row.ticketId,
          waitingCount: row.waitingCount,
          activeCount: row.activeCount,
          occurredAt: row.occurredAt,
        }),
      );
  }

  public readProcessedCommand(
    requestId: string,
  ): ProcessedCommandRow | undefined {
    return this.ctx.storage.sql
      .exec<ProcessedCommandRow>(
        `SELECT
          request_id AS requestId,
          command,
          player_id AS playerId,
          payload_json AS payloadJson,
          result_json AS resultJson,
          created_at AS createdAt
         FROM flarelobby_matchmaking_processed_commands
         WHERE request_id = ?`,
        requestId,
      )
      .toArray()[0];
  }

  public recordProcessedCommand(command: ProcessedCommandRow): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO flarelobby_matchmaking_processed_commands (
        request_id,
        command,
        player_id,
        payload_json,
        result_json,
        created_at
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

export function ticketEventTag(ticketId: string): string {
  return `ticket:${ticketId}`;
}

function getTicketSearchWidth(
  ticket: MatchmakingTicketRecord,
  policy: NormalizedMatchmakingSearchPolicy,
  atMs: number,
): number {
  const queuedAt =
    ticket.status === "waiting" ? ticket.queuedAt : ticket.createdAt;
  const queuedAtMs = Date.parse(queuedAt);

  if (!Number.isFinite(queuedAtMs)) {
    return 0;
  }

  return getMatchmakingSearchWidth(policy, Math.max(0, atMs - queuedAtMs));
}

export function sendTicketEvent(
  webSocket: WebSocket,
  event: MatchmakingTicketEvent,
): void {
  webSocket.send(
    JSON.stringify({
      protocolVersion: PROTOCOL_VERSION,
      kind: "event",
      event: "matchmaking.ticket",
      revision: event.poolRevision,
      payload: {
        ticket: event.ticket,
        waitingCount: event.waitingCount,
        activeCount: event.activeCount,
        sequence: event.sequence,
        occurredAt: event.occurredAt,
        searchWidth: event.searchWidth,
      },
    }),
  );
}
