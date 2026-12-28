import type {
  AnyFlareLobbyApp,
  AppRoomSettings,
  FlareLobbyApp,
  MatchmakingPool,
  MatchmakingSearchPolicy,
  RoomSnapshot,
  Team,
} from "@flarelobby/core";
import {
  FlareLobbyError,
  normalizeMatchmakingSearchPolicy,
} from "@flarelobby/core";
import type { ProtocolResult } from "@flarelobby/core";

import type {
  MatchPoolDurableObject,
  PartyDurableObject,
  PartyMembershipDurableObject,
  RateLimitDurableObject,
  RoomDurableObject,
} from "./durable-objects.js";
import { isNonEmptyString } from "./json.js";
import { normalizeTeams } from "./room/RoomInput.js";
import { ROOM_HOST_ALLOWED_HEADER } from "./room/RoomConstants.js";
import { resolveRatingConfiguration } from "./rating.js";
import type { RatingConfiguration } from "./rating.js";
import type { MatchmakingMatchRoomOptions } from "./match-pool.js";
import {
  createMatchmakingPoolKey,
  normalizePoolInput,
} from "./match-pool/MatchInput.js";
import {
  applyCorsHeaders,
  handleCorsPreflight,
  isCorsPreflightRequest,
  isValidCorsOrigin,
} from "./cors.js";
import type { FlareLobbyCorsConfiguration } from "./cors.js";
import {
  attachObservabilityHeaders,
  createObservabilityContext,
  createObservabilitySink,
  getObservabilityOperationName,
  FLARE_LOBBY_OPERATION_HEADER,
  observeHttpOperation,
} from "./observability.js";
import type { FlareLobbyObservabilityConfiguration } from "./observability.js";
import {
  createCustomRoom,
  joinCustomRoom,
  leaveCustomRoom,
} from "./custom-room.js";
import { listCustomRooms } from "./custom-room-list.js";
import {
  getMatchmakingTicketWebSocketRoute,
  handleMatchmakingRequest,
  upgradeMatchmakingTicketWebSocket,
} from "./matchmaking.js";
import {
  getPartyWebSocketRoute,
  handlePartyRequest,
  upgradePartyEventsWebSocket,
} from "./party-gateway.js";
import {
  DEFAULT_DISCONNECT_GRACE_PERIOD_MS,
  DEFAULT_EVENT_HISTORY_LIMIT,
  DEFAULT_FINISHED_ROOM_RETENTION_MS,
  DEFAULT_JOIN_TOKEN_TTL_MS,
  DEFAULT_PROCESSED_COMMAND_RETENTION_MS,
  DEFAULT_RESUME_TOKEN_TTL_MS,
} from "./room-constants.js";
import {
  authenticateGatewayRequest,
  authorizePrincipal,
  createErrorResponse,
  createRateLimitError,
  readWebSocketJoinToken,
  verifyWebSocketRoomToken,
} from "./security.js";
import type {
  AuthenticatedGatewayRequest,
  FlareLobbyAuthenticationHook,
  FlareLobbyAuthorizationHooks,
  FlareLobbyRateLimitScope,
} from "./security.js";

/** Wrangler 設定と Worker 実装で共通に使う Binding 名です。 */
export const FLARE_LOBBY_BINDINGS = {
  room: "FLARE_LOBBY_ROOMS",
  matchPool: "FLARE_LOBBY_MATCH_POOLS",
  parties: "FLARE_LOBBY_PARTIES",
  partyMemberships: "FLARE_LOBBY_PARTY_MEMBERSHIPS",
  rateLimits: "FLARE_LOBBY_RATE_LIMITS",
  database: "FLARE_LOBBY_DB",
  analytics: "FLARE_LOBBY_ANALYTICS",
  tokenSecret: "FLARE_LOBBY_TOKEN_SECRET",
} as const;

/**
 * `wrangler types` が生成する `Env` に必要な Binding 契約です。
 *
 * Analytics Engine は任意です。実際の `Env` は手書きせず、Wrangler が
 * `worker-configuration.d.ts` へ生成した型を `createGatewayWorker<Env>()` に
 * 渡してください。
 */
export interface FlareLobbyBindings {
  readonly FLARE_LOBBY_ROOMS: DurableObjectNamespace<RoomDurableObject>;
  readonly FLARE_LOBBY_MATCH_POOLS: DurableObjectNamespace<MatchPoolDurableObject>;
  readonly FLARE_LOBBY_PARTIES: DurableObjectNamespace<PartyDurableObject>;
  readonly FLARE_LOBBY_PARTY_MEMBERSHIPS: DurableObjectNamespace<PartyMembershipDurableObject>;
  readonly FLARE_LOBBY_RATE_LIMITS: DurableObjectNamespace<RateLimitDurableObject>;
  readonly FLARE_LOBBY_DB: D1Database;
  readonly FLARE_LOBBY_ANALYTICS?: AnalyticsEngineDataset;
  /** Wrangler Secret から注入する、トークン署名専用の秘密値です。 */
  readonly FLARE_LOBBY_TOKEN_SECRET: string;
}

/** カスタムルームで利用する既定設定と収容人数です。 */
export interface CustomRoomConfiguration<
  TApp extends AnyFlareLobbyApp = AnyFlareLobbyApp,
> {
  readonly maxPlayers: number;
  /** 省略時は作成要求の既定値を 0（観戦不可）として扱います。 */
  readonly maxSpectators?: number;
  readonly defaultSettings: AppRoomSettings<TApp>;
  /** カスタムルームで選択できるチーム。省略時はチームなし。 */
  readonly teams?: readonly Team[];
  /** 終了済み Room を削除するまでの保持期間（ミリ秒）です。 */
  readonly finishedRoomRetentionMs?: number;
  /** カスタムルームの参加用トークンの有効期間（ミリ秒）です。既定は 10 分です。 */
  readonly joinTokenTtlMs?: number;
  /** 再開トークンの有効期間（ミリ秒）です。 */
  readonly resumeTokenTtlMs?: number;
  /** 通信切断後に参加状態を保持する猶予期間（ミリ秒）です。 */
  readonly disconnectGracePeriodMs?: number;
  /** Room に保持する状態変更イベントの最大件数です。 */
  readonly eventHistoryLimit?: number;
  /** 処理済みコマンド結果の保持期間（ミリ秒）です。 */
  readonly processedCommandRetentionMs?: number;
}

/** 1 対 1 マッチングに使うプール設定です。 */
export interface MatchmakingPoolConfiguration extends MatchmakingPool {
  /** 候補探索の検索幅と 1 回あたりの処理量です。 */
  readonly searchPolicy?: MatchmakingSearchPolicy;
  /** 成立時に生成する対戦ルームの初期設定です。 */
  readonly matchRoom?: MatchmakingMatchRoomOptions;
  /** この Pool/Season で利用する ELO の初期値と K 係数です。 */
  readonly rating?: RatingConfiguration;
}

/** Gateway Worker が受け付ける入力の上限です。 */
export interface FlareLobbyInputLimits {
  readonly maxHttpRequestBytes: number;
  readonly maxWebSocketMessageBytes: number;
  readonly maxMessagesPerMinute: number;
  readonly maxRoomCreationsPerMinute: number;
}

/** `defineFlareLobby()` に渡す単一の型付き設定です。 */
export interface FlareLobbyConfiguration<
  TApp extends AnyFlareLobbyApp = AnyFlareLobbyApp,
> {
  readonly customRooms: CustomRoomConfiguration<TApp>;
  readonly matchmakingPools: readonly MatchmakingPoolConfiguration[];
  readonly authenticate: FlareLobbyAuthenticationHook;
  /** 未設定時はすべての保護対象操作を拒否します。 */
  readonly authorization?: FlareLobbyAuthorizationHooks;
  readonly inputLimits: FlareLobbyInputLimits;
  /** ブラウザからのクロスオリジン利用を許可する CORS 設定です。 */
  readonly cors?: FlareLobbyCorsConfiguration;
  /** ログと Analytics Engine のサンプリング設定です。 */
  readonly observability?: FlareLobbyObservabilityConfiguration;
}

/** 設定または必須 Binding の不備を判定する安定したコードです。 */
export const FLARE_LOBBY_CONFIGURATION_ERROR_CODES = [
  "D1_BINDING_MISSING",
  "ROOM_DURABLE_OBJECT_BINDING_MISSING",
  "MATCH_POOL_DURABLE_OBJECT_BINDING_MISSING",
  "PARTY_DURABLE_OBJECT_BINDING_MISSING",
  "PARTY_MEMBERSHIP_DURABLE_OBJECT_BINDING_MISSING",
  "RATE_LIMIT_DURABLE_OBJECT_BINDING_MISSING",
  "TOKEN_SECRET_MISSING",
  "INVALID_CUSTOM_ROOM_CONFIGURATION",
  "INVALID_MATCHMAKING_POOL",
  "INVALID_INPUT_LIMITS",
  "INVALID_AUTHENTICATION_HOOK",
  "INVALID_CORS_CONFIGURATION",
  "INVALID_OBSERVABILITY_CONFIGURATION",
] as const;

/** 設定または必須 Binding の不備を判定する安定したコードです。 */
export type FlareLobbyConfigurationErrorCode =
  (typeof FLARE_LOBBY_CONFIGURATION_ERROR_CODES)[number];

const defaultConfigurationErrorMessages: Readonly<
  Record<FlareLobbyConfigurationErrorCode, string>
> = {
  D1_BINDING_MISSING:
    "FlareLobby の D1 Binding（FLARE_LOBBY_DB）が設定されていません。",
  ROOM_DURABLE_OBJECT_BINDING_MISSING:
    "FlareLobby の Room Durable Object Binding（FLARE_LOBBY_ROOMS）が設定されていません。",
  MATCH_POOL_DURABLE_OBJECT_BINDING_MISSING:
    "FlareLobby の Match Pool Durable Object Binding（FLARE_LOBBY_MATCH_POOLS）が設定されていません。",
  PARTY_DURABLE_OBJECT_BINDING_MISSING:
    "FlareLobby の Party Durable Object Binding（FLARE_LOBBY_PARTIES）が設定されていません。",
  PARTY_MEMBERSHIP_DURABLE_OBJECT_BINDING_MISSING:
    "FlareLobby の Party Membership Durable Object Binding（FLARE_LOBBY_PARTY_MEMBERSHIPS）が設定されていません。",
  RATE_LIMIT_DURABLE_OBJECT_BINDING_MISSING:
    "FlareLobby の Rate Limit Durable Object Binding（FLARE_LOBBY_RATE_LIMITS）が設定されていません。",
  TOKEN_SECRET_MISSING:
    "FlareLobby の Secret（FLARE_LOBBY_TOKEN_SECRET）が設定されていません。",
  INVALID_CUSTOM_ROOM_CONFIGURATION: "カスタムルーム設定が正しくありません。",
  INVALID_MATCHMAKING_POOL: "マッチングプール設定が正しくありません。",
  INVALID_INPUT_LIMITS: "入力制限の設定が正しくありません。",
  INVALID_AUTHENTICATION_HOOK: "認証 Hook の設定が正しくありません。",
  INVALID_CORS_CONFIGURATION: "CORS の許可 Origin 設定が正しくありません。",
  INVALID_OBSERVABILITY_CONFIGURATION:
    "観測サンプリング設定が正しくありません。",
};

/** 利用者へ公開する設定エラーです。内部例外や Binding の実体は公開しません。 */
export class FlareLobbyConfigurationError extends Error {
  public readonly code: FlareLobbyConfigurationErrorCode;

  public constructor(
    code: FlareLobbyConfigurationErrorCode,
    message = defaultConfigurationErrorMessages[code],
  ) {
    super(message);
    this.name = "FlareLobbyConfigurationError";
    this.code = code;
  }

  /** HTTP 応答へ安全に含められる情報だけを返します。 */
  public toJSON(): Readonly<{
    code: FlareLobbyConfigurationErrorCode;
    message: string;
  }> {
    return {
      code: this.code,
      message: this.message,
    };
  }
}

/** `defineFlareLobby()` で検証済みの設定から生成する Gateway Worker です。 */
export type FlareLobbyGatewayWorker<TEnv extends FlareLobbyBindings> =
  ExportedHandler<TEnv> & {
    readonly fetch: NonNullable<ExportedHandler<TEnv>["fetch"]>;
  };

/** 1 つの設定から Gateway Worker を生成する FlareLobby 定義です。 */
export interface DefinedFlareLobby<
  TApp extends AnyFlareLobbyApp = AnyFlareLobbyApp,
> {
  readonly configuration: FlareLobbyConfiguration<TApp>;
  createGatewayWorker<TEnv extends FlareLobbyBindings>(
    options?: FlareLobbyGatewayOptions<TEnv>,
  ): FlareLobbyGatewayWorker<TEnv>;
}

/**
 * 未処理リクエストを既存 Worker へ委譲するフォールバックです。
 *
 * `Request` と利用者側の `Env` をそのまま受け取り、既存 API（例: `/api/v2/*`）の
 * 応答を返します。`scheduled`/`queue` の委譲は対象外で、`fetch` のみです。
 * FlareLobby の CORS 処理は適用されず、各側の実装に任せます。
 */
export type FlareLobbyUnhandledRequestHandler<TEnv = unknown> = (
  request: Request,
  env: TEnv,
) => Response | Promise<Response>;

/** `createGatewayWorker()` に渡す共存オプションです。 */
export interface FlareLobbyGatewayOptions<TEnv = unknown> {
  /**
   * FlareLobby が処理しない要求のフォールバックです。
   *
   * `/` と `/v1/*` 以外の経路は必須 Binding の検証より前に委譲されるため、
   * FlareLobby の設定不備時も既存 API は動作します。FlareLobby 経路で `404` に
   * なった要求も、設定されていればこのハンドラへ委譲します。
   */
  readonly onUnhandledRequest?: FlareLobbyUnhandledRequestHandler<TEnv>;
}

/**
 * 利用者の設定を検証し、共有する可変状態を持たない Gateway Worker 定義を作ります。
 *
 * `createGatewayWorker<Env>()` の `Env` には、Wrangler が生成したグローバルの
 * `Env` 型を指定してください。D1、5 種類の Durable Object Binding、トークン用の
 * Secret Binding がない型はこの時点で拒否されます。
 */
export function defineFlareLobby<TApp extends AnyFlareLobbyApp = FlareLobbyApp>(
  configuration: FlareLobbyConfiguration<TApp>,
): DefinedFlareLobby<TApp> {
  const normalizedConfiguration = normalizeConfiguration(configuration);

  return Object.freeze({
    configuration: normalizedConfiguration,
    createGatewayWorker<TEnv extends FlareLobbyBindings>(
      options?: FlareLobbyGatewayOptions<TEnv>,
    ): FlareLobbyGatewayWorker<TEnv> {
      return createGatewayWorker<TEnv, TApp>(normalizedConfiguration, options);
    },
  });
}

/** 検証済みの設定から最小の Gateway Worker Handler を生成します。 */
export function createGatewayWorker<
  TEnv extends FlareLobbyBindings,
  TApp extends AnyFlareLobbyApp = AnyFlareLobbyApp,
>(
  configuration: FlareLobbyConfiguration<TApp>,
  options?: FlareLobbyGatewayOptions<TEnv>,
): FlareLobbyGatewayWorker<TEnv> {
  const normalizedConfiguration = normalizeConfiguration(configuration);
  const onUnhandledRequest = options?.onUnhandledRequest;

  return {
    async fetch(request, env): Promise<Response> {
      // 共存フォールバック: FlareLobby 経路以外は Binding 検証より前に委譲し、
      // FlareLobby 設定不備時も既存 API（例: /api/v2/*）を動作させます。
      // CORS は各側に任せるため、委譲応答へ FlareLobby の CORS 処理は適用しません。
      if (
        onUnhandledRequest !== undefined &&
        !isFlareLobbyHandledPath(new URL(request.url).pathname)
      ) {
        return await onUnhandledRequest(request, env);
      }

      const context = createObservabilityContext(request, {
        // 相関 ID はクライアント申告値を信頼せず、Gateway の入口で発行します。
        correlationId: crypto.randomUUID(),
        logSampleRate:
          normalizedConfiguration.observability?.logSampleRate ?? 1,
        analyticsSampleRate:
          normalizedConfiguration.observability?.analyticsSampleRate ?? 1,
      });
      const observedRequest = attachObservabilityHeaders(request, context);
      const sink = createObservabilitySink(
        env.FLARE_LOBBY_ANALYTICS,
        normalizedConfiguration.observability,
      );
      const corsConfiguration = normalizedConfiguration.cors;

      const response = await observeHttpOperation(
        sink,
        context,
        getObservabilityOperationName(observedRequest),
        async () => {
          try {
            assertRequiredBindings(env);
          } catch (error) {
            if (error instanceof FlareLobbyConfigurationError) {
              return Response.json(error.toJSON(), { status: 500 });
            }

            throw error;
          }

          request = observedRequest as typeof request;

          // 有効な CORS プリフライトは通常の認証と DO/D1 アクセスより先に
          // 処理します。CORS 未設定時や Origin なしは既存挙動を維持します。
          if (
            corsConfiguration !== undefined &&
            isCorsPreflightRequest(request)
          ) {
            return handleCorsPreflight(
              request,
              corsConfiguration.allowedOrigins,
            );
          }

          const pathname = new URL(request.url).pathname;

          if (request.method === "GET" && pathname === "/") {
            return Response.json({ status: "ready" });
          }

          if (request.method === "GET" && pathname === "/v1/custom-rooms") {
            const result = await listCustomRooms(
              request,
              env,
              normalizedConfiguration,
            );

            return result.ok
              ? Response.json(result.value)
              : createErrorResponse(result.error);
          }

          const websocketRoomId = getCustomRoomWebSocketRoute(pathname);

          const partyWebSocketRoute = getPartyWebSocketRoute(pathname);

          if (partyWebSocketRoute !== null) {
            return upgradePartyEventsWebSocket(
              request,
              env,
              normalizedConfiguration,
              partyWebSocketRoute,
            );
          }

          const matchmakingWebSocketRoute =
            getMatchmakingTicketWebSocketRoute(pathname);

          if (matchmakingWebSocketRoute !== null) {
            return upgradeMatchmakingTicketWebSocket(
              request,
              env,
              normalizedConfiguration,
              matchmakingWebSocketRoute,
            );
          }

          if (request.method === "GET" && websocketRoomId !== null) {
            return upgradeCustomRoomWebSocket(
              request,
              env,
              normalizedConfiguration,
              websocketRoomId,
            );
          }

          const authenticatedRequest = await authenticateGatewayRequest(
            request,
            normalizedConfiguration.authenticate,
            env.FLARE_LOBBY_TOKEN_SECRET,
          );

          if (!authenticatedRequest.ok) {
            return createErrorResponse(authenticatedRequest.error);
          }

          const matchmakingResponse = await handleMatchmakingRequest(
            request,
            env,
            normalizedConfiguration,
            authenticatedRequest.value,
          );

          if (matchmakingResponse !== null) {
            return matchmakingResponse;
          }

          const partyResponse = await handlePartyRequest(
            request,
            env,
            normalizedConfiguration,
            authenticatedRequest.value,
          );

          if (partyResponse !== null) {
            return partyResponse;
          }

          if (request.method === "POST" && pathname === "/v1/custom-rooms") {
            const result = await createCustomRoom(
              request,
              env,
              normalizedConfiguration,
              authenticatedRequest.value,
            );

            return result.ok
              ? Response.json(result.value, { status: 201 })
              : createErrorResponse(result.error);
          }

          if (
            request.method === "POST" &&
            isCustomRoomOperationPath(pathname, "join")
          ) {
            const result = await joinCustomRoom(
              request,
              env,
              normalizedConfiguration,
              authenticatedRequest.value,
            );

            return result.ok
              ? Response.json(result.value)
              : createErrorResponse(result.error);
          }

          if (
            request.method === "POST" &&
            isCustomRoomOperationPath(pathname, "leave")
          ) {
            const result = await leaveCustomRoom(
              request,
              env,
              normalizedConfiguration,
              authenticatedRequest.value,
            );

            return result.ok
              ? Response.json(result.value)
              : createErrorResponse(result.error);
          }

          if (onUnhandledRequest !== undefined) {
            return await onUnhandledRequest(request, env);
          }

          return new Response("Not Found", { status: 404 });
        },
      );

      return applyCorsHeaders(response, observedRequest, corsConfiguration);
    },
  };
}

/** カスタムルームの join/leave 経路に一致する正規表現です。 */
const CUSTOM_ROOM_OPERATION_PATH_PATTERNS: Readonly<
  Record<"join" | "leave", RegExp>
> = {
  join: /^\/v1\/custom-rooms\/[^/]+\/join$/u,
  leave: /^\/v1\/custom-rooms\/[^/]+\/leave$/u,
};

/**
 * FlareLobby が処理する経路かどうかを判定します。
 *
 * `/` と `/v1/` 配下だけが FlareLobby 経路です。それ以外（例: `/api/v2/*`）は
 * 共存フォールバック `onUnhandledRequest` へ委譲します。
 */
function isFlareLobbyHandledPath(pathname: string): boolean {
  return pathname === "/" || pathname.startsWith("/v1/");
}

function isCustomRoomOperationPath(
  pathname: string,
  operation: "join" | "leave",
): boolean {
  return (
    pathname === `/v1/custom-rooms/${operation}` ||
    CUSTOM_ROOM_OPERATION_PATH_PATTERNS[operation].test(pathname)
  );
}

function getCustomRoomWebSocketRoute(pathname: string): string | null {
  const match = /^\/v1\/custom-rooms\/([^/]+)\/ws$/u.exec(pathname);

  if (match?.[1] === undefined) {
    return null;
  }

  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

async function upgradeCustomRoomWebSocket<
  TEnv extends FlareLobbyBindings,
  TApp extends AnyFlareLobbyApp,
>(
  request: Request,
  env: TEnv,
  configuration: FlareLobbyConfiguration<TApp>,
  roomId: string,
): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return createErrorResponse(new FlareLobbyError("INVALID_MESSAGE"));
  }

  const token = readWebSocketJoinToken(request);

  if (!token.ok) {
    return createErrorResponse(token.error);
  }

  const claims = await verifyWebSocketRoomToken(
    env.FLARE_LOBBY_TOKEN_SECRET,
    token.value,
    { roomId },
  );

  if (!claims.ok) {
    return createErrorResponse(claims.error);
  }

  if (claims.value.participantId === undefined) {
    return createErrorResponse(new FlareLobbyError("UNAUTHENTICATED"));
  }

  try {
    const headers = new Headers(request.headers);
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    // クライアントの同名ヘッダーは信用しない。主体は検証済みトークンと Room の所属から復元する。
    headers.delete(ROOM_HOST_ALLOWED_HEADER);
    if (
      claims.value.role === "player" &&
      configuration.authorization?.authorizeHostOperation
    ) {
      const snapshot = (await room.getSnapshot()) as RoomSnapshot | null;
      const participant = snapshot?.participants.find(
        (p) => p.id === claims.value.participantId,
      );
      if (snapshot?.room.kind === "custom" && participant?.kind === "player") {
        const grant = await authorizePrincipal(
          Object.freeze({
            id: claims.value.principalId,
            playerId: participant.player.id,
          }),
          configuration.authorization,
          { operation: "host_operation", roomId },
        );
        if (grant.ok) headers.set(ROOM_HOST_ALLOWED_HEADER, "1");
      }
    }
    headers.set(
      "x-flarelobby-websocket-message-bytes",
      String(configuration.inputLimits.maxWebSocketMessageBytes),
    );
    headers.set(
      "x-flarelobby-websocket-message-limit",
      String(configuration.inputLimits.maxMessagesPerMinute),
    );
    headers.set(
      FLARE_LOBBY_OPERATION_HEADER,
      claims.value.purpose === "resume" ? "room.reconnect" : "room.connect",
    );

    return await room.fetch(new Request(request, { headers }));
  } catch {
    /* istanbul ignore next -- DO 通信基盤の障害時のみ到達するため、通常テストでは起きない防御です。 */
    return createErrorResponse(new FlareLobbyError("CONNECTION_FAILED"));
  }
}

/**
 * 認証済み主体ごとの分散した利用制限を消費します。
 *
 * `principal.id` を Durable Object の分割キーにするため、全利用者を 1 個の
 * Durable Object へ集約しません。上限超過は既存の安定した `CONFLICT` として
 * 公開します。
 */
export async function consumeRateLimit(
  env: Pick<
    FlareLobbyBindings,
    "FLARE_LOBBY_RATE_LIMITS" | "FLARE_LOBBY_TOKEN_SECRET"
  >,
  request: AuthenticatedGatewayRequest,
  scope: FlareLobbyRateLimitScope,
  limit: number,
): Promise<ProtocolResult<void>> {
  try {
    const rateLimit = env.FLARE_LOBBY_RATE_LIMITS.getByName(
      request.principal.id,
    );
    const result = await rateLimit.consume(
      request.gatewayPrincipal,
      scope,
      limit,
    );

    return result.allowed
      ? { ok: true, value: undefined }
      : {
          ok: false,
          error: createRateLimitError(
            result.retryAfterSeconds,
            "要求が許可された頻度を超えています。",
          ),
        };
  } catch {
    return {
      ok: false,
      error: new FlareLobbyError("CONNECTION_FAILED"),
    };
  }
}

/** WebSocket メッセージの主体別頻度を制限します。 */
export function consumeWebSocketMessageRateLimit(
  env: Pick<
    FlareLobbyBindings,
    "FLARE_LOBBY_RATE_LIMITS" | "FLARE_LOBBY_TOKEN_SECRET"
  >,
  request: AuthenticatedGatewayRequest,
  limits: FlareLobbyInputLimits,
): Promise<ProtocolResult<void>> {
  return consumeRateLimit(
    env,
    request,
    "websocket_message",
    limits.maxMessagesPerMinute,
  );
}

/** ルーム作成の主体別頻度を制限します。 */
export function consumeRoomCreationRateLimit(
  env: Pick<
    FlareLobbyBindings,
    "FLARE_LOBBY_RATE_LIMITS" | "FLARE_LOBBY_TOKEN_SECRET"
  >,
  request: AuthenticatedGatewayRequest,
  limits: FlareLobbyInputLimits,
): Promise<ProtocolResult<void>> {
  return consumeRateLimit(
    env,
    request,
    "room_creation",
    limits.maxRoomCreationsPerMinute,
  );
}

function normalizeConfiguration<TApp extends AnyFlareLobbyApp>(
  configuration: FlareLobbyConfiguration<TApp>,
): FlareLobbyConfiguration<TApp> {
  assertCustomRoomConfiguration(configuration.customRooms);
  assertMatchmakingPools(configuration.matchmakingPools);
  assertInputLimits(configuration.inputLimits);
  assertCorsConfiguration(configuration.cors);
  assertObservabilityConfiguration(configuration.observability);

  if (typeof configuration.authenticate !== "function") {
    throw new FlareLobbyConfigurationError("INVALID_AUTHENTICATION_HOOK");
  }

  let teams;
  try {
    teams = normalizeTeams(configuration.customRooms.teams).map((id) =>
      Object.freeze({ id }),
    );
  } catch {
    throw new FlareLobbyConfigurationError(
      "INVALID_CUSTOM_ROOM_CONFIGURATION",
      "customRooms.teams には一意な空でないチーム ID を指定してください。",
    );
  }
  const normalizedConfiguration: FlareLobbyConfiguration<TApp> = {
    customRooms: Object.freeze({
      maxPlayers: configuration.customRooms.maxPlayers,
      ...(configuration.customRooms.maxSpectators === undefined
        ? {}
        : { maxSpectators: configuration.customRooms.maxSpectators }),
      defaultSettings: configuration.customRooms.defaultSettings,
      ...(configuration.customRooms.teams === undefined
        ? {}
        : { teams: Object.freeze(teams) }),
      finishedRoomRetentionMs:
        configuration.customRooms.finishedRoomRetentionMs ??
        DEFAULT_FINISHED_ROOM_RETENTION_MS,
      joinTokenTtlMs:
        configuration.customRooms.joinTokenTtlMs ?? DEFAULT_JOIN_TOKEN_TTL_MS,
      resumeTokenTtlMs:
        configuration.customRooms.resumeTokenTtlMs ??
        DEFAULT_RESUME_TOKEN_TTL_MS,
      disconnectGracePeriodMs:
        configuration.customRooms.disconnectGracePeriodMs ??
        DEFAULT_DISCONNECT_GRACE_PERIOD_MS,
      eventHistoryLimit:
        configuration.customRooms.eventHistoryLimit ??
        DEFAULT_EVENT_HISTORY_LIMIT,
      processedCommandRetentionMs:
        configuration.customRooms.processedCommandRetentionMs ??
        DEFAULT_PROCESSED_COMMAND_RETENTION_MS,
    }),
    matchmakingPools: Object.freeze(
      configuration.matchmakingPools.map((pool) =>
        Object.freeze({
          ...pool,
          ...(pool.searchPolicy === undefined
            ? {}
            : {
                searchPolicy: normalizeMatchmakingSearchPolicy(
                  pool.searchPolicy,
                ),
              }),
          ...(pool.rating === undefined
            ? {}
            : { rating: normalizeRatingConfiguration(pool.rating) }),
        }),
      ),
    ),
    authenticate: configuration.authenticate,
    inputLimits: Object.freeze({ ...configuration.inputLimits }),
    ...(configuration.cors === undefined
      ? {}
      : {
          cors: Object.freeze({
            allowedOrigins: Object.freeze([
              ...configuration.cors.allowedOrigins,
            ]),
          }),
        }),
    observability: Object.freeze({
      logSampleRate: configuration.observability?.logSampleRate ?? 1,
      analyticsSampleRate:
        configuration.observability?.analyticsSampleRate ?? 1,
    }),
    ...(configuration.authorization === undefined
      ? {}
      : { authorization: Object.freeze({ ...configuration.authorization }) }),
  };

  return Object.freeze(normalizedConfiguration);
}

function assertObservabilityConfiguration(
  configuration: FlareLobbyObservabilityConfiguration | undefined,
): void {
  for (const [fieldName, value] of [
    ["logSampleRate", configuration?.logSampleRate],
    ["analyticsSampleRate", configuration?.analyticsSampleRate],
  ] as const) {
    if (
      value !== undefined &&
      (!Number.isFinite(value) || value < 0 || value > 1)
    ) {
      throw new FlareLobbyConfigurationError(
        "INVALID_OBSERVABILITY_CONFIGURATION",
        `observability.${fieldName} は 0 以上 1 以下で指定してください。`,
      );
    }
  }
}

function assertCorsConfiguration(
  configuration: FlareLobbyCorsConfiguration | undefined,
): void {
  if (configuration === undefined) {
    return;
  }

  if (
    typeof configuration !== "object" ||
    configuration === null ||
    !Array.isArray(configuration.allowedOrigins)
  ) {
    throw new FlareLobbyConfigurationError(
      "INVALID_CORS_CONFIGURATION",
      "cors.allowedOrigins は正規の http/https Origin 文字列の配列で指定してください。",
    );
  }

  for (const origin of configuration.allowedOrigins) {
    if (!isValidCorsOrigin(origin)) {
      throw new FlareLobbyConfigurationError(
        "INVALID_CORS_CONFIGURATION",
        "cors.allowedOrigins は正規の http/https Origin 文字列（scheme/host/任意 port）に限定し、パス・query・fragment・userinfo・wildcard・文字列 null を指定できません。",
      );
    }
  }
}

function assertCustomRoomConfiguration<TApp extends AnyFlareLobbyApp>(
  configuration: CustomRoomConfiguration<TApp>,
): void {
  if (!isPositiveInteger(configuration.maxPlayers)) {
    throw new FlareLobbyConfigurationError(
      "INVALID_CUSTOM_ROOM_CONFIGURATION",
      "customRooms.maxPlayers は 1 以上の整数で指定してください。",
    );
  }

  if (
    configuration.maxSpectators !== undefined &&
    !isNonNegativeInteger(configuration.maxSpectators)
  ) {
    throw new FlareLobbyConfigurationError(
      "INVALID_CUSTOM_ROOM_CONFIGURATION",
      "customRooms.maxSpectators は 0 以上の整数で指定してください。",
    );
  }

  if (
    configuration.finishedRoomRetentionMs !== undefined &&
    (!Number.isSafeInteger(configuration.finishedRoomRetentionMs) ||
      configuration.finishedRoomRetentionMs < 0)
  ) {
    throw new FlareLobbyConfigurationError(
      "INVALID_CUSTOM_ROOM_CONFIGURATION",
      "customRooms.finishedRoomRetentionMs は 0 以上の整数で指定してください。",
    );
  }

  if (
    configuration.resumeTokenTtlMs !== undefined &&
    !isPositiveInteger(configuration.resumeTokenTtlMs)
  ) {
    throw new FlareLobbyConfigurationError(
      "INVALID_CUSTOM_ROOM_CONFIGURATION",
      "customRooms.resumeTokenTtlMs は 1 以上の整数で指定してください。",
    );
  }

  if (
    configuration.joinTokenTtlMs !== undefined &&
    !isPositiveInteger(configuration.joinTokenTtlMs)
  ) {
    throw new FlareLobbyConfigurationError(
      "INVALID_CUSTOM_ROOM_CONFIGURATION",
      "customRooms.joinTokenTtlMs は 1 以上の整数で指定してください。",
    );
  }

  if (
    configuration.disconnectGracePeriodMs !== undefined &&
    !isNonNegativeInteger(configuration.disconnectGracePeriodMs)
  ) {
    throw new FlareLobbyConfigurationError(
      "INVALID_CUSTOM_ROOM_CONFIGURATION",
      "customRooms.disconnectGracePeriodMs は 0 以上の整数で指定してください。",
    );
  }

  if (
    configuration.eventHistoryLimit !== undefined &&
    !isPositiveInteger(configuration.eventHistoryLimit)
  ) {
    throw new FlareLobbyConfigurationError(
      "INVALID_CUSTOM_ROOM_CONFIGURATION",
      "customRooms.eventHistoryLimit は 1 以上の整数で指定してください。",
    );
  }

  if (
    configuration.processedCommandRetentionMs !== undefined &&
    !isPositiveInteger(configuration.processedCommandRetentionMs)
  ) {
    throw new FlareLobbyConfigurationError(
      "INVALID_CUSTOM_ROOM_CONFIGURATION",
      "customRooms.processedCommandRetentionMs は 1 以上の整数で指定してください。",
    );
  }
}

function assertMatchmakingPools(
  pools: readonly MatchmakingPoolConfiguration[],
): void {
  const poolIds = new Set<string>();
  const poolKeys = new Set<string>();

  for (const pool of pools) {
    const fields: readonly [string, unknown][] = [
      ["id", pool.id],
      ["gameId", pool.gameId],
      ["seasonId", pool.seasonId],
      ["mode", pool.mode],
      ["region", pool.region],
    ];

    for (const [fieldName, value] of fields) {
      if (!isNonEmptyString(value)) {
        throw new FlareLobbyConfigurationError(
          "INVALID_MATCHMAKING_POOL",
          `matchmakingPools の ${fieldName} は空でない文字列で指定してください。`,
        );
      }
    }

    if (poolIds.has(pool.id)) {
      throw new FlareLobbyConfigurationError(
        "INVALID_MATCHMAKING_POOL",
        `matchmakingPools の id（${pool.id}）が重複しています。`,
      );
    }

    try {
      normalizePoolInput(pool);
    } catch {
      throw new FlareLobbyConfigurationError(
        "INVALID_MATCHMAKING_POOL",
        "matchmakingPools の人数、searchPolicy または matchRoom が正しくありません。",
      );
    }

    if (pool.rating !== undefined) {
      try {
        normalizeRatingConfiguration(pool.rating);
      } catch {
        throw new FlareLobbyConfigurationError(
          "INVALID_MATCHMAKING_POOL",
          "matchmakingPools の rating 設定が正しくありません。",
        );
      }
    }

    const key = createMatchmakingPoolKey(pool);
    if (poolKeys.has(key)) {
      throw new FlareLobbyConfigurationError(
        "INVALID_MATCHMAKING_POOL",
        `matchmakingPools の gameId / seasonId / mode / region（${key}）が重複しています。`,
      );
    }
    poolKeys.add(key);
    poolIds.add(pool.id);
  }
}

function assertInputLimits(limits: FlareLobbyInputLimits): void {
  const fields: readonly [string, number][] = [
    ["maxHttpRequestBytes", limits.maxHttpRequestBytes],
    ["maxWebSocketMessageBytes", limits.maxWebSocketMessageBytes],
    ["maxMessagesPerMinute", limits.maxMessagesPerMinute],
    ["maxRoomCreationsPerMinute", limits.maxRoomCreationsPerMinute],
  ];

  for (const [fieldName, value] of fields) {
    if (!isPositiveInteger(value)) {
      throw new FlareLobbyConfigurationError(
        "INVALID_INPUT_LIMITS",
        `inputLimits.${fieldName} は 1 以上の整数で指定してください。`,
      );
    }
  }
}

function assertRequiredBindings(env: FlareLobbyBindings): void {
  if (env.FLARE_LOBBY_DB === undefined || env.FLARE_LOBBY_DB === null) {
    throw new FlareLobbyConfigurationError("D1_BINDING_MISSING");
  }

  if (env.FLARE_LOBBY_ROOMS === undefined || env.FLARE_LOBBY_ROOMS === null) {
    throw new FlareLobbyConfigurationError(
      "ROOM_DURABLE_OBJECT_BINDING_MISSING",
    );
  }

  if (
    env.FLARE_LOBBY_MATCH_POOLS === undefined ||
    env.FLARE_LOBBY_MATCH_POOLS === null
  ) {
    throw new FlareLobbyConfigurationError(
      "MATCH_POOL_DURABLE_OBJECT_BINDING_MISSING",
    );
  }

  if (
    env.FLARE_LOBBY_PARTIES === undefined ||
    env.FLARE_LOBBY_PARTIES === null
  ) {
    throw new FlareLobbyConfigurationError(
      "PARTY_DURABLE_OBJECT_BINDING_MISSING",
    );
  }

  if (
    env.FLARE_LOBBY_PARTY_MEMBERSHIPS === undefined ||
    env.FLARE_LOBBY_PARTY_MEMBERSHIPS === null
  ) {
    throw new FlareLobbyConfigurationError(
      "PARTY_MEMBERSHIP_DURABLE_OBJECT_BINDING_MISSING",
    );
  }

  if (
    env.FLARE_LOBBY_RATE_LIMITS === undefined ||
    env.FLARE_LOBBY_RATE_LIMITS === null
  ) {
    throw new FlareLobbyConfigurationError(
      "RATE_LIMIT_DURABLE_OBJECT_BINDING_MISSING",
    );
  }

  if (
    typeof env.FLARE_LOBBY_TOKEN_SECRET !== "string" ||
    env.FLARE_LOBBY_TOKEN_SECRET.trim().length === 0
  ) {
    throw new FlareLobbyConfigurationError("TOKEN_SECRET_MISSING");
  }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function normalizeRatingConfiguration(
  configuration: RatingConfiguration,
): Required<RatingConfiguration> {
  return resolveRatingConfiguration(configuration);
}
