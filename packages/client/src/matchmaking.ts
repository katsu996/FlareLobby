import {
  MatchmakingTicketImpl,
  isTerminalStatus,
  createTicketPath,
  createPoolPath,
} from "./matchmaking-ticket.js";
import {
  compactJsonObject,
  isRecord,
  isNonEmptyString,
  deepFreeze,
  requestSignalOptions,
  createRequestId,
  type JoinTransport,
} from "./internal.js";
import {
  isFiniteNonNegativeNumber,
  parseTicketEnvelope,
} from "./ticket-response.js";
import { throwIfAborted } from "./connection/timeout.js";
import {
  normalizeClientError,
  normalizeRoomReconnectOptions,
} from "./connection/reconnect.js";
import { FlareLobbyError } from "@flarelobby/core";
import type {
  AnyFlareLobbyApp,
  FlareLobbyApp,
  JsonObject,
  JsonValue,
  MatchmakingPool,
  MatchmakingTicket as CoreMatchmakingTicket,
  MatchmakingTicketStatus,
  Rating,
  RequestId,
  Timestamp,
} from "@flarelobby/core";

import {
  type CustomRoomTransport,
  type PlayerRoom,
  type RoomReconnectOptions,
} from "./custom-room.js";

/** `joinMatchmaking()` と `findMatch()` で指定できる Pool の参照です。 */
export type MatchmakingPoolReference = MatchmakingPool | string;

/** マッチング参加時の公開オプションです。 */
export interface MatchmakingJoinOptions {
  readonly requestId?: RequestId;
  /** @deprecated Gateway は指定値にかかわらずサーバー側のレーティングを使用します。 */
  readonly rating?: number | Pick<Rating, "value">;
  readonly region?: string;
  readonly inputMethod?: string;
  /** `inputMethod` の説明的な別名です。 */
  readonly inputMode?: string;
  readonly searchAttributes?: JsonObject;
  readonly expiresAt?: number | Timestamp;
  readonly ttlMs?: number;
  /**
   * パーティー単位のチケットを作成する場合のパーティー ID です。
   * 指定時はリーダーだけが作成でき、構成員は凍結されます。
   */
  readonly partyId?: string;
  readonly signal?: AbortSignal;
  readonly reconnect?: RoomReconnectOptions;
}

/** マッチングチケットを再取得するときのオプションです。 */
export interface MatchmakingTicketRequestOptions {
  readonly signal?: AbortSignal;
}

/** チケット取消時の公開オプションです。 */
export interface MatchmakingTicketCancelOptions extends MatchmakingTicketRequestOptions {
  readonly requestId?: RequestId;
}

/** `waitForMatch()` の公開オプションです。 */
export interface MatchmakingWaitForMatchOptions extends MatchmakingTicketRequestOptions {}

/** Client SDK が公開する、サーバー保存値を含むチケット状態です。 */
export type MatchmakingTicketSnapshot<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> = CoreMatchmakingTicket<TApp> & {
  /** チケット作成時に保存したリージョンです。 */
  readonly region: string;
  /** チケット作成時に保存した入力方式です。 */
  readonly inputMethod: string;
  readonly searchAttributes: JsonObject;
  readonly expiresAt: Timestamp;
};

/** 成立済みチケットが保持する対戦結果です。 */
export type MatchmakingResult<TApp extends AnyFlareLobbyApp = FlareLobbyApp> =
  Extract<
    MatchmakingTicketSnapshot<TApp>,
    { readonly status: "matched" }
  > extends {
    readonly result: infer TResult;
  }
    ? TResult
    : never;

/** 進捗イベントで通知する現在値です。 */
export interface MatchmakingProgress<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  readonly ticket: MatchmakingTicketSnapshot<TApp>;
  readonly waitingCount: number;
  readonly activeCount: number;
  readonly waitingTimeMs: number;
  /** 現在のレーティング検索幅です。 */
  readonly searchWidth: number;
  /** `searchWidth` の説明的な別名です。 */
  readonly searchRange: number;
  readonly sequence: number;
  readonly occurredAt: Timestamp;
}

/** 進捗イベントの購読者です。 */
export type MatchmakingProgressListener<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> = (progress: MatchmakingProgress<TApp>) => void;

/** チケットのイベント接続状態です。 */
export type MatchmakingTicketConnectionStatus =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected";

/** チケット接続状態の購読者です。 */
export type MatchmakingTicketConnectionStatusListener = (
  status: MatchmakingTicketConnectionStatus,
) => void;

/**
 * マッチング待機を表す Client SDK のチケットハンドルです。
 *
 * `snapshot` はサーバーから確認できた最新状態であり、`status`、待機時間、
 * 検索幅はそのスナップショットから計算した読み取り専用のショートカットです。
 */
export interface MatchmakingTicket<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  readonly id: string;
  readonly pool: MatchmakingPool;
  readonly status: MatchmakingTicketStatus;
  readonly state: MatchmakingTicketStatus;
  readonly snapshot: MatchmakingTicketSnapshot<TApp>;
  readonly ticket: MatchmakingTicketSnapshot<TApp>;
  readonly waitingTimeMs: number;
  readonly searchWidth: number;
  readonly searchRange: number;
  readonly connectionStatus: MatchmakingTicketConnectionStatus;
  readonly result: MatchmakingResult<TApp> | undefined;
  /** 待機をキャンセルせず、このハンドルの購読と通信を解放します。 */
  dispose(): void;
  readonly disposed: boolean;
  on(
    eventName: "progress",
    listener: MatchmakingProgressListener<TApp>,
  ): () => void;
  onStatusChange(
    listener: MatchmakingTicketConnectionStatusListener,
  ): () => void;
  refresh(
    options?: MatchmakingTicketRequestOptions,
  ): Promise<MatchmakingTicketSnapshot<TApp>>;
  cancel(
    options?: MatchmakingTicketCancelOptions,
  ): Promise<MatchmakingTicketSnapshot<TApp>>;
  waitForMatch(
    options?: MatchmakingWaitForMatchOptions,
  ): Promise<PlayerRoom<TApp>>;
}

export interface MatchmakingClientApi<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  joinMatchmaking(
    pool: MatchmakingPoolReference,
    options?: MatchmakingJoinOptions,
  ): Promise<MatchmakingTicket<TApp>>;
  getMatchmakingTicket(
    poolId: string,
    ticketId: string,
    options?: MatchmakingTicketRequestOptions,
  ): Promise<MatchmakingTicket<TApp>>;
  findMatch(
    pool: MatchmakingPoolReference,
    options?: MatchmakingJoinOptions,
  ): Promise<PlayerRoom<TApp>>;
  getRating(
    pool: MatchmakingPoolReference,
    options?: MatchmakingTicketRequestOptions,
  ): Promise<Rating>;
  dispose(): void;
}

export interface MatchmakingTransport<TApp extends AnyFlareLobbyApp>
  extends CustomRoomTransport<TApp>, JoinTransport {}

interface PendingMatchmakingOperation {
  readonly reject: (error: FlareLobbyError) => void;
}

/** クライアント本体からマッチング API を組み立てます。 */
export function createMatchmakingApi<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
>(transport: MatchmakingTransport<TApp>): MatchmakingClientApi<TApp> {
  const tickets = new Set<MatchmakingTicketImpl<TApp>>();
  const pendingOperations = new Set<PendingMatchmakingOperation>();
  let disposed = false;

  const registerTicket = (ticket: MatchmakingTicketImpl<TApp>): boolean => {
    if (disposed) {
      ticket.dispose();
      return false;
    }

    if (!isTerminalStatus(ticket.status)) tickets.add(ticket);
    // 成立後に遅れて waitForMatch が呼ばれた場合も、開通までは破棄対象に戻す。
    ticket.onRoomStart = () => {
      if (disposed) throw new FlareLobbyError("CANCELLED");
      tickets.add(ticket);
    };
    ticket.onTerminal = (): void => {
      tickets.delete(ticket);
    };
    return true;
  };

  const trackTicket = (
    start: () => Promise<MatchmakingTicketImpl<TApp>>,
  ): Promise<MatchmakingTicketImpl<TApp>> => {
    if (disposed) {
      return Promise.reject(new FlareLobbyError("CANCELLED"));
    }

    let rejectDisposed!: (error: FlareLobbyError) => void;
    const disposedPromise = new Promise<MatchmakingTicketImpl<TApp>>(
      (_resolve, reject) => {
        rejectDisposed = (error): void => reject(error);
      },
    );
    const operation: PendingMatchmakingOperation = {
      reject: rejectDisposed,
    };
    pendingOperations.add(operation);

    return Promise.race([start(), disposedPromise]).finally(() => {
      pendingOperations.delete(operation);
    });
  };

  const joinTicket = (
    pool: MatchmakingPoolReference,
    options: MatchmakingJoinOptions,
  ) =>
    trackTicket(() =>
      joinMatchmaking<TApp>(transport, pool, options, registerTicket),
    );

  return {
    joinMatchmaking: async (pool, options = {}) => {
      const ticket = await joinTicket(pool, options);
      if (disposed) {
        /* v8 ignore start -- 解決と破棄が同タスクで直列化されるため、解決直後の破棄は起きない防御です。 */
        ticket.dispose();
        throw new FlareLobbyError("CANCELLED");
        /* v8 ignore stop */
      }

      return ticket;
    },
    getMatchmakingTicket: (poolId, ticketId, options = {}) =>
      trackTicket(async () => {
        if (!isNonEmptyString(poolId) || !isNonEmptyString(ticketId))
          throw new FlareLobbyError("INVALID_PAYLOAD");
        const raw = await transport.request<unknown>(
          createTicketPath(poolId, ticketId),
          requestSignalOptions(options.signal),
        );
        const parsed = parseTicketEnvelope<TApp>(raw);
        if (parsed.ticket.id !== ticketId || parsed.ticket.pool.id !== poolId)
          throw new FlareLobbyError("INVALID_MESSAGE");
        const ticket = new MatchmakingTicketImpl(
          transport,
          parsed.ticket,
          poolId,
          parsed.connection,
          normalizeRoomReconnectOptions(transport.reconnectOptions),
        );
        if (!registerTicket(ticket)) throw new FlareLobbyError("CANCELLED");
        try {
          await ticket.start(options.signal);
          throwIfAborted(options.signal);
          return ticket;
        } catch (error) {
          ticket.dispose();
          throw normalizeClientError(error);
        }
      }),
    findMatch: async (pool, options = {}) => {
      const ticket = await joinTicket(pool, options);
      if (disposed) {
        /* v8 ignore start -- 解決と破棄が同タスクで直列化されるため、解決直後の破棄は起きない防御です。 */
        ticket.dispose();
        throw new FlareLobbyError("CANCELLED");
        /* v8 ignore stop */
      }

      try {
        return await ticket.waitForMatch(requestSignalOptions(options.signal));
      } finally {
        ticket.dispose();
      }
    },
    getRating: (pool, options = {}) => {
      if (disposed) {
        return Promise.reject(new FlareLobbyError("CANCELLED"));
      }

      return getRating(transport, pool, options);
    },
    dispose: () => {
      /* v8 ignore next -- クライアント終了は一度だけ配送されるため、二重終了は起きない防御です。 */
      if (disposed) {
        return;
      }

      disposed = true;
      for (const operation of pendingOperations) {
        operation.reject(new FlareLobbyError("CANCELLED"));
      }
      pendingOperations.clear();

      for (const ticket of tickets) {
        ticket.dispose();
      }
      tickets.clear();
    },
  };
}

async function joinMatchmaking<TApp extends AnyFlareLobbyApp>(
  transport: MatchmakingTransport<TApp>,
  poolReference: MatchmakingPoolReference,
  options: MatchmakingJoinOptions,
  onTicketCreated: (ticket: MatchmakingTicketImpl<TApp>) => boolean,
): Promise<MatchmakingTicketImpl<TApp>> {
  throwIfAborted(options.signal);
  const pool = normalizePoolReference(poolReference);
  const poolId = typeof pool === "string" ? pool : pool.id;
  const requestId =
    options.requestId ?? createRequestId(transport.requestIdFactory);
  const path = createPoolPath(poolId, "/tickets");
  const body = compactJsonObject({
    requestId,
    pool: typeof pool === "string" ? undefined : (pool as unknown as JsonValue),
    rating: toJsonValue(options.rating),
    region: options.region,
    inputMethod: options.inputMethod,
    inputMode: options.inputMode,
    searchAttributes: options.searchAttributes,
    expiresAt: options.expiresAt,
    ttlMs: options.ttlMs,
    partyId: options.partyId,
  });

  const reconnect = normalizeRoomReconnectOptions(
    options.reconnect ?? transport.reconnectOptions,
  );
  const response = await transport.postJoin(
    path,
    body,
    requestId,
    options.signal,
  );

  const parsed = parseTicketEnvelope<TApp>(response);
  const ticket = new MatchmakingTicketImpl(
    transport,
    parsed.ticket,
    poolId,
    parsed.connection,
    reconnect,
  );

  try {
    if (!onTicketCreated(ticket)) {
      throw new FlareLobbyError("CANCELLED");
    }

    await ticket.start(options.signal);
    throwIfAborted(options.signal);
    return ticket;
  } catch (error) {
    if (options.signal?.aborted === true) {
      await ticket.cancel().catch(() => undefined);
      ticket.dispose();
      throw new FlareLobbyError("CANCELLED");
    }

    ticket.dispose();
    throw normalizeClientError(error);
  }
}

async function getRating<TApp extends AnyFlareLobbyApp>(
  transport: MatchmakingTransport<TApp>,
  poolReference: MatchmakingPoolReference,
  options: MatchmakingTicketRequestOptions,
): Promise<Rating> {
  const pool = normalizePoolReference(poolReference);
  const poolId = typeof pool === "string" ? pool : pool.id;
  const raw = await transport.request<unknown>(
    createPoolPath(poolId, "/rating"),
    requestSignalOptions(options.signal),
  );
  const value = isRecord(raw) && isRecord(raw["rating"]) ? raw["rating"] : raw;

  if (
    !isRecord(value) ||
    !isNonEmptyString(value["playerId"]) ||
    !isNonEmptyString(value["poolId"]) ||
    value["poolId"] !== poolId ||
    !isFiniteNonNegativeNumber(value["value"])
  ) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }

  return deepFreeze({
    playerId: value["playerId"],
    poolId: value["poolId"],
    value: value["value"],
  });
}

function normalizePoolReference(
  value: MatchmakingPoolReference,
): MatchmakingPool | string {
  if (typeof value === "string") {
    if (!isNonEmptyString(value)) {
      throw new FlareLobbyError("INVALID_PAYLOAD");
    }

    return value;
  }

  if (
    !isRecord(value) ||
    !isNonEmptyString(value["id"]) ||
    !isNonEmptyString(value["gameId"]) ||
    !isNonEmptyString(value["seasonId"]) ||
    !isNonEmptyString(value["mode"]) ||
    !isNonEmptyString(value["region"])
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return deepFreeze({
    id: value["id"],
    gameId: value["gameId"],
    seasonId: value["seasonId"],
    mode: value["mode"],
    region: value["region"],
  });
}

function toJsonValue(value: unknown): JsonValue | undefined {
  if (value === undefined) {
    return undefined;
  }
  return value as JsonValue;
}
