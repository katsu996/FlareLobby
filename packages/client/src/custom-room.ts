import {
  compactJsonObject,
  requestSignalOptions,
  requestOptions,
} from "./internal.js";
import {
  parseCreationResult,
  parseJoinResult,
  parseListPage,
} from "./room-response.js";
import { normalizeRoomReconnectOptions } from "./connection/reconnect.js";
import { FlareLobbyError } from "@flarelobby/core";
import type {
  AnyFlareLobbyApp,
  AppRoomMetadata,
  AppRoomSettings,
  FlareLobbyApp,
  GameMessageName,
  GameMessagePayload,
  JsonObject,
  JsonValue,
  ProtocolEventType,
  ReadonlyDeep,
  Revision,
  RequestId,
  RoomSnapshot,
  RoomStatus,
  RoomSummary,
  ServerEventEnvelope,
  Timestamp,
} from "@flarelobby/core";

import type {
  ClientCommandOptions,
  ClientRequestOptions,
  ClientWebSocketOptions,
  FlareLobbyWebSocketConnection,
} from "./client.js";

import { createRoomHandle } from "./room-handle.js";
/** Room WebSocket の接続状態です。 */
export type RoomConnectionStatus =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected";

/** Room の自動再接続に使う待機と試行回数の設定です。 */
export interface RoomReconnectOptions {
  /** 初回切断後に行う再接続の最大試行回数です。 */
  readonly maxAttempts?: number;
  /** 指数バックオフの初回待機時間（ミリ秒）です。 */
  readonly baseDelayMs?: number;
  /** 指数バックオフの最大待機時間（ミリ秒）です。 */
  readonly maxDelayMs?: number;
  /** 待機時間へ適用する揺らぎの割合です。0 から 1 で指定します。 */
  readonly jitterRatio?: number;
}

/** Room のスナップショット購読者です。 */
export type RoomSnapshotListener<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> = (snapshot: RoomSnapshot<TApp>) => void;

/** Room のシステムイベント購読者です。 */
export type RoomEventListener<
  TEvent extends ProtocolEventType = ProtocolEventType,
> = (event: ServerEventEnvelope<TEvent>) => void;

/** ゲーム固有メッセージの送信者情報です。 */
export interface RoomMessageSender {
  readonly participantId: string;
  readonly role: CustomRoomParticipantRole;
}

/** Room で受信したゲーム固有メッセージです。 */
export interface RoomGameMessage<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
  TName extends GameMessageName<TApp> = GameMessageName<TApp>,
> {
  readonly name: TName;
  readonly payload: GameMessagePayload<TApp, TName>;
  readonly sender?: RoomMessageSender;
  readonly revision: Revision;
}

/** ゲーム固有メッセージ購読者です。 */
export type RoomMessageListener<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
  TName extends GameMessageName<TApp> = GameMessageName<TApp>,
> = (message: RoomGameMessage<TApp, TName>) => void;

/** 接続状態購読者です。 */
export type RoomConnectionStatusListener = (
  status: RoomConnectionStatus,
) => void;

/** Room の状態とイベントを購読する公開契約です。 */
export interface RoomSubscriptionApi<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  readonly connectionStatus: RoomConnectionStatus;
  subscribe(listener: RoomSnapshotListener<TApp>): () => void;
  on<TEvent extends ProtocolEventType>(
    eventName: TEvent,
    listener: RoomEventListener<TEvent>,
  ): () => void;
  onMessage<TName extends GameMessageName<TApp>>(
    messageName: TName,
    listener: RoomMessageListener<TApp, TName>,
  ): () => void;
  onStatusChange(listener: RoomConnectionStatusListener): () => void;
}

/** カスタムルーム作成時に選択できる参加方式です。 */
export type CustomRoomJoinMethod = "public" | "invitation" | "password";

/** カスタムルーム参加者の役割です。 */
export type CustomRoomParticipantRole = "player" | "spectator";

/** Room ハンドルが利用者へ示す操作権限です。 */
export type RoomRole = "host" | "player" | "spectator";

/** カスタムルーム作成の公開オプションです。 */
export interface CustomRoomCreationOptions<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  readonly requestId?: RequestId;
  readonly name?: string;
  /** `name` の説明的な別名です。 */
  readonly title?: string;
  readonly visibility?: "public" | "unlisted";
  /** `visibility` の説明的な別名です。 */
  readonly listing?: "public" | "unlisted";
  readonly joinMethod?: CustomRoomJoinMethod | "open" | "invite";
  /** `joinMethod` の入力別名です。 */
  readonly joinMode?: CustomRoomJoinMethod | "open" | "invite";
  readonly maxPlayers?: number;
  readonly maxSpectators?: number;
  readonly password?: string;
  readonly settings?: AppRoomSettings<TApp>;
  readonly signal?: AbortSignal;
  readonly reconnect?: RoomReconnectOptions;
}

/** カスタムルーム参加の公開オプションです。 */
export interface CustomRoomJoinOptions {
  readonly requestId?: RequestId;
  readonly roomId?: string;
  readonly invitationCode?: string;
  /** 招待コードの短い別名です。 */
  readonly code?: string;
  readonly role?: CustomRoomParticipantRole;
  /** `role` の説明的な別名です。 */
  readonly participantType?: CustomRoomParticipantRole;
  readonly password?: string;
  readonly signal?: AbortSignal;
  readonly reconnect?: RoomReconnectOptions;
}

/** 公開ルーム一覧の検索条件です。 */
export interface CustomRoomListQuery {
  /** @deprecated 公開ルーム一覧は gameId で絞り込めません。 */
  readonly gameId?: string;
  /** @deprecated 公開ルーム一覧は seasonId で絞り込めません。 */
  readonly seasonId?: string;
  readonly mode?: string;
  readonly region?: string;
  readonly status?: RoomStatus | readonly RoomStatus[];
  /** 空き枠のある Room だけに絞り込みます。 */
  readonly available?: boolean;
  /** プレイヤー空き枠の最小数で絞り込みます。 */
  readonly availableSlots?: number;
  readonly limit?: number;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

/** 公開ルーム一覧で返す秘密情報を含まない要約です。 */
export interface CustomRoomSummary<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> extends Partial<RoomSummary> {
  readonly id: string;
  readonly kind: "custom";
  readonly visibility: "public";
  readonly state: RoomStatus;
  readonly playerCount: number;
  readonly maxPlayers: number;
  readonly settings?: ReadonlyDeep<AppRoomSettings<TApp>>;
  readonly metadata?: ReadonlyDeep<AppRoomMetadata<TApp>>;
}

/** 公開ルーム一覧のページです。 */
export interface CustomRoomListPage<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  readonly rooms: readonly CustomRoomSummary<TApp>[];
  readonly nextCursor: string | null;
}

/** Room の WebSocket 操作に共通するオプションです。 */
export interface RoomOperationOptions extends ClientCommandOptions {}

/** Room の退出に使うオプションです。 */
export interface RoomLeaveOptions {
  readonly requestId?: RequestId;
  readonly signal?: AbortSignal;
}

/** Room の開始・閉鎖時刻を指定するオプションです。 */
export interface RoomStateOperationOptions extends RoomOperationOptions {
  readonly at?: Timestamp;
}

/** 強制退出対象です。文字列は participantId として扱います。 */
export interface RoomKickTarget {
  readonly participantId?: string;
  readonly playerId?: string;
  readonly reason?: string;
}

/** プレイヤーとして利用できる Room 操作です。 */
export interface PlayerRoom<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> extends RoomSubscriptionApi<TApp> {
  readonly id: string;
  readonly participantId: string;
  readonly participantRole: "player";
  readonly role: "player" | "host";
  readonly closed: boolean;
  readonly snapshot: RoomSnapshot<TApp>;
  setReady(
    ready: boolean,
    options?: RoomOperationOptions,
  ): Promise<RoomSnapshot<TApp>>;
  selectTeam(
    teamId: string | null,
    options?: RoomOperationOptions,
  ): Promise<RoomSnapshot<TApp>>;
  send<TName extends GameMessageName<TApp>>(
    name: TName,
    payload: GameMessagePayload<TApp, TName>,
    options?: RoomOperationOptions,
  ): Promise<void>;
  leave(options?: RoomLeaveOptions): Promise<RoomSnapshot<TApp>>;
}

/** ホストとして利用できる Room 操作です。 */
export interface HostRoom<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> extends PlayerRoom<TApp> {
  readonly role: "host";
  updateSettings(
    settings: AppRoomSettings<TApp>,
    options?: RoomOperationOptions,
  ): Promise<RoomSnapshot<TApp>>;
  transferHost(
    targetParticipantId: string,
    options?: RoomOperationOptions,
  ): Promise<RoomSnapshot<TApp>>;
  kick(
    target: string | RoomKickTarget,
    options?: RoomOperationOptions,
  ): Promise<RoomSnapshot<TApp>>;
  startMatch(options?: RoomStateOperationOptions): Promise<RoomSnapshot<TApp>>;
  close(options?: RoomStateOperationOptions): Promise<RoomSnapshot<TApp>>;
}

/** 観戦者として利用できる Room 操作です。 */
export interface SpectatorRoom<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> extends RoomSubscriptionApi<TApp> {
  readonly id: string;
  readonly participantId: string;
  readonly participantRole: "spectator";
  readonly role: "spectator";
  readonly closed: boolean;
  readonly snapshot: RoomSnapshot<TApp>;
  leave(options?: RoomLeaveOptions): Promise<RoomSnapshot<TApp>>;
}

/** 役割に応じて利用できる Room ハンドルです。 */
export type Room<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
  TRole extends RoomRole = RoomRole,
> = TRole extends "host"
  ? HostRoom<TApp>
  : TRole extends "player"
    ? PlayerRoom<TApp>
    : TRole extends "spectator"
      ? SpectatorRoom<TApp>
      : HostRoom<TApp> | PlayerRoom<TApp> | SpectatorRoom<TApp>;

export interface CustomRoomTransport<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  request<TResponse = JsonValue>(
    path: string | URL,
    options?: ClientRequestOptions,
  ): Promise<TResponse>;
  connect(
    path: string | URL,
    options?: ClientWebSocketOptions,
  ): Promise<FlareLobbyWebSocketConnection<TApp>>;
  connectWithToken(
    path: string | URL,
    options: ClientWebSocketOptions | undefined,
    token: string,
  ): Promise<FlareLobbyWebSocketConnection<TApp>>;
  readonly reconnectOptions?: RoomReconnectOptions;
  readonly disposeSignal: AbortSignal;
}

export interface CustomRoomClientApi<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  createCustomRoom(
    options?: CustomRoomCreationOptions<TApp>,
  ): Promise<HostRoom<TApp>>;
  joinCustomRoom(
    codeOrOptions: string | CustomRoomJoinOptions,
  ): Promise<Room<TApp>>;
  listCustomRooms(
    query?: CustomRoomListQuery,
  ): Promise<CustomRoomListPage<TApp>>;
}

/** クライアント本体からカスタムルーム API を組み立てます。 */
export function createCustomRoomApi<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
>(transport: CustomRoomTransport<TApp>): CustomRoomClientApi<TApp> {
  return {
    createCustomRoom: (options = {}) =>
      createCustomRoom<TApp>(transport, options),
    joinCustomRoom: (codeOrOptions) =>
      joinCustomRoom<TApp>(transport, codeOrOptions),
    listCustomRooms: (query = {}) => listCustomRooms<TApp>(transport, query),
  };
}

async function createCustomRoom<TApp extends AnyFlareLobbyApp>(
  transport: CustomRoomTransport<TApp>,
  options: CustomRoomCreationOptions<TApp>,
): Promise<HostRoom<TApp>> {
  const reconnect = normalizeRoomReconnectOptions(
    options.reconnect ?? transport.reconnectOptions,
    "detailed",
  );
  const result = parseCreationResult<TApp>(
    await transport.request<unknown>("/v1/custom-rooms", {
      method: "POST",
      body: createCreationBody(options),
      idempotent: true,
      ...requestOptions(options),
    }),
  );

  return createRoomHandle(
    transport,
    result,
    "host",
    options.signal,
    reconnect,
  ) as Promise<HostRoom<TApp>>;
}

async function joinCustomRoom<TApp extends AnyFlareLobbyApp>(
  transport: CustomRoomTransport<TApp>,
  codeOrOptions: string | CustomRoomJoinOptions,
): Promise<Room<TApp>> {
  const options: CustomRoomJoinOptions =
    typeof codeOrOptions === "string"
      ? { invitationCode: codeOrOptions }
      : codeOrOptions;
  const reconnect = normalizeRoomReconnectOptions(
    options.reconnect ?? transport.reconnectOptions,
    "detailed",
  );
  const result = parseJoinResult<TApp>(
    await transport.request<unknown>("/v1/custom-rooms/join", {
      method: "POST",
      body: createJoinBody(options),
      idempotent: true,
      ...requestOptions(options),
    }),
  );

  const role = result.role === "spectator" ? "spectator" : "player";
  return createRoomHandle(transport, result, role, options.signal, reconnect);
}

async function listCustomRooms<TApp extends AnyFlareLobbyApp>(
  transport: CustomRoomTransport<TApp>,
  query: CustomRoomListQuery,
): Promise<CustomRoomListPage<TApp>> {
  const url = new URL("/v1/custom-rooms", "https://flarelobby.invalid/");
  appendQueryValue(url.searchParams, "mode", query.mode);
  appendQueryValue(url.searchParams, "region", query.region);
  appendQueryValue(url.searchParams, "status", query.status);
  appendQueryValue(url.searchParams, "available", query.available);
  appendQueryValue(url.searchParams, "availableSlots", query.availableSlots);
  appendQueryValue(url.searchParams, "limit", query.limit);
  appendQueryValue(url.searchParams, "cursor", query.cursor);

  const result = await transport.request<unknown>(
    `${url.pathname}${url.search}`,
    requestSignalOptions(query.signal),
  );

  return parseListPage<TApp>(result);
}

function createCreationBody<TApp extends AnyFlareLobbyApp>(
  options: CustomRoomCreationOptions<TApp>,
): JsonObject {
  return compactJsonObject({
    requestId: options.requestId,
    name: options.name,
    title: options.title,
    visibility: options.visibility,
    listing: options.listing,
    joinMethod: options.joinMethod,
    joinMode: options.joinMode,
    maxPlayers: options.maxPlayers,
    maxSpectators: options.maxSpectators,
    password: options.password,
    settings: options.settings as unknown as JsonValue,
  });
}

function createJoinBody(options: CustomRoomJoinOptions): JsonObject {
  if (
    options.invitationCode !== undefined &&
    options.code !== undefined &&
    options.invitationCode !== options.code
  ) {
    throw new FlareLobbyError("CONFLICT", {
      message: "invitationCode と code が一致しません。",
    });
  }

  return compactJsonObject({
    requestId: options.requestId,
    roomId: options.roomId,
    invitationCode: options.invitationCode ?? options.code,
    role: options.role,
    participantType: options.participantType,
    password: options.password,
  });
}

function appendQueryValue(
  params: URLSearchParams,
  name: string,
  value: string | number | boolean | readonly string[] | undefined,
): void {
  if (value === undefined) {
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      params.append(name, item);
    }
    return;
  }

  params.set(name, String(value));
}

export interface RoomConnectionResult<TApp extends AnyFlareLobbyApp> {
  readonly roomId: string;
  readonly participantId: string;
  readonly role: CustomRoomParticipantRole;
  readonly joinToken: string;
  readonly websocketUrl: string;
  readonly snapshot: RoomSnapshot<TApp>;
}
