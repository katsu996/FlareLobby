import { FlareLobbyError, isFlareLobbyErrorCode } from "@flarelobby/core";
import type {
  AnyFlareLobbyApp,
  FlareLobbyErrorCode,
  FlareLobbyApp,
  FlareLobbyErrorPayload,
  JsonValue,
  ProtocolEventType,
  Revision,
  RequestId,
  ServerEventEnvelope,
} from "@flarelobby/core";
import { createCustomRoomApi } from "./custom-room.js";
import type {
  CustomRoomClientApi,
  CustomRoomCreationOptions,
  CustomRoomJoinOptions,
  CustomRoomListPage,
  CustomRoomListQuery,
  HostRoom,
  PlayerRoom,
  RoomReconnectOptions,
  Room,
  SpectatorRoom,
} from "./custom-room.js";
import { createMatchmakingApi } from "./matchmaking.js";
import type {
  MatchmakingClientApi,
  MatchmakingJoinOptions,
  MatchmakingPoolReference,
  MatchmakingTicket,
  MatchmakingTicketRequestOptions,
} from "./matchmaking.js";
import { createPartyApi } from "./party.js";
import type {
  PartyClientApi,
  PartyCreationOptions,
  PartyJoinOptions,
  PartyRequestOptions,
  Party,
  RawJsonEventConnection,
} from "./party.js";
import { FlareLobbyWebSocketConnectionImpl } from "./connection/websocket.js";
import { RawJsonEventConnectionImpl } from "./connection/event-stream.js";
import { isNonEmptyString } from "./connection/socket.js";
import {
  normalizeTimeoutOption,
  normalizeTimeoutDefault,
  resolveTimeoutMs,
  throwIfAborted,
  openWithTimeout,
} from "./connection/timeout.js";

const DEFAULT_WEBSOCKET_PROTOCOL = "flarelobby.v1";
const AUTHENTICATION_PROTOCOL_PREFIX = "flarelobby.auth.";
/** 標準 fetch を差し替えるための関数契約です。 */
export type FetchImplementation = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

/** 標準 WebSocket を差し替えるためのコンストラクター契約です。 */
export type WebSocketConstructor = {
  new (url: string, protocols?: string | string[]): WebSocket;
};

/** WebSocket コンストラクターを関数として差し替える契約です。 */
export type WebSocketFactory = (
  url: string,
  protocols: readonly string[],
) => WebSocket;

/** HTTP 要求の共通オプションです。 */
export interface ClientRequestOptions {
  readonly method?: string;
  readonly headers?: HeadersInit;
  /** JSON として送信する本文です。 */
  readonly body?: JsonValue;
  readonly signal?: AbortSignal;
  /** 指定時、要求識別子を生成して Idempotency-Key へ付与します。 */
  readonly idempotent?: boolean;
  /** 再送時に同じ処理結果を参照するための要求識別子です。 */
  readonly requestId?: RequestId;
  /**
   * 要求全体の期限（ミリ秒）です。`undefined` は Client の既定値を継承し、
   * `null` は明示的な無期限です。正の有限数（上限 2,147,483,647）のみ有効です。
   */
  readonly timeoutMs?: number | null;
}

/** WebSocket 接続のオプションです。 */
export interface ClientWebSocketOptions {
  readonly signal?: AbortSignal;
  readonly protocols?: string | readonly string[];
  readonly knownEventTypes?: readonly ProtocolEventType[];
  /** 再開接続時に最後に適用した Room の版番号を指定します。 */
  readonly lastRevision?: Revision;
  /**
   * 接続確立までの期限（ミリ秒）です。`undefined` は Client の既定値を継承し、
   * `null` は明示的な無期限です。正の有限数（上限 2,147,483,647）のみ有効です。
   */
  readonly timeoutMs?: number | null;
}

/** WebSocket コマンドのオプションです。 */
export interface ClientCommandOptions {
  readonly signal?: AbortSignal;
  /** 再送時に同じ処理結果を参照するための要求識別子です。 */
  readonly requestId?: RequestId;
  /**
   * 応答待ちの期限（ミリ秒）です。`undefined` は Client の既定値を継承し、
   * `null` は明示的な無期限です。正の有限数（上限 2,147,483,647）のみ有効です。
   */
  readonly timeoutMs?: number | null;
}

/** クライアントの初期化設定です。 */
export interface FlareLobbyClientOptions<
  _TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  readonly endpoint: string | URL;
  readonly getAccessToken: () => string | Promise<string>;
  readonly fetch?: FetchImplementation;
  /** lower camel case の差し替え設定です。 */
  readonly webSocket?: WebSocketConstructor;
  /** ブラウザ標準の `WebSocket` と同じ名前で指定する別名です。 */
  readonly WebSocket?: WebSocketConstructor;
  readonly webSocketFactory?: WebSocketFactory;
  /** テストまたは再送制御用の要求識別子生成関数です。 */
  readonly requestIdFactory?: () => RequestId;
  /** Room の再接続に使う既定設定です。 */
  readonly reconnect?: RoomReconnectOptions;
  /**
   * HTTP 要求全体の既定の期限（ミリ秒）です。省略・`null` は無期限です。
   * 正の有限数（上限 2,147,483,647）のみ有効です。
   */
  readonly requestTimeoutMs?: number | null;
  /**
   * WebSocket 接続確立までの既定の期限（ミリ秒）です。省略・`null` は無期限です。
   * Raw JSON イベント接続にも適用されます。
   */
  readonly connectionTimeoutMs?: number | null;
  /**
   * WebSocket コマンド応答待ちの既定の期限（ミリ秒）です。省略・`null` は無期限です。
   */
  readonly commandTimeoutMs?: number | null;
}

/** WebSocket イベントを受け取るコールバックです。 */
export type ClientEventListener = (event: ServerEventEnvelope) => void;

/** 接続済み WebSocket の共通操作です。 */
export interface FlareLobbyWebSocketConnection<
  _TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  readonly closed: boolean;
  send<TResponse = JsonValue>(
    command: string,
    payload: JsonValue,
    options?: ClientCommandOptions,
  ): Promise<TResponse>;
  onEvent(listener: ClientEventListener): () => void;
  onClose(listener: (error: FlareLobbyError) => void): () => void;
  close(code?: number, reason?: string): void;
}

/** ブラウザ向け FlareLobby クライアントの公開契約です。 */
export interface FlareLobbyClient<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  readonly endpoint: string;
  readonly disposed: boolean;
  request<TResponse = JsonValue>(
    path: string | URL,
    options?: ClientRequestOptions,
  ): Promise<TResponse>;
  connect(
    path: string | URL,
    options?: ClientWebSocketOptions,
  ): Promise<FlareLobbyWebSocketConnection<TApp>>;
  /** `connect()` の説明的な別名です。 */
  connectWebSocket(
    path: string | URL,
    options?: ClientWebSocketOptions,
  ): Promise<FlareLobbyWebSocketConnection<TApp>>;
  createCustomRoom(
    options?: CustomRoomCreationOptions<TApp>,
  ): Promise<HostRoom<TApp>>;
  joinCustomRoom(code: string): Promise<PlayerRoom<TApp>>;
  joinCustomRoom(
    options: CustomRoomJoinOptions & { readonly role: "spectator" },
  ): Promise<SpectatorRoom<TApp>>;
  joinCustomRoom(
    options: CustomRoomJoinOptions & { readonly role?: "player" },
  ): Promise<PlayerRoom<TApp>>;
  joinCustomRoom(options: CustomRoomJoinOptions): Promise<Room<TApp>>;
  listCustomRooms(
    query?: CustomRoomListQuery,
  ): Promise<CustomRoomListPage<TApp>>;
  joinMatchmaking(
    pool: MatchmakingPoolReference,
    options?: MatchmakingJoinOptions,
  ): Promise<MatchmakingTicket<TApp>>;
  /** 成立待ち・成立済みのパーティーチケットを構成員として購読します。 */
  getMatchmakingTicket(
    poolId: string,
    ticketId: string,
    options?: MatchmakingTicketRequestOptions,
  ): Promise<MatchmakingTicket<TApp>>;
  findMatch(
    pool: MatchmakingPoolReference,
    options?: MatchmakingJoinOptions,
  ): Promise<import("./custom-room.js").PlayerRoom<TApp>>;
  getRating(
    pool: MatchmakingPoolReference,
    options?: MatchmakingTicketRequestOptions,
  ): Promise<import("@flarelobby/core").Rating>;
  dispose(): void;
  /** パーティーを作成し、作成者をリーダーとした接続済みハンドルを返します。 */
  createParty(options?: PartyCreationOptions): Promise<Party<TApp>>;
  /** 既存パーティーの状態を取得し、イベント購読を開始します。 */
  getParty(
    partyId: string,
    options?: PartyRequestOptions,
  ): Promise<Party<TApp>>;
  /**
   * 単一用途トークンでパーティーへ参加し、イベント購読を開始します。
   * トークンだけでは参加先を決められないため、招待元から受け取った
   * `partyId` を指定してください。
   */
  joinParty(
    invite: { readonly partyId: string; readonly token: string },
    options?: PartyJoinOptions,
  ): Promise<Party<TApp>>;
  /** `dispose()` の説明的な別名です。 */
  destroy(): void;
}

/** 認証、HTTP、WebSocket の共通基盤を初期化します。 */
export function createFlareLobbyClient<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
>(options: FlareLobbyClientOptions<TApp>): FlareLobbyClient<TApp> {
  return new FlareLobbyClientImpl(options);
}

class FlareLobbyClientImpl<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> implements FlareLobbyClient<TApp> {
  public readonly endpoint: string;

  private readonly endpointUrl: URL;
  private readonly getAccessToken: () => string | Promise<string>;
  private readonly fetchImplementation: FetchImplementation | undefined;
  private readonly webSocketConstructor: WebSocketConstructor | undefined;
  private readonly webSocketFactory: WebSocketFactory | undefined;
  private readonly requestIdFactory: () => RequestId;
  private readonly customRoomApi: CustomRoomClientApi<TApp>;
  private readonly matchmakingApi: MatchmakingClientApi<TApp>;
  private readonly partyApi: PartyClientApi<TApp>;
  private readonly connections = new Set<FlareLobbyWebSocketConnectionImpl>();
  private readonly eventStreamConnections =
    new Set<RawJsonEventConnectionImpl>();
  private readonly requestTimeoutMs: number | undefined;
  private readonly connectionTimeoutMs: number | undefined;
  private readonly commandTimeoutMs: number | undefined;
  private readonly disposeController = new AbortController();
  private disposedState = false;

  public constructor(options: FlareLobbyClientOptions<TApp>) {
    if (!isRecord(options) || typeof options.getAccessToken !== "function") {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "endpoint と getAccessToken を指定してください。",
      });
    }

    this.endpointUrl = normalizeEndpoint(options.endpoint);
    this.endpoint = this.endpointUrl.href;
    this.getAccessToken = options.getAccessToken;
    this.fetchImplementation = options.fetch;
    this.webSocketConstructor = options.webSocket ?? options.WebSocket;
    this.webSocketFactory = options.webSocketFactory;
    this.requestIdFactory = options.requestIdFactory ?? createRequestId;
    this.requestTimeoutMs = normalizeTimeoutDefault(options.requestTimeoutMs);
    this.connectionTimeoutMs = normalizeTimeoutDefault(
      options.connectionTimeoutMs,
    );
    this.commandTimeoutMs = normalizeTimeoutDefault(options.commandTimeoutMs);
    this.customRoomApi = createCustomRoomApi<TApp>({
      request: this.request.bind(this),
      connect: this.connect.bind(this),
      connectWithToken: (path, options, token) =>
        this.connectWithToken(path, options, token),
      ...(options.reconnect === undefined
        ? {}
        : { reconnectOptions: options.reconnect }),
    });
    this.matchmakingApi = createMatchmakingApi<TApp>({
      request: this.request.bind(this),
      connect: this.connect.bind(this),
      connectWithToken: (path, connectionOptions, token) =>
        this.connectWithToken(path, connectionOptions, token),
      requestIdFactory: this.requestIdFactory,
      ...(options.reconnect === undefined
        ? {}
        : { reconnectOptions: options.reconnect }),
    });
    this.partyApi = createPartyApi<TApp>({
      request: this.request.bind(this),
      connect: this.connect.bind(this),
      /* v8 ignore next -- パーティー通信はイベント接続のみを使うため、トークン付き接続の適合は呼ばれない予備です。 */
      connectWithToken: (path, connectionOptions, token) =>
        this.connectWithToken(path, connectionOptions, token),
      requestIdFactory: this.requestIdFactory,
      connectEvents: (path, connectionOptions) =>
        this.connectEventStream(path, connectionOptions),
      startQueue: (pool, queueOptions) =>
        this.matchmakingApi.joinMatchmaking(pool, queueOptions),
      ...(options.reconnect === undefined
        ? {}
        : { reconnectOptions: options.reconnect }),
    });
  }

  public get disposed(): boolean {
    return this.disposedState;
  }

  public async request<TResponse = JsonValue>(
    path: string | URL,
    options: ClientRequestOptions = {},
  ): Promise<TResponse> {
    this.assertActive();
    throwIfAborted(options.signal);
    const operationTimeout = normalizeTimeoutOption(options.timeoutMs);
    const timeoutMs = resolveTimeoutMs(operationTimeout, this.requestTimeoutMs);

    const requestId = this.resolveHttpRequestId(options);
    const url = resolveHttpUrl(this.endpointUrl, path);

    const headersBase = new Headers(options.headers);
    if (requestId !== undefined) {
      headersBase.set("Idempotency-Key", requestId);
    }

    let body: string | undefined;
    if (options.body !== undefined) {
      try {
        body = JSON.stringify(options.body);
      } catch {
        throw new FlareLobbyError("INVALID_PAYLOAD");
      }

      if (body === undefined) {
        throw new FlareLobbyError("INVALID_PAYLOAD");
      }

      headersBase.set("Content-Type", "application/json");
    }

    const fetchImplementation =
      this.fetchImplementation ?? getDefaultFetchImplementation();

    if (fetchImplementation === undefined) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    if (timeoutMs === undefined) {
      return this.requestWithoutTimeout<TResponse>(
        url,
        options,
        requestId,
        headersBase,
        body,
        fetchImplementation,
      );
    }

    return this.requestWithTimeout<TResponse>(
      url,
      options,
      requestId,
      headersBase,
      body,
      fetchImplementation,
      timeoutMs,
    );
  }

  private async requestWithoutTimeout<TResponse>(
    url: URL,
    options: ClientRequestOptions,
    requestId: RequestId | undefined,
    headersBase: Headers,
    body: string | undefined,
    fetchImplementation: FetchImplementation,
  ): Promise<TResponse> {
    const token = await this.readAccessToken();
    throwIfAborted(options.signal);

    const headers = new Headers(headersBase);
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("Accept", "application/json");

    let response: Response;
    try {
      response = await fetchImplementation(url, {
        method: options.method ?? "GET",
        headers,
        ...(body === undefined ? {} : { body }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      if (options.signal?.aborted || isAbortError(error)) {
        throw createErrorWithRequestId("CANCELLED", requestId);
      }

      throw createErrorWithRequestId("CONNECTION_FAILED", requestId);
    }

    if (!isResponseLike(response)) {
      throw createErrorWithRequestId("CONNECTION_FAILED", requestId);
    }

    const responseBody = await readResponseBody(response, requestId);

    if (!response.ok) {
      throw normalizeHttpError(response, responseBody, requestId);
    }

    if (!responseBody.ok) {
      throw responseBody.error;
    }

    return responseBody.value as TResponse;
  }

  private requestWithTimeout<TResponse>(
    url: URL,
    options: ClientRequestOptions,
    requestId: RequestId | undefined,
    headersBase: Headers,
    body: string | undefined,
    fetchImplementation: FetchImplementation,
    timeoutMs: number,
  ): Promise<TResponse> {
    const userSignal = options.signal;
    const disposeSignal = this.disposeController.signal;
    const fetchController = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    return new Promise<TResponse>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (userSignal !== undefined) {
          userSignal.removeEventListener("abort", onUserAbort);
        }
        disposeSignal.removeEventListener("abort", onDispose);
      };
      const doResolve = (value: TResponse): void => {
        /* v8 ignore next -- 確定時に待機解除するため、二重確定は起きない防御です。 */
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      };
      const doReject = (error: FlareLobbyError): void => {
        /* v8 ignore next -- 確定時に待機解除するため、二重確定は起きない防御です。 */
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        fetchController.abort();
        reject(error);
      };
      const onUserAbort = (): void => {
        doReject(createErrorWithRequestId("CANCELLED", requestId));
      };
      const onDispose = (): void => {
        doReject(createErrorWithRequestId("CANCELLED", requestId));
      };
      const onTimeout = (): void => {
        doReject(createErrorWithRequestId("TIMEOUT", requestId));
      };

      timer = setTimeout(onTimeout, timeoutMs);
      if (userSignal !== undefined) {
        userSignal.addEventListener("abort", onUserAbort, { once: true });
      }
      disposeSignal.addEventListener("abort", onDispose, { once: true });

      void (async (): Promise<void> => {
        try {
          const token = await this.readAccessToken();
          if (settled) {
            return;
          }

          const headers = new Headers(headersBase);
          headers.set("Authorization", `Bearer ${token}`);
          headers.set("Accept", "application/json");

          let response: Response;
          try {
            response = await fetchImplementation(url, {
              method: options.method ?? "GET",
              headers,
              ...(body === undefined ? {} : { body }),
              signal: fetchController.signal,
            });
          } catch (error) {
            if (settled) {
              return;
            }
            if (
              userSignal?.aborted === true ||
              disposeSignal.aborted ||
              this.disposedState
            ) {
              /* v8 ignore start -- 中止時は確定済みのため、未確定での到達は起きない防御です。 */
              doReject(createErrorWithRequestId("CANCELLED", requestId));
              return;
              /* v8 ignore stop */
            }
            if (isAbortError(error)) {
              // 内部 Abort は利用者中止・dispose・期限切れのいずれかが先行しています。
              // settled が false のまま残るのは競合時のみであり、期限切れを優先しません。
              doReject(createErrorWithRequestId("CANCELLED", requestId));
              return;
            }
            doReject(createErrorWithRequestId("CONNECTION_FAILED", requestId));
            return;
          }

          if (settled) {
            return;
          }
          if (!isResponseLike(response)) {
            doReject(createErrorWithRequestId("CONNECTION_FAILED", requestId));
            return;
          }

          const responseBody = await readResponseBody(response, requestId);
          if (settled) {
            return;
          }
          if (!response.ok) {
            doReject(normalizeHttpError(response, responseBody, requestId));
            return;
          }
          if (!responseBody.ok) {
            doReject(responseBody.error);
            return;
          }
          doResolve(responseBody.value as TResponse);
        } catch (error) {
          if (settled) {
            return;
          }
          if (error instanceof FlareLobbyError) {
            doReject(error);
            return;
          }
          /* v8 ignore next -- 上流は公開例外のみ送出するため、未知例外の正規化は起きない防御です。 */
          doReject(createErrorWithRequestId("CONNECTION_FAILED", requestId));
        }
      })();
    });
  }

  public async connect(
    path: string | URL,
    options: ClientWebSocketOptions = {},
  ): Promise<FlareLobbyWebSocketConnection<TApp>> {
    return this.connectWithToken(path, options);
  }

  private async connectWithToken(
    path: string | URL,
    options: ClientWebSocketOptions = {},
    token?: string,
  ): Promise<FlareLobbyWebSocketConnection<TApp>> {
    this.assertActive();
    throwIfAborted(options.signal);
    const operationTimeout = normalizeTimeoutOption(options.timeoutMs);
    const timeoutMs = resolveTimeoutMs(
      operationTimeout,
      this.connectionTimeoutMs,
    );

    const url = resolveWebSocketUrl(
      this.endpointUrl,
      path,
      options.lastRevision,
    );
    return this.openConnection(
      url,
      options,
      token,
      timeoutMs,
      this.connections,
      (socket, onClosed) =>
        new FlareLobbyWebSocketConnectionImpl(
          socket,
          this.requestIdFactory,
          options.knownEventTypes,
          onClosed,
          this.commandTimeoutMs,
        ),
    ) as Promise<FlareLobbyWebSocketConnection<TApp>>;
  }

  /** Party はプロトコル Envelope を使わず、1 メッセージごとに JSON を受け取ります。 */
  private async connectEventStream(
    path: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<RawJsonEventConnection> {
    this.assertActive();
    throwIfAborted(options.signal);
    return this.openConnection(
      resolveWebSocketUrl(this.endpointUrl, path),
      options,
      undefined,
      this.connectionTimeoutMs,
      this.eventStreamConnections,
      (socket, onClosed) => new RawJsonEventConnectionImpl(socket, onClosed),
    );
  }

  private openConnection<
    T extends FlareLobbyWebSocketConnectionImpl | RawJsonEventConnectionImpl,
  >(
    url: URL,
    options: ClientWebSocketOptions,
    token: string | undefined,
    timeoutMs: number | undefined,
    connections: Set<T>,
    create: (socket: WebSocket, onClosed: () => void) => T,
  ): Promise<T> {
    return openWithTimeout(
      timeoutMs,
      options.signal,
      this.disposeController.signal,
      async (pending) => {
        const authenticationToken = token ?? (await this.readAccessToken());
        pending.check();
        const protocols = createWebSocketProtocols(
          options.protocols,
          authenticationToken,
        );
        const socket = this.createWebSocket(url, protocols);
        try {
          pending.check();
        } catch (error) {
          socket.close();
          throw error;
        }
        const connection = create(socket, () => connections.delete(connection));
        connections.add(connection);
        pending.track(connection);
        await connection.waitForOpen(
          timeoutMs === undefined ? options.signal : undefined,
        );
        this.assertActive();
        return connection;
      },
    );
  }

  public connectWebSocket(
    path: string | URL,
    options: ClientWebSocketOptions = {},
  ): Promise<FlareLobbyWebSocketConnection<TApp>> {
    return this.connect(path, options);
  }

  public createCustomRoom(
    options: CustomRoomCreationOptions<TApp> = {},
  ): Promise<HostRoom<TApp>> {
    return this.customRoomApi.createCustomRoom(options);
  }

  public joinCustomRoom(code: string): Promise<PlayerRoom<TApp>>;
  public joinCustomRoom(
    options: CustomRoomJoinOptions & { readonly role: "spectator" },
  ): Promise<SpectatorRoom<TApp>>;
  public joinCustomRoom(
    options: CustomRoomJoinOptions & { readonly role?: "player" },
  ): Promise<PlayerRoom<TApp>>;
  public joinCustomRoom(options: CustomRoomJoinOptions): Promise<Room<TApp>>;
  public joinCustomRoom(
    codeOrOptions: string | CustomRoomJoinOptions,
  ): Promise<Room<TApp>> {
    return this.customRoomApi.joinCustomRoom(codeOrOptions);
  }

  public listCustomRooms(
    query: CustomRoomListQuery = {},
  ): Promise<CustomRoomListPage<TApp>> {
    return this.customRoomApi.listCustomRooms(query);
  }

  public joinMatchmaking(
    pool: MatchmakingPoolReference,
    options: MatchmakingJoinOptions = {},
  ): Promise<MatchmakingTicket<TApp>> {
    return this.matchmakingApi.joinMatchmaking(pool, options);
  }

  public getMatchmakingTicket(
    poolId: string,
    ticketId: string,
    options?: MatchmakingTicketRequestOptions,
  ) {
    return this.matchmakingApi.getMatchmakingTicket(poolId, ticketId, options);
  }

  public findMatch(
    pool: MatchmakingPoolReference,
    options: MatchmakingJoinOptions = {},
  ): Promise<import("./custom-room.js").PlayerRoom<TApp>> {
    return this.matchmakingApi.findMatch(pool, options);
  }

  public getRating(
    pool: MatchmakingPoolReference,
    options: MatchmakingTicketRequestOptions = {},
  ): Promise<import("@flarelobby/core").Rating> {
    return this.matchmakingApi.getRating(pool, options);
  }

  public createParty(options: PartyCreationOptions = {}): Promise<Party<TApp>> {
    return this.partyApi.createParty(options);
  }

  public getParty(
    partyId: string,
    options: PartyRequestOptions = {},
  ): Promise<Party<TApp>> {
    return this.partyApi.getParty(partyId, options);
  }

  public joinParty(
    invite: { readonly partyId: string; readonly token: string },
    options: PartyJoinOptions = {},
  ): Promise<Party<TApp>> {
    return this.partyApi.joinParty(invite, options);
  }

  public dispose(): void {
    if (this.disposedState) {
      return;
    }

    this.disposedState = true;
    try {
      this.disposeController.abort();
    } catch {
      // Abort の失敗は公開しません。
    }
    this.matchmakingApi.dispose();
    this.partyApi.dispose();
    for (const connection of this.eventStreamConnections) {
      connection.close(1000, "client disposed");
    }
    this.eventStreamConnections.clear();
    for (const connection of this.connections) {
      connection.close(1000, "client disposed");
    }
    this.connections.clear();
  }

  public destroy(): void {
    this.dispose();
  }

  private assertActive(): void {
    if (this.disposedState) {
      throw new FlareLobbyError("CANCELLED");
    }
  }

  private resolveHttpRequestId(
    options: ClientRequestOptions,
  ): RequestId | undefined {
    const requestId =
      options.requestId ??
      (options.idempotent === true ? this.createRequestId() : undefined);

    if (requestId !== undefined && !isNonEmptyString(requestId)) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "requestId は空でない文字列で指定してください。",
      });
    }

    return requestId;
  }

  private createRequestId(): RequestId {
    try {
      const requestId = this.requestIdFactory();
      if (!isNonEmptyString(requestId)) {
        throw new Error("invalid request id");
      }
      return requestId;
    } catch {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }
  }

  private async readAccessToken(): Promise<string> {
    try {
      const token = await this.getAccessToken();
      if (!isNonEmptyString(token)) {
        throw new Error("empty token");
      }
      return token;
    } catch {
      // 認証 Hook の内部例外と token の値を公開しません。
      throw new FlareLobbyError("UNAUTHENTICATED");
    }
  }

  private createWebSocket(url: URL, protocols: readonly string[]): WebSocket {
    try {
      if (this.webSocketFactory !== undefined) {
        return this.webSocketFactory(url.href, protocols);
      }

      const constructor =
        this.webSocketConstructor ?? getDefaultWebSocketConstructor();

      if (constructor === undefined) {
        throw new Error("WebSocket is unavailable");
      }

      return new constructor(url.href, [...protocols]);
    } catch {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }
  }
}

function normalizeEndpoint(endpoint: string | URL): URL {
  try {
    const url = new URL(endpoint.toString());
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("unsupported endpoint protocol");
    }

    if (url.username !== "" || url.password !== "") {
      throw new Error("endpoint credentials are not allowed");
    }

    url.hash = "";
    if (!url.pathname.endsWith("/")) {
      url.pathname += "/";
    }
    return url;
  } catch {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "endpoint は http または https の URL で指定してください。",
    });
  }
}

function resolveHttpUrl(endpoint: URL, path: string | URL): URL {
  let url: URL;
  try {
    url = new URL(path.toString(), endpoint);
  } catch {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !isSameEndpoint(url, endpoint)
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "接続先と同じ HTTP エンドポイントを指定してください。",
    });
  }

  return url;
}

function resolveWebSocketUrl(
  endpoint: URL,
  path: string | URL,
  lastRevision?: Revision,
): URL {
  let url: URL;
  try {
    url = new URL(path.toString(), endpoint);
  } catch {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  if (url.protocol === "http:") {
    url.protocol = "ws:";
  } else if (url.protocol === "https:") {
    url.protocol = "wss:";
  }

  if (
    (url.protocol !== "ws:" && url.protocol !== "wss:") ||
    !isSameEndpoint(url, endpoint)
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "接続先と同じ WebSocket エンドポイントを指定してください。",
    });
  }

  if (
    lastRevision !== undefined &&
    (!Number.isSafeInteger(lastRevision) || lastRevision < 0)
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "lastRevision は 0 以上の安全な整数で指定してください。",
    });
  }

  if (lastRevision !== undefined) {
    url.searchParams.set("lastRevision", String(lastRevision));
  }

  return url;
}

const COMPATIBLE_PROTOCOLS: Readonly<Record<string, "http:" | "https:">> = {
  "http:": "http:",
  "ws:": "http:",
  "https:": "https:",
  "wss:": "https:",
};

function isSameEndpoint(first: URL, second: URL): boolean {
  // http と ws、https と wss は同じ通信経路として比較します。
  const firstProtocol = COMPATIBLE_PROTOCOLS[first.protocol];
  return (
    firstProtocol !== undefined &&
    firstProtocol === COMPATIBLE_PROTOCOLS[second.protocol] &&
    first.hostname === second.hostname &&
    effectivePort(first) === effectivePort(second)
  );
}

function effectivePort(url: URL): string {
  if (url.port !== "") {
    return url.port;
  }

  return url.protocol === "http:" || url.protocol === "ws:" ? "80" : "443";
}

function createWebSocketProtocols(
  protocols: string | readonly string[] | undefined,
  token: string,
): readonly string[] {
  const requested =
    protocols === undefined
      ? []
      : typeof protocols === "string"
        ? [protocols]
        : [...protocols];

  if (requested.some((protocol) => !isNonEmptyString(protocol))) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "WebSocket の protocol は空でない文字列で指定してください。",
    });
  }

  const encodedToken = encodeBase64Url(token);
  return [
    ...new Set([
      DEFAULT_WEBSOCKET_PROTOCOL,
      ...requested,
      `${AUTHENTICATION_PROTOCOL_PREFIX}${encodedToken}`,
    ]),
  ];
}

function encodeBase64Url(value: string): string {
  try {
    const bytes = new TextEncoder().encode(value);
    let binary = "";
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }

    return globalThis
      .btoa(binary)
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/u, "");
  } catch {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
}

function getDefaultFetchImplementation(): FetchImplementation | undefined {
  return typeof globalThis.fetch === "function"
    ? globalThis.fetch.bind(globalThis)
    : undefined;
}

function getDefaultWebSocketConstructor(): WebSocketConstructor | undefined {
  return typeof globalThis.WebSocket === "function"
    ? (globalThis.WebSocket as WebSocketConstructor)
    : undefined;
}

async function readResponseBody(
  response: Response,
  requestId: RequestId | undefined,
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: FlareLobbyError }
> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    return {
      ok: false,
      error: createErrorWithRequestId("CONNECTION_FAILED", requestId),
    };
  }

  if (text.trim() === "") {
    return { ok: true, value: null };
  }

  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      error: createErrorWithRequestId("INVALID_MESSAGE", requestId),
    };
  }
}

function normalizeHttpError(
  response: Response,
  body:
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: FlareLobbyError },
  requestId: RequestId | undefined,
  now: number = Date.now(),
): FlareLobbyError {
  const httpStatus = response.status;
  const retryAfterSeconds = parseRetryAfterSeconds(
    readRetryAfterHeader(response),
    now,
  );
  const httpContext =
    retryAfterSeconds === undefined
      ? { httpStatus }
      : { httpStatus, retryAfterSeconds };

  if (!body.ok) {
    return withHttpMetadata(body.error, httpContext);
  }

  const payload = readErrorPayload(body.value);
  if (payload !== null) {
    return new FlareLobbyError(payload.code, {
      message: payload.message,
      ...(requestId === undefined ? {} : { requestId }),
      ...httpContext,
    });
  }

  switch (httpStatus) {
    case 400:
    case 422:
      return new FlareLobbyError("INVALID_PAYLOAD", {
        ...(requestId === undefined ? {} : { requestId }),
        ...httpContext,
      });
    case 401:
      return new FlareLobbyError("UNAUTHENTICATED", {
        ...(requestId === undefined ? {} : { requestId }),
        ...httpContext,
      });
    case 403:
      return new FlareLobbyError("FORBIDDEN", {
        ...(requestId === undefined ? {} : { requestId }),
        ...httpContext,
      });
    case 409:
      return new FlareLobbyError("CONFLICT", {
        ...(requestId === undefined ? {} : { requestId }),
        ...httpContext,
      });
    default:
      return new FlareLobbyError("CONNECTION_FAILED", {
        ...(requestId === undefined ? {} : { requestId }),
        ...httpContext,
      });
  }
}

/**
 * `Retry-After` 応答ヘッダーを安全に読み取ります。
 *
 * `fetch` 差し替えの簡易モックなど `headers` を持たない応答では
 * 欠落として扱い、例外を公開しません。
 */
function readRetryAfterHeader(response: Response): string | null {
  try {
    return response.headers?.get("Retry-After") ?? null;
  } catch {
    // ヘッダー読み取りの失敗は欠落として扱います。
    return null;
  }
}

/**
 * `Retry-After` の値を再試行までの秒数へ解釈します。
 *
 * 前後空白を除去し、非負の整数秒または有効な HTTP 日時だけを受け付けます。
 * 負数、小数、非数値、不正日時、極端に大きい値は無視して `undefined` を返します。
 * ヘッダー欠落を `0` 秒とは解釈しません。
 */
function parseRetryAfterSeconds(
  value: string | null | undefined,
  now: number = Date.now(),
): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();

  if (trimmed === "") {
    return undefined;
  }

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);

    if (!Number.isSafeInteger(seconds)) {
      return undefined;
    }

    return seconds;
  }

  const retryAt = parseHttpDate(trimmed);

  if (retryAt === null) {
    return undefined;
  }

  return Math.max(0, Math.ceil((retryAt - now) / 1000));
}

/**
 * HTTP 日時だけを解釈します。
 *
 * `Date.parse` が受け付ける任意の文字列を採用せず、IMF-fixdate・RFC 850・
 * asctime の形式で `GMT` を含む値だけを対象にします。不正な日時は `null` です。
 */
function parseHttpDate(value: string): number | null {
  const isHttpDate =
    /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
      value,
    ) ||
    /^[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT$/.test(value) ||
    /^[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/.test(value);

  if (!isHttpDate) {
    return null;
  }

  const parsed = Date.parse(value);

  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * 既存のエラー情報（`code`・`message`・`requestId`）を保持したまま
 * HTTP メタデータを付与します。
 */
function withHttpMetadata(
  error: FlareLobbyError,
  httpContext: {
    readonly httpStatus: number;
    readonly retryAfterSeconds?: number;
  },
): FlareLobbyError {
  return new FlareLobbyError(error.code, {
    message: error.message,
    ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
    ...httpContext,
  });
}

function readErrorPayload(value: unknown): FlareLobbyErrorPayload | null {
  if (!isRecord(value)) {
    return null;
  }

  const nestedError = value["error"];
  const candidate = isRecord(nestedError) ? nestedError : value;
  const code = candidate["code"];
  const message = candidate["message"];

  return isFlareLobbyErrorCode(code) && isNonEmptyString(message)
    ? { code, message }
    : null;
}

function isResponseLike(value: unknown): value is Response {
  return (
    isRecord(value) &&
    typeof value["ok"] === "boolean" &&
    typeof value["status"] === "number" &&
    typeof value["text"] === "function"
  );
}

function isAbortError(error: unknown): boolean {
  return isRecord(error) && error["name"] === "AbortError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

let fallbackRequestSequence = 0;

function createRequestId(): RequestId {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }

  fallbackRequestSequence += 1;
  return `request-${Date.now().toString(36)}-${fallbackRequestSequence.toString(36)}`;
}

function createErrorWithRequestId(
  code: FlareLobbyErrorCode,
  requestId: RequestId | undefined,
): FlareLobbyError {
  return requestId === undefined
    ? new FlareLobbyError(code)
    : new FlareLobbyError(code, { requestId });
}
