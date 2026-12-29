import { FlareLobbyError } from "@flarelobby/core";
import { normalizeGatewayError } from "./gateway-error.js";
import type { RoomCreationRequest, RoomJoinRequest } from "./room/RoomTypes.js";
import type {
  AnyFlareLobbyApp,
  AppRoomSettings,
  FlareLobbyApp,
  Principal,
  ProtocolResult,
  RequestId,
  RoomSnapshot,
} from "@flarelobby/core";

import { encodeBase64Url } from "./base64url.js";
import { isJsonObject, isNonEmptyString } from "./json.js";
import { consumeRoomCreationRateLimit } from "./config.js";
import {
  registerCustomRoomInvitation,
  resolveCustomRoomInvitation,
} from "./custom-room-index.js";
import type { FlareLobbyBindings, FlareLobbyConfiguration } from "./config.js";
import {
  authorizeGatewayOperation,
  issueJoinToken,
  readValidatedJsonBody,
  verifyJoinToken,
} from "./security.js";
import type {
  AuthenticatedGatewayRequest,
  FlareLobbyRoomParticipantRole,
} from "./security.js";
import { DEFAULT_JOIN_TOKEN_TTL_MS } from "./room-constants.js";
import {
  readObservabilityContext,
  withObservabilityRequestId,
} from "./observability.js";
import type {
  RoomInitializationOptions,
  RoomJoinMethod,
  RoomParticipantJoinOptions,
  RoomParticipantLeaveOptions,
  RoomParticipantLeaveResult,
  RoomProcessedCommand,
} from "./room.js";

import {
  normalizeCustomRoomCreationInput,
  normalizeCustomRoomJoinInput,
  normalizeCustomRoomLeaveInput,
} from "./custom-room-input.js";
import {
  refreshReplayToken,
  restoreExistingCreationResult,
  restoreExistingJoinResult,
  restoreExistingLeaveResult,
} from "./custom-room-replay.js";
const INVITATION_CODE_LENGTH = 6;
const INVITATION_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** カスタムルーム作成要求で選択できる参加方式です。 */
export type CustomRoomJoinMethod = RoomJoinMethod;

/** カスタムルーム内の参加者役割です。 */
export type CustomRoomParticipantRole = FlareLobbyRoomParticipantRole;

/** Gateway のカスタムルーム作成入力です。省略項目は設定済みの既定値を使います。 */
export interface CustomRoomCreationInput<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  readonly requestId?: RequestId;
  readonly name?: string;
  /** `name` の説明的な入力別名です。 */
  readonly title?: string;
  readonly visibility?: "public" | "unlisted";
  /** `visibility` の説明的な入力別名です。 */
  readonly listing?: "public" | "unlisted";
  readonly joinMethod?: CustomRoomJoinMethod | "open" | "invite";
  /** `joinMethod` の入力別名です。 */
  readonly joinMode?: CustomRoomJoinMethod | "open" | "invite";
  readonly maxPlayers?: number;
  readonly maxSpectators?: number;
  /** `joinMethod: "password"` のときだけ指定します。 */
  readonly password?: string;
  readonly settings?: AppRoomSettings<TApp>;
}

/** `CustomRoomCreationInput` の説明的な別名です。 */
export type CustomRoomCreationOptions<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> = CustomRoomCreationInput<TApp>;

/** カスタムルーム作成の成功結果です。 */
export interface CustomRoomCreationResult<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  readonly roomId: string;
  /** 作成者へ割り当てられたホスト参加者の識別子です。 */
  readonly participantId?: string;
  /** 作成者の役割です。 */
  readonly role?: CustomRoomParticipantRole;
  readonly joinMethod: CustomRoomJoinMethod;
  readonly invitationCode: string | null;
  readonly joinToken: string;
  readonly websocketUrl: string;
  readonly snapshot: RoomSnapshot<TApp>;
}

/** `CustomRoomCreationResult` の説明的な別名です。 */
export type CustomRoomCreationResponse<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> = CustomRoomCreationResult<TApp>;

/** カスタムルーム参加要求です。 */
export interface CustomRoomJoinInput {
  readonly requestId?: RequestId;
  readonly roomId?: string;
  /** `roomId` の代わりに指定できる招待コードです。 */
  readonly invitationCode?: string;
  readonly role?: CustomRoomParticipantRole;
  /** `role` の説明的な入力別名です。 */
  readonly participantType?: CustomRoomParticipantRole;
  readonly password?: string;
}

/** `CustomRoomJoinInput` の説明的な別名です。 */
export type CustomRoomJoinOptions = CustomRoomJoinInput;

/** カスタムルーム参加の成功結果です。 */
export interface CustomRoomJoinResult<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  readonly roomId: string;
  readonly participantId: string;
  readonly role: CustomRoomParticipantRole;
  readonly joinToken: string;
  readonly websocketUrl: string;
  readonly snapshot: RoomSnapshot<TApp>;
}

/** `CustomRoomJoinResult` の説明的な別名です。 */
export type CustomRoomJoinResponse<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> = CustomRoomJoinResult<TApp>;

/** カスタムルーム退出要求です。 */
export interface CustomRoomLeaveInput {
  readonly requestId?: RequestId;
  readonly roomId: string;
  readonly joinToken?: string;
  /** `joinToken` の入力別名です。 */
  readonly token?: string;
  readonly participantId?: string;
  readonly role?: CustomRoomParticipantRole;
}

/** `CustomRoomLeaveInput` の説明的な別名です。 */
export type CustomRoomLeaveOptions = CustomRoomLeaveInput;

/** カスタムルーム退出の成功結果です。 */
export interface CustomRoomLeaveResult<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  readonly roomId: string;
  readonly participantId: string;
  readonly role: CustomRoomParticipantRole;
  readonly snapshot: RoomSnapshot<TApp>;
}

// RPC の公開型はアプリケーション設定の深い型引数まで展開されるため、
// Gateway の実行境界では必要な Room 操作だけを明示した薄い契約にします。
interface CustomRoomGatewayStub {
  getSnapshot(): Promise<RoomSnapshot | null>;
  getProcessedCommand(requestId: string): Promise<RoomProcessedCommand | null>;
  initializeCustomRoom(
    options: RoomInitializationOptions,
    creation: RoomCreationRequest,
  ): Promise<RoomProcessedCommand | null>;
  joinCustomRoom(
    options: RoomParticipantJoinOptions,
    request: RoomJoinRequest,
  ): Promise<RoomProcessedCommand>;
  leave(
    options: RoomParticipantLeaveOptions,
  ): Promise<RoomParticipantLeaveResult>;
}

/** `POST /v1/custom-rooms` を処理します。 */
export async function createCustomRoom<
  TEnv extends FlareLobbyBindings,
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
>(
  request: Request,
  env: TEnv,
  configuration: FlareLobbyConfiguration<TApp>,
  authenticatedRequest: AuthenticatedGatewayRequest,
): Promise<ProtocolResult<CustomRoomCreationResult<TApp>>> {
  try {
    const body = await readValidatedJsonBody(
      request,
      configuration.inputLimits.maxHttpRequestBytes,
      isJsonObject,
    );

    if (!body.ok) {
      return body;
    }

    const input = await normalizeCustomRoomCreationInput(
      request,
      body.value,
      configuration,
    );
    const observability = withObservabilityRequestId(
      authenticatedRequest.observability ?? readObservabilityContext(request),
      input.requestId,
    );
    const roomId = await deriveRoomId(
      env.FLARE_LOBBY_TOKEN_SECRET,
      authenticatedRequest.principal,
      input.requestId,
    );
    const room = env.FLARE_LOBBY_ROOMS.getByName(
      roomId,
    ) as unknown as CustomRoomGatewayStub;
    const existing = await room.getProcessedCommand(input.requestId);

    if (existing !== null) {
      const restored = restoreExistingCreationResult<TApp>(existing, input);

      if (!restored.ok) return restored;
      const result = await refreshReplayToken(
        room,
        restored.value,
        authenticatedRequest,
        env.FLARE_LOBBY_TOKEN_SECRET,
        configuration.customRooms.joinTokenTtlMs,
      );
      if (restored.value.invitationCode !== null) {
        await registerCustomRoomInvitation(
          env.FLARE_LOBBY_DB,
          restored.value.invitationCode,
          restored.value.roomId,
        );
      }

      return { ok: true, value: result };
    }

    const rateLimit = await consumeRoomCreationRateLimit(
      env,
      authenticatedRequest,
      configuration.inputLimits,
    );

    if (!rateLimit.ok) {
      return rateLimit;
    }

    const participantId = `participant-${roomId}`;
    const joinTokenTtlMs =
      configuration.customRooms.joinTokenTtlMs ?? DEFAULT_JOIN_TOKEN_TTL_MS;
    const joinToken = await issueJoinToken(env.FLARE_LOBBY_TOKEN_SECRET, {
      principal: authenticatedRequest.principal,
      roomId,
      role: "player",
      participantId,
      expiresAt: Date.now() + joinTokenTtlMs,
    });

    /* istanbul ignore next -- 有効な環境では署名発行は失敗しないため到達不能な防御です。 */
    if (!joinToken.ok) {
      return joinToken;
    }

    const invitationCode = createInvitationCode();
    const stored = await room.initializeCustomRoom(
      {
        room: {
          id: roomId,
          kind: "custom",
          invitationCode,
          visibility: input.visibility,
          settings: input.settings,
          metadata: { name: input.name },
        },
        host: {
          participantId,
          playerId: authenticatedRequest.principal.playerId,
        },
        participants: [
          {
            kind: "player",
            id: participantId,
            player: { id: authenticatedRequest.principal.playerId },
            teamId: null,
            ready: false,
          },
        ],
        maxPlayers: input.maxPlayers,
        maxSpectators: input.maxSpectators,
        joinMethod: input.joinMethod,
        ...(input.password === null ? {} : { password: input.password }),
        ...(configuration.customRooms.teams === undefined
          ? {}
          : { teams: configuration.customRooms.teams }),
        ...(configuration.customRooms.finishedRoomRetentionMs === undefined
          ? {}
          : {
              finishedRoomRetentionMs:
                configuration.customRooms.finishedRoomRetentionMs,
            }),
        ...(configuration.customRooms.resumeTokenTtlMs === undefined
          ? {}
          : { resumeTokenTtlMs: configuration.customRooms.resumeTokenTtlMs }),
        ...(configuration.customRooms.disconnectGracePeriodMs === undefined
          ? {}
          : {
              disconnectGracePeriodMs:
                configuration.customRooms.disconnectGracePeriodMs,
            }),
        ...(configuration.customRooms.eventHistoryLimit === undefined
          ? {}
          : { eventHistoryLimit: configuration.customRooms.eventHistoryLimit }),
        ...(configuration.customRooms.processedCommandRetentionMs === undefined
          ? {}
          : {
              processedCommandRetentionMs:
                configuration.customRooms.processedCommandRetentionMs,
            }),
        observability,
      },
      {
        requestId: input.requestId,
        payload: input.payload,
        joinToken: joinToken.value,
        websocketUrl: createWebSocketUrl(request, roomId),
      },
    );
    if (stored === null) throw new FlareLobbyError("CONFLICT");
    const result = restoreExistingCreationResult<TApp>(stored, input);
    if (result.ok && result.value.invitationCode !== null) {
      await registerCustomRoomInvitation(
        env.FLARE_LOBBY_DB,
        result.value.invitationCode,
        roomId,
      );
    }
    return result;
  } catch (error) {
    return {
      ok: false,
      error: normalizeGatewayError(error),
    };
  }
}

/** `POST /v1/custom-rooms/join` を処理します。 */
export async function joinCustomRoom<
  TEnv extends FlareLobbyBindings,
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
>(
  request: Request,
  env: TEnv,
  configuration: FlareLobbyConfiguration<TApp>,
  authenticatedRequest: AuthenticatedGatewayRequest,
): Promise<ProtocolResult<CustomRoomJoinResult<TApp>>> {
  try {
    const body = await readValidatedJsonBody(
      request,
      configuration.inputLimits.maxHttpRequestBytes,
      isJsonObject,
    );

    if (!body.ok) {
      return body;
    }

    const input = await normalizeCustomRoomJoinInput(request, body.value);
    const roomId = await resolveRoomIdentifier(
      env.FLARE_LOBBY_DB,
      input.roomId,
      input.invitationCode,
    );
    const payload = { ...input.payload, roomId };
    const authorization = await authorizeGatewayOperation(
      authenticatedRequest,
      configuration.authorization,
      {
        operation: input.role === "spectator" ? "spectate" : "join",
        roomId,
      },
    );

    if (!authorization.ok) {
      return authorization;
    }

    const room = env.FLARE_LOBBY_ROOMS.getByName(
      roomId,
    ) as unknown as CustomRoomGatewayStub;
    const requestId = scopeRoomRequestId(
      authenticatedRequest.principal.id,
      roomId,
      input.requestId,
    );
    const observability = withObservabilityRequestId(
      authenticatedRequest.observability ?? readObservabilityContext(request),
      input.requestId,
    );
    const stored = await room.joinCustomRoom(
      {
        gatewayPrincipal: authenticatedRequest.gatewayPrincipal,
        role: input.role,
        ...(input.invitationCode === null
          ? {}
          : { invitationCode: input.invitationCode }),
        ...(input.password === null ? {} : { password: input.password }),
        observability,
      },
      {
        requestId,
        payload,
        websocketUrl: createWebSocketUrl(request, roomId),
        joinTokenTtlMs:
          configuration.customRooms.joinTokenTtlMs ?? DEFAULT_JOIN_TOKEN_TTL_MS,
      },
    );
    const restored = restoreExistingJoinResult<TApp>(stored, roomId, payload);
    if (!restored.ok) return restored;
    return {
      ok: true,
      value: await refreshReplayToken(
        room,
        restored.value,
        authenticatedRequest,
        env.FLARE_LOBBY_TOKEN_SECRET,
        configuration.customRooms.joinTokenTtlMs,
      ),
    };
  } catch (error) {
    return {
      ok: false,
      error: normalizeGatewayError(error),
    };
  }
}

/** `POST /v1/custom-rooms/leave` を処理します。 */
export async function leaveCustomRoom<
  TEnv extends FlareLobbyBindings,
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
>(
  request: Request,
  env: TEnv,
  configuration: FlareLobbyConfiguration<TApp>,
  authenticatedRequest: AuthenticatedGatewayRequest,
): Promise<ProtocolResult<CustomRoomLeaveResult<TApp>>> {
  try {
    const body = await readValidatedJsonBody(
      request,
      configuration.inputLimits.maxHttpRequestBytes,
      isJsonObject,
    );

    if (!body.ok) {
      return body;
    }

    const input = normalizeCustomRoomLeaveInput(request, body.value);
    const token = input.joinToken;
    const claims = await verifyJoinToken(env.FLARE_LOBBY_TOKEN_SECRET, token, {
      principal: authenticatedRequest.principal,
      roomId: input.roomId,
      ...(input.role === null ? {} : { role: input.role }),
      ...(input.participantId === null
        ? {}
        : { participantId: input.participantId }),
    });

    if (!claims.ok || claims.value.participantId === undefined) {
      return {
        ok: false,
        error: claims.ok
          ? new FlareLobbyError("UNAUTHENTICATED")
          : claims.error,
      };
    }

    const authorization = await authorizeGatewayOperation(
      authenticatedRequest,
      configuration.authorization,
      {
        operation: claims.value.role === "spectator" ? "spectate" : "join",
        roomId: input.roomId,
      },
    );

    if (!authorization.ok) {
      return authorization;
    }

    const room = env.FLARE_LOBBY_ROOMS.getByName(
      input.roomId,
    ) as unknown as CustomRoomGatewayStub;
    const requestId = scopeRoomRequestId(
      authenticatedRequest.principal.id,
      input.roomId,
      input.requestId,
    );
    const observability = withObservabilityRequestId(
      authenticatedRequest.observability ?? readObservabilityContext(request),
      input.requestId,
    );
    const payload = {
      ...input.payload,
      participantId: claims.value.participantId,
      role: claims.value.role,
    };
    const existing = await room.getProcessedCommand(requestId);

    if (existing !== null) {
      return restoreExistingLeaveResult<TApp>(existing, input.roomId, payload);
    }

    const left = await room.leave({
      gatewayPrincipal: authenticatedRequest.gatewayPrincipal,
      participantId: claims.value.participantId,
      role: claims.value.role,
      requestId,
      requestPayload: payload,
      observability,
    });

    return {
      ok: true,
      value: {
        roomId: input.roomId,
        participantId: left.participantId,
        role: left.role,
        snapshot: left.snapshot as RoomSnapshot<TApp>,
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: normalizeGatewayError(error),
    };
  }
}

async function resolveRoomIdentifier(
  database: D1Database,
  roomId: string | null,
  invitationCode: string | null,
): Promise<string> {
  if (roomId !== null) {
    return roomId;
  }

  /* istanbul ignore next -- 前段で両欠落を拒否済みのため、到達不能な防御です。 */
  if (invitationCode === null) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const resolved = await resolveCustomRoomInvitation(database, invitationCode);

  if (resolved === null) {
    throw new FlareLobbyError("FORBIDDEN", {
      message: "招待コードが正しくありません。",
    });
  }

  return resolved;
}

function scopeRoomRequestId(
  principalId: string,
  roomId: string,
  requestId: RequestId,
): string {
  return `custom-room:${principalId}:${roomId}:${requestId}`;
}

async function deriveRoomId(
  tokenSecret: string,
  principal: Principal,
  requestId: RequestId,
): Promise<string> {
  /* istanbul ignore next -- シークレットは起動時に検証済みのため、空文字は起きない防御です。 */
  if (!isNonEmptyString(tokenSecret)) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(tokenSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(
      `flarelobby-room-id-v1:${principal.id}:${requestId}`,
    ),
  );

  return `room_${encodeBase64Url(new Uint8Array(digest))}`;
}

function createInvitationCode(): string {
  const bytes = new Uint8Array(INVITATION_CODE_LENGTH);
  crypto.getRandomValues(bytes);

  return Array.from(
    bytes,
    (byte) => INVITATION_CODE_ALPHABET[byte % INVITATION_CODE_ALPHABET.length],
  ).join("");
}

function createWebSocketUrl(request: Request, roomId: string): string {
  const url = new URL(
    `/v1/custom-rooms/${encodeURIComponent(roomId)}/ws`,
    request.url,
  );
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
