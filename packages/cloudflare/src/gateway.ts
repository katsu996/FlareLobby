import type { AnyFlareLobbyApp, RoomSnapshot } from "@flarelobby/core";
import { FlareLobbyError } from "@flarelobby/core";

import { ROOM_HOST_ALLOWED_HEADER } from "./room/RoomConstants.js";
import {
  applyCorsHeaders,
  handleCorsPreflight,
  isCorsPreflightRequest,
} from "./cors.js";
import {
  attachObservabilityHeaders,
  createObservabilityContext,
  createObservabilitySink,
  getObservabilityOperationName,
  FLARE_LOBBY_OPERATION_HEADER,
  observeHttpOperation,
} from "./observability.js";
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
  authenticateGatewayRequest,
  authorizePrincipal,
  createErrorResponse,
  readWebSocketJoinToken,
  verifyWebSocketRoomToken,
} from "./security.js";

import type {
  FlareLobbyBindings,
  FlareLobbyConfiguration,
  FlareLobbyGatewayOptions,
  FlareLobbyGatewayWorker,
} from "./config.js";
import { FlareLobbyConfigurationError } from "./config.js";
export function createGatewayHandler<
  TEnv extends FlareLobbyBindings,
  TApp extends AnyFlareLobbyApp,
>(
  normalizedConfiguration: FlareLobbyConfiguration<TApp>,
  options?: FlareLobbyGatewayOptions<TEnv>,
): FlareLobbyGatewayWorker<TEnv> {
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
