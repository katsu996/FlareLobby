import { parseCandidate } from "./match-pool/MatchRecords.js";
import { DurableObject } from "cloudflare:workers";
import {
  FlareLobbyError,
  PROTOCOL_VERSION,
  normalizeMatchmakingSearchPolicy,
} from "@flarelobby/core";
import type {
  MatchmakingPool,
  MatchmakingSearchPolicy,
  NormalizedMatchmakingSearchPolicy,
  Principal,
} from "@flarelobby/core";
import {
  FLARE_LOBBY_WEBSOCKET_PROTOCOL,
  createErrorResponse,
  readGatewayToken,
} from "./security.js";
import type { GatewayPrincipalEnvelope } from "./security.js";
import { hasWebSocketProtocol } from "./room.js";
import {
  createObservabilityContext,
  createObservabilitySink,
  observeOperation,
} from "./observability.js";
import type { IMatchPoolDurableObject } from "./match-pool/IMatchPool.js";
import type {
  MatchPoolInitializationOptions,
  MatchmakingMatchIntent,
  MatchmakingMatchProcessingOptions,
  MatchmakingTicketRecord,
  MatchmakingTicketCreationOptions,
  MatchmakingTicketCancellationOptions,
  MatchmakingTicketReservationOptions,
  MatchmakingTicketMatchOptions,
  MatchmakingTicketEventQueryOptions,
  MatchmakingTicketEvent,
  MatchPoolSnapshot,
  MatchmakingSearchOptions,
  MatchmakingSearchResult,
  MatchPoolGatewayStub,
} from "./match-pool/MatchTypes.js";
import {
  normalizePoolInput,
  samePool,
  toPool,
  parseSearchPolicy,
  normalizeCandidate,
  normalizeEventQuery,
  normalizeTicketId,
  getTicketMemberIds,
  parseAfterSequence,
  isRecord,
  normalizeSearchNow,
  deepFreeze,
} from "./match-pool/MatchInput.js";
import {
  TicketPersistence,
  ticketEventTag,
  sendTicketEvent,
} from "./match-pool/TicketPersistence.js";
import { MatchSearch } from "./match-pool/MatchSearch.js";
import { MatchSettlement } from "./match-pool/MatchSettlement.js";
import { TicketQueue } from "./match-pool/TicketQueue.js";
import { migrateMatchPoolSchema } from "./match-pool/MatchSchema.js";

export type * from "./match-pool/MatchTypes.js";
export {
  DEFAULT_MATCHMAKING_TICKET_TTL_MS,
  DEFAULT_MATCHMAKING_MATCH_RETRY_DELAY_MS,
  DEFAULT_MATCHMAKING_MATCH_MAX_RETRY_DELAY_MS,
  DEFAULT_MATCHMAKING_MATCH_MAX_ATTEMPTS,
  DEFAULT_MATCHMAKING_MATCH_TEAM_IDS,
  MATCHMAKING_POOL_KEY_SEPARATOR,
  createMatchmakingPoolKey,
  getMatchmakingPoolKey,
  createMatchPoolKey,
  getMatchPoolName,
  createMatchmakingMatchId,
  createMatchmakingRoomId,
} from "./match-pool/MatchInput.js";
export type { IMatchPoolDurableObject } from "./match-pool/IMatchPool.js";

/**
 * 1 マッチングプールを 1 Durable Object として扱う SQLite-backed Durable Object です。
 *
 * 候補評価は純粋関数へ委譲し、候補探索の起動、確保、成立意図、対戦 Room の
 * 初期化、チケットの状態遷移、冪等性、期限処理、状態通知を強整合に管理します。
 */
export class MatchPoolDurableObject
  extends DurableObject<Env>
  implements MatchPoolGatewayStub, IMatchPoolDurableObject
{
  private readonly store: TicketPersistence;
  private readonly search: MatchSearch;
  private readonly settlement: MatchSettlement;
  private readonly queue: TicketQueue;

  public constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new TicketPersistence(ctx, env);
    this.search = new MatchSearch(ctx, this.store);
    this.settlement = new MatchSettlement(ctx, env, this.store, this.search);
    this.queue = new TicketQueue(
      ctx,
      env,
      this.store,
      this.search,
      this.settlement,
    );

    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.transactionSync(() =>
        migrateMatchPoolSchema(this.ctx.storage.sql),
      );
      // 旧版が候補探索中に中断し Alarm が未登録のまま残した待機も回収する。
      if (
        this.ctx.storage.sql
          .exec(
            "SELECT 1 FROM flarelobby_matchmaking_tickets WHERE status IN ('creating','waiting') LIMIT 1",
          )
          .toArray().length &&
        (await this.ctx.storage.getAlarm()) === null
      ) {
        await this.search.synchronizeAlarm();
      }
    });
  }

  /** Gateway の署名済み主体だけを受け入れます。 */
  public async resolveGatewayPrincipal(
    gatewayPrincipal: GatewayPrincipalEnvelope,
  ): Promise<Principal | null> {
    return this.store.resolveGatewayPrincipal(gatewayPrincipal);
  }

  /** Pool の識別情報を一度だけ保存します。 */
  public async initialize(
    input: MatchPoolInitializationOptions | MatchmakingPool,
  ): Promise<MatchmakingPool> {
    const context =
      "observability" in input && input.observability !== undefined
        ? input.observability
        : createObservabilityContext(undefined);
    const sink = createObservabilitySink(this.env.FLARE_LOBBY_ANALYTICS);

    return observeOperation(
      sink,
      context,
      "matchmaking.pool.initialize",
      async () => {
        const normalized = normalizePoolInput(input);
        const existing = this.store.readPoolRow();

        if (existing !== undefined) {
          if (!samePool(existing, normalized)) {
            throw new FlareLobbyError("CONFLICT", {
              message:
                "Match Pool Durable Object の識別子が既存状態と一致しません。",
            });
          }

          const searchChanged =
            normalized.searchPolicyProvided &&
            existing.searchPolicyJson !== normalized.searchPolicyJson;
          const roomChanged =
            normalized.matchRoomProvided &&
            existing.matchRoomJson !== normalized.matchRoomJson;
          if (roomChanged) {
            const pendingIntentCount = this.ctx.storage.sql
              .exec<{ count: number }>(
                `SELECT COUNT(*) AS count
             FROM flarelobby_matchmaking_match_intents
             WHERE status IN ('pending', 'initializing')`,
              )
              .one().count;

            if (pendingIntentCount > 0) {
              throw new FlareLobbyError("CONFLICT", {
                message:
                  "成立処理中の Match Pool の Room 設定は変更できません。",
              });
            }
          }
          if (searchChanged || roomChanged) {
            this.store.commit((events) => {
              this.ctx.storage.sql.exec(
                `UPDATE flarelobby_matchmaking_pools SET search_policy_json = ?, match_room_json = ?, revision = revision + 1 WHERE singleton_id = 1`,
                searchChanged
                  ? normalized.searchPolicyJson
                  : existing.searchPolicyJson,
                roomChanged ? normalized.matchRoomJson : existing.matchRoomJson,
              );
              if (searchChanged)
                this.search.searchCandidatesAt(Date.now(), events);
            });
            if (searchChanged)
              await this.settlement.processPendingMatches({
                observability: context,
              });
          }

          return toPool(existing);
        }

        this.ctx.storage.sql.exec(
          `INSERT INTO flarelobby_matchmaking_pools (
        singleton_id,
        pool_id,
        pool_key,
        game_id,
        season_id,
        mode,
        region,
        search_policy_json,
        match_room_json,
        max_party_size,
        team_size,
        revision,
        created_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
          normalized.pool.id,
          normalized.poolKey,
          normalized.pool.gameId,
          normalized.pool.seasonId,
          normalized.pool.mode,
          normalized.pool.region,
          normalized.searchPolicyJson,
          normalized.matchRoomJson,
          normalized.pool.maxPartySize ?? 1,
          normalized.pool.teamSize ?? 1,
          Date.now(),
        );

        const stored = this.store.readPoolRow();

        if (stored === undefined) {
          throw new FlareLobbyError("CONNECTION_FAILED");
        }

        return toPool(stored);
      },
    );
  }

  /** `initialize()` の意味を明示する別名です。 */
  public async initializePool(
    input: MatchPoolInitializationOptions | MatchmakingPool,
  ): Promise<MatchmakingPool> {
    return this.initialize(input);
  }

  /** 永続化された Pool を返します。 */
  public async getPool(): Promise<MatchmakingPool | null> {
    const pool = this.store.readPoolRow();
    return pool === undefined ? null : toPool(pool);
  }

  /** 現在の候補探索設定を返します。 */
  public async getSearchPolicy(): Promise<NormalizedMatchmakingSearchPolicy | null> {
    const pool = this.store.readPoolRow();
    return pool === undefined ? null : parseSearchPolicy(pool.searchPolicyJson);
  }

  /** 候補探索設定を永続化し、変更後の検索を直ちに起動します。 */
  public async configureSearchPolicy(
    searchPolicy: MatchmakingSearchPolicy,
  ): Promise<NormalizedMatchmakingSearchPolicy> {
    this.store.requirePool();
    const normalized = normalizeMatchmakingSearchPolicy(searchPolicy);
    const searchPolicyJson = JSON.stringify(normalized);
    const current = this.store.readPoolRow();

    if (current === undefined) {
      throw new FlareLobbyError("CONFLICT", {
        message: "初期化されていない Match Pool は設定できません。",
      });
    }

    if (current.searchPolicyJson !== searchPolicyJson) {
      this.store.commit((events) => {
        this.ctx.storage.sql.exec(
          `UPDATE flarelobby_matchmaking_pools
         SET search_policy_json = ?, revision = revision + 1
         WHERE singleton_id = 1`,
          searchPolicyJson,
        );
        this.search.searchCandidatesAt(Date.now(), events);
      });
      await this.settlement.processPendingMatches();
    } else {
      await this.search.synchronizeAlarm();
    }
    return parseSearchPolicy(searchPolicyJson);
  }

  /** `configureSearchPolicy()` の意味を明示する別名です。 */
  public async configureMatchmakingSearch(
    searchPolicy: MatchmakingSearchPolicy,
  ): Promise<NormalizedMatchmakingSearchPolicy> {
    return this.configureSearchPolicy(searchPolicy);
  }

  /** 待機数と有効チケット数を返します。 */
  public async getSnapshot(): Promise<MatchPoolSnapshot | null> {
    const pool = this.store.readPoolRow();

    if (pool === undefined) {
      return null;
    }

    const progress = this.store.readProgress();

    return deepFreeze({
      pool: toPool(pool),
      searchPolicy: parseSearchPolicy(pool.searchPolicyJson),
      revision: pool.revision,
      waitingCount: progress.waitingCount,
      activeCount: progress.activeCount,
      ticketCount: this.ctx.storage.sql
        .exec<{ total: number }>(
          "SELECT COUNT(*) AS total FROM flarelobby_matchmaking_tickets",
        )
        .one().total,
    });
  }

  /** 結果登録・再送の受付期間が終了した履歴だけを運用側から削除します。 */
  public async pruneHistory(beforeMs: number): Promise<number> {
    if (
      !Number.isSafeInteger(beforeMs) ||
      beforeMs < 0 ||
      beforeMs > Date.now()
    )
      throw new FlareLobbyError("INVALID_PAYLOAD");
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const tickets = sql
        .exec<{ id: string; candidateId: string | null }>(
          `SELECT ticket_id AS id,json_extract(reserved_candidate_json,'$.id') AS candidateId
        FROM flarelobby_matchmaking_tickets WHERE COALESCE(matched_at,cancelled_at,expired_at) < ?
          AND status IN ('matched','cancelled','expired')
          AND ticket_id NOT IN (SELECT ticket_id FROM flarelobby_queue_releases)
        ORDER BY COALESCE(matched_at,cancelled_at,expired_at) LIMIT 64`,
          new Date(beforeMs).toISOString(),
        )
        .toArray();
      for (const { id, candidateId } of tickets) {
        sql.exec(
          "DELETE FROM flarelobby_matchmaking_events WHERE ticket_id=?",
          id,
        );
        sql.exec(
          `DELETE FROM flarelobby_matchmaking_processed_commands WHERE json_valid(result_json) AND json_extract(result_json,'$.id')=?`,
          id,
        );
        if (candidateId !== null)
          sql.exec(
            `DELETE FROM flarelobby_matchmaking_match_intents WHERE candidate_id=? AND status IN ('matched','failed')`,
            candidateId,
          );
        sql.exec(
          "DELETE FROM flarelobby_matchmaking_tickets WHERE ticket_id=?",
          id,
        );
      }
      return tickets.length;
    });
  }

  /** 待機チケットの候補と品質説明を返します。状態は変更しません。 */
  public async searchCandidates(
    options: MatchmakingSearchOptions = {},
  ): Promise<MatchmakingSearchResult> {
    const result = this.search.searchCandidatesAt(
      normalizeSearchNow(options?.now),
    );
    await this.search.synchronizeAlarm();
    return result;
  }

  /** 候補を決定論的に選び、選択済みチケットを原子的に `reserved` へ進めます。 */
  public async searchAndReserveCandidates(
    options: MatchmakingSearchOptions = {},
  ): Promise<MatchmakingSearchResult> {
    const result = this.search.searchAndReserveCandidatesAt(
      normalizeSearchNow(options?.now),
    );
    await this.settlement.processPendingMatches({
      ...(options?.now === undefined
        ? {}
        : { now: normalizeSearchNow(options.now) }),
      ...(options.observability === undefined
        ? {}
        : { observability: options.observability }),
    });
    return result;
  }

  /** `searchCandidates()` の意味を明示する別名です。 */
  public async findCandidates(
    options: MatchmakingSearchOptions = {},
  ): Promise<MatchmakingSearchResult> {
    return this.searchCandidates(options);
  }

  /** `searchAndReserveCandidates()` の意味を明示する別名です。 */
  public async findAndReserveCandidates(
    options: MatchmakingSearchOptions = {},
  ): Promise<MatchmakingSearchResult> {
    return this.searchAndReserveCandidates(options);
  }

  /** 成立意図を取得します。`matchId` または候補 ID を指定できます。 */
  public async getMatchIntent(
    matchIdOrCandidateId:
      | string
      | { readonly matchId?: string; readonly candidateId?: string },
  ): Promise<MatchmakingMatchIntent | null> {
    return this.settlement.getMatchIntent(matchIdOrCandidateId);
  }

  /** 未完了の成立意図を、Room 初期化とチケット確定まで進めます。 */
  public async processPendingMatches(
    options: MatchmakingMatchProcessingOptions = {},
  ): Promise<readonly MatchmakingMatchIntent[]> {
    return this.settlement.processPendingMatches(options);
  }

  /** `processPendingMatches()` の説明的な別名です。 */
  public async settleMatches(
    options: MatchmakingMatchProcessingOptions = {},
  ): Promise<readonly MatchmakingMatchIntent[]> {
    return this.processPendingMatches(options);
  }

  /** `processPendingMatches()` の説明的な別名です。 */
  public async processMatchmaking(
    options: MatchmakingMatchProcessingOptions = {},
  ): Promise<readonly MatchmakingMatchIntent[]> {
    return this.processPendingMatches(options);
  }

  /** マッチングチケットを作成し、待機状態へ遷移させます。 */
  public async createTicket(
    options: MatchmakingTicketCreationOptions,
  ): Promise<MatchmakingTicketRecord> {
    return this.queue.createTicket(options);
  }

  /** `createTicket()` の意味を明示する別名です。 */
  public async createMatchmakingTicket(
    options: MatchmakingTicketCreationOptions,
  ): Promise<MatchmakingTicketRecord> {
    return this.createTicket(options);
  }

  /** Ticket ID から SQLite の現在状態を復元します。 */
  public async getTicket(
    ticketIdOrOptions: string | { readonly ticketId: string },
  ): Promise<MatchmakingTicketRecord | null> {
    const ticketId = normalizeTicketId(
      typeof ticketIdOrOptions === "string"
        ? ticketIdOrOptions
        : ticketIdOrOptions?.ticketId,
    );
    return this.store.readTicket(ticketId);
  }

  /** `getTicket()` の意味を明示する別名です。 */
  public async getMatchmakingTicket(
    ticketIdOrOptions: string | { readonly ticketId: string },
  ): Promise<MatchmakingTicketRecord | null> {
    return this.getTicket(ticketIdOrOptions);
  }

  /** 認証済み主体自身の有効チケットを返します。 */
  public async getTicketForPrincipal(options: {
    readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  }): Promise<MatchmakingTicketRecord | null> {
    const principal = await this.store.requireGatewayPrincipal(options);
    const ticket = this.store.readActiveTicketByPlayer(principal.playerId);
    return ticket === undefined ? null : this.store.toTicket(ticket);
  }

  /** `getTicketForPrincipal()` の意味を明示する別名です。 */
  public async getActiveTicket(options: {
    readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  }): Promise<MatchmakingTicketRecord | null> {
    return this.getTicketForPrincipal(options);
  }

  /** 待機中チケットをキャンセルします。 */
  public async cancelTicket(
    options: MatchmakingTicketCancellationOptions,
  ): Promise<MatchmakingTicketRecord> {
    return this.queue.cancelTicket(options);
  }

  /** `cancelTicket()` の意味を明示する別名です。 */
  public async cancelMatchmakingTicket(
    options: MatchmakingTicketCancellationOptions,
  ): Promise<MatchmakingTicketRecord> {
    return this.cancelTicket(options);
  }

  /**
   * 2 件の待機チケットを候補として原子的に確保します。
   *
   * 候補探索はここでは行いません。呼び出し側が選んだ候補の両方が待機中の
   * 場合だけ、同じ入力ゲート内で両方を `reserved` へ進めます。
   */
  public async reserveCandidate(
    options: MatchmakingTicketReservationOptions,
  ): Promise<readonly [MatchmakingTicketRecord, MatchmakingTicketRecord]> {
    const pool = this.store.requirePool();
    const candidate = normalizeCandidate(options?.candidate, pool);
    const firstId = candidate.ticketIds[0];
    const secondId = candidate.ticketIds[1];
    const first = this.store.readTicketRow(firstId);
    const second = this.store.readTicketRow(secondId);

    if (first === undefined || second === undefined || firstId === secondId) {
      throw new FlareLobbyError("CONFLICT", {
        message: "候補に指定されたチケットが存在しません。",
      });
    }

    if (
      first.status === "reserved" &&
      second.status === "reserved" &&
      first.reservedCandidateJson !== null &&
      second.reservedCandidateJson !== null &&
      parseCandidate(first.reservedCandidateJson).id === candidate.id &&
      parseCandidate(second.reservedCandidateJson).id === candidate.id
    ) {
      await this.settlement.processPendingMatches(
        options.observability === undefined
          ? {}
          : { observability: options.observability },
      );
      const retriedFirst = this.store.readTicket(firstId);
      const retriedSecond = this.store.readTicket(secondId);

      if (retriedFirst === null || retriedSecond === null) {
        throw new FlareLobbyError("CONNECTION_FAILED");
      }

      return [retriedFirst, retriedSecond];
    }

    if (first.status !== "waiting" || second.status !== "waiting") {
      throw new FlareLobbyError("CONFLICT", {
        message: "待機中ではないチケットを候補として確保できません。",
      });
    }

    if (
      !this.store.commit((events) =>
        this.search.reserveCandidateRows(candidate, Date.now(), events),
      )
    ) {
      throw new FlareLobbyError("CONFLICT", {
        message: "待機中ではないチケットを候補として確保できません。",
      });
    }

    await this.settlement.processPendingMatches(
      options.observability === undefined
        ? {}
        : { observability: options.observability },
    );

    const reservedFirst = this.store.readTicket(firstId);
    const reservedSecond = this.store.readTicket(secondId);

    if (reservedFirst === null || reservedSecond === null) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    return [reservedFirst, reservedSecond];
  }

  /** `reserveCandidate()` の意味を明示する別名です。 */
  public async reserveTickets(
    options: MatchmakingTicketReservationOptions,
  ): Promise<readonly [MatchmakingTicketRecord, MatchmakingTicketRecord]> {
    return this.reserveCandidate(options);
  }

  /** 単一チケットを対象にした候補確保の別名です。候補の 1 件目を返します。 */
  public async reserveTicket(
    options: MatchmakingTicketReservationOptions,
  ): Promise<MatchmakingTicketRecord> {
    const tickets = await this.reserveCandidate(options);
    const ticketId = options.candidate.ticketIds[0];
    const ticket = tickets.find((candidate) => candidate.id === ticketId);

    if (ticket === undefined) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    return ticket;
  }

  /** 予約済みの候補へ、呼び出し側が生成した成立結果を適用します。 */
  public async matchCandidate(
    options: MatchmakingTicketMatchOptions,
  ): Promise<readonly [MatchmakingTicketRecord, MatchmakingTicketRecord]> {
    return this.settlement.matchCandidate(options);
  }

  /** `matchCandidate()` の意味を明示する別名です。 */
  public async matchTickets(
    options: MatchmakingTicketMatchOptions,
  ): Promise<readonly [MatchmakingTicketRecord, MatchmakingTicketRecord]> {
    return this.matchCandidate(options);
  }

  /** 期限到達済みの待機チケットを 1 件期限切れへ遷移させます。 */
  public async expireTicket(options: {
    readonly ticketId: string;
    readonly now?: number;
  }): Promise<MatchmakingTicketRecord> {
    return this.queue.expireTicket(options);
  }

  /** 期限到達済みの待機チケットをまとめて期限切れへ遷移させます。 */
  public async expireDueTickets(
    now = Date.now(),
  ): Promise<readonly MatchmakingTicketRecord[]> {
    return this.queue.expireDueTickets(now);
  }

  /** Alarm を確認するテスト・運用診断用 RPC です。 */
  public async getNextAlarm(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  /** チケット作成時の構成員だけが状態イベントを取得できます。 */
  public async getTicketEvents(
    options: MatchmakingTicketEventQueryOptions,
  ): Promise<readonly MatchmakingTicketEvent[]> {
    const principal = await this.store.requireGatewayPrincipal(options);
    const normalized = normalizeEventQuery(options);
    const ticket = this.store.readTicketRow(normalized.ticketId);

    if (ticket === undefined) {
      throw new FlareLobbyError("CONFLICT", {
        message: "存在しないマッチングチケットのイベントは取得できません。",
      });
    }

    if (!getTicketMemberIds(ticket).includes(principal.playerId)) {
      throw new FlareLobbyError("FORBIDDEN");
    }

    return this.store.readTicketEvents(
      normalized.ticketId,
      normalized.afterSequence,
    );
  }

  /** `getTicketEvents()` の意味を明示する別名です。 */
  public async listTicketEvents(
    options: MatchmakingTicketEventQueryOptions,
  ): Promise<readonly MatchmakingTicketEvent[]> {
    return this.getTicketEvents(options);
  }

  /** Alarm は期限、検索幅拡大、次回 Alarm を同じ Pool の整合性境界で処理します。 */
  public override async alarm(): Promise<void> {
    return this.queue.alarm();
  }

  /** チケット状態通知の WebSocket 接続口です。 */
  public override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parsedPath = parseTicketEventPath(url.pathname);

    if (parsedPath === null) {
      return new Response("Not Found", { status: 404 });
    }

    const token = readGatewayToken(request);

    if (token === null) {
      return createErrorResponse(new FlareLobbyError("UNAUTHENTICATED"));
    }

    const principal = await this.store.resolveGatewayPrincipal({ token });

    if (principal === null) {
      return createErrorResponse(new FlareLobbyError("UNAUTHENTICATED"));
    }

    const ticket = this.store.readTicketRow(parsedPath.ticketId);

    if (ticket === undefined) {
      return createErrorResponse(
        new FlareLobbyError("CONFLICT", {
          message: "存在しないマッチングチケットです。",
        }),
      );
    }

    if (!getTicketMemberIds(ticket).includes(principal.playerId)) {
      return createErrorResponse(new FlareLobbyError("FORBIDDEN"));
    }

    // parseAfterSequence() は不正値で throw するため、ここで 400 へ正規化する。
    let afterSequence: number;
    try {
      afterSequence = parseAfterSequence(url.searchParams.get("after"));
    } catch (error) {
      return createErrorResponse(
        error instanceof FlareLobbyError
          ? error
          : new FlareLobbyError("INVALID_PAYLOAD"),
      );
    }

    const events = this.store.readTicketEvents(
      parsedPath.ticketId,
      afterSequence,
    );
    const wantsWebSocket =
      request.headers.get("upgrade")?.toLowerCase() === "websocket";

    if (!wantsWebSocket) {
      const currentTicket = this.store.toTicket(ticket);
      return Response.json({ ticket: currentTicket, events });
    }

    if (!hasWebSocketProtocol(request)) {
      return createErrorResponse(new FlareLobbyError("INVALID_MESSAGE"));
    }

    const pair = new WebSocketPair();
    const tag = ticketEventTag(parsedPath.ticketId);
    this.ctx.acceptWebSocket(pair[1], [tag]);

    for (const event of events) {
      sendTicketEvent(pair[1], event);
    }

    return new Response(null, {
      status: 101,
      headers: {
        "Sec-WebSocket-Protocol": FLARE_LOBBY_WEBSOCKET_PROTOCOL,
      },
      webSocket: pair[0],
    });
  }

  /** WebSocket クライアントからの再同期要求を処理します。 */
  public override async webSocketMessage(
    webSocket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const ticketId = this.ctx
      .getTags(webSocket)
      .find((tag) => tag.startsWith("ticket:"))
      ?.slice("ticket:".length);

    if (ticketId === undefined) {
      return;
    }

    const afterSequence = parseAfterSequenceFromMessage(message);

    if (afterSequence === null) {
      webSocket.send(
        JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          kind: "failure",
          requestId: null,
          error: new FlareLobbyError("INVALID_MESSAGE").toJSON(),
        }),
      );
      return;
    }

    for (const event of this.store.readTicketEvents(ticketId, afterSequence)) {
      sendTicketEvent(webSocket, event);
    }
  }

  /** 型参照用 */
  public get [Symbol.toStringTag](): "IMatchPoolDurableObject" {
    return "IMatchPoolDurableObject";
  }
}

function parseAfterSequenceFromMessage(
  message: string | ArrayBuffer,
): number | null {
  let text: string;

  if (typeof message === "string") {
    text = message;
  } else {
    try {
      text = new TextDecoder().decode(message);
    } catch {
      return null;
    }
  }

  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) {
      return parseAfterSequence(parsed["afterSequence"]);
    }
    return parseAfterSequence(parsed);
  } catch {
    return null;
  }
}

function parseTicketEventPath(
  pathname: string,
): { readonly ticketId: string } | null {
  const segments = pathname.split("/").filter((segment) => segment.length > 0);
  const eventSegmentIndex = segments.findIndex(
    (segment) => segment === "events" || segment === "ws",
  );

  if (eventSegmentIndex <= 0) {
    return null;
  }

  try {
    return {
      ticketId: normalizeTicketId(
        decodeURIComponent(segments[eventSegmentIndex - 1]!),
      ),
    };
  } catch {
    return null;
  }
}
