import { FlareLobbyError } from "@flarelobby/core";

import type {
  AnyFlareLobbyApp,
  JsonObject,
  JsonValue,
  ProtocolResult,
  RoomSnapshot,
} from "@flarelobby/core";

import { isJsonObject, isNonEmptyString } from "./json.js";

import { issueJoinToken, verifyJoinToken } from "./security.js";
import type { AuthenticatedGatewayRequest } from "./security.js";
import { DEFAULT_JOIN_TOKEN_TTL_MS } from "./room-constants.js";

import type { RoomProcessedCommand, RoomParticipantRole } from "./room.js";

import type {
  CustomRoomJoinResult,
  CustomRoomCreationResult,
  CustomRoomLeaveResult,
} from "./custom-room.js";
import {
  isRoomParticipantRole,
  parseParticipantLeaveResult,
} from "./room/RoomInput.js";
const CUSTOM_ROOM_CREATE_COMMAND = "custom_room.create";
const CUSTOM_ROOM_JOIN_COMMAND = "custom_room.join";
const CUSTOM_ROOM_LEAVE_COMMAND = "custom_room.leave";
export async function refreshReplayToken<
  T extends {
    roomId: string;
    joinToken: string;
    participantId?: string;
    role?: RoomParticipantRole;
  },
>(
  room: { getSnapshot(): Promise<RoomSnapshot | null> },
  result: T,
  auth: AuthenticatedGatewayRequest,
  secret: string,
  ttlMs = DEFAULT_JOIN_TOKEN_TTL_MS,
): Promise<T> {
  const { roomId, participantId, role } = result;
  if (!participantId || !role) throw new FlareLobbyError("CONFLICT");
  const binding = { principal: auth.principal, roomId, participantId, role };
  if ((await verifyJoinToken(secret, result.joinToken, binding)).ok)
    return result;
  const snapshot = await room.getSnapshot();
  if (
    !snapshot ||
    snapshot.state.status === "finished" ||
    !snapshot.participants.some(
      (p) =>
        p.id === participantId &&
        p.kind === role &&
        p.player.id === auth.principal.playerId,
    )
  )
    throw new FlareLobbyError("FORBIDDEN");
  const renewed = await issueJoinToken(secret, {
    ...binding,
    expiresAt: Date.now() + ttlMs,
  });
  if (!renewed.ok) throw renewed.error;
  return { ...result, joinToken: renewed.value, snapshot };
}

export function restoreExistingJoinResult<TApp extends AnyFlareLobbyApp>(
  existing: RoomProcessedCommand,
  roomId: string,
  payload: JsonObject,
): ProtocolResult<CustomRoomJoinResult<TApp>> {
  if (
    existing.command !== CUSTOM_ROOM_JOIN_COMMAND ||
    JSON.stringify(existing.payload) !== JSON.stringify(payload)
  ) {
    return {
      ok: false,
      error: new FlareLobbyError("CONFLICT", {
        message: "同じ requestId に異なる参加条件を指定できません。",
      }),
    };
  }

  const result = parseJoinResult<TApp>(existing.result);

  if (result.ok && result.value.roomId !== roomId) {
    /* istanbul ignore next -- 要求識別子は主体・ルームで有効範囲化されるため、他ルームの結果は参照されない防御です。 */
    return {
      ok: false,
      error: new FlareLobbyError("CONFLICT"),
    };
  }

  return result;
}

export function restoreExistingLeaveResult<TApp extends AnyFlareLobbyApp>(
  existing: RoomProcessedCommand,
  roomId: string,
  payload: JsonObject,
): ProtocolResult<CustomRoomLeaveResult<TApp>> {
  if (
    existing.command !== CUSTOM_ROOM_LEAVE_COMMAND ||
    JSON.stringify(existing.payload) !== JSON.stringify(payload)
  ) {
    return {
      ok: false,
      error: new FlareLobbyError("CONFLICT", {
        message: "同じ requestId に異なる退出条件を指定できません。",
      }),
    };
  }

  const left = parseParticipantLeaveResult(existing.result);

  return {
    ok: true,
    value: {
      roomId,
      participantId: left.participantId,
      role: left.role,
      snapshot: left.snapshot as RoomSnapshot<TApp>,
    },
  };
}

function parseJoinResult<TApp extends AnyFlareLobbyApp>(
  value: JsonValue,
): ProtocolResult<CustomRoomJoinResult<TApp>> {
  if (
    !isJsonObject(value) ||
    !isNonEmptyString(value["roomId"]) ||
    !isNonEmptyString(value["participantId"]) ||
    !isNonEmptyString(value["joinToken"]) ||
    !isNonEmptyString(value["websocketUrl"]) ||
    !isRoomParticipantRole(value["role"]) ||
    !isJsonObject(value["snapshot"])
  ) {
    return {
      ok: false,
      error: new FlareLobbyError("CONNECTION_FAILED"),
    };
  }

  return {
    ok: true,
    value: value as unknown as CustomRoomJoinResult<TApp>,
  };
}

export function restoreExistingCreationResult<TApp extends AnyFlareLobbyApp>(
  existing: {
    readonly command: string;
    readonly payload: JsonValue;
    readonly result: JsonValue;
  },
  input: { readonly payload: JsonObject },
): ProtocolResult<CustomRoomCreationResult<TApp>> {
  if (existing.command !== CUSTOM_ROOM_CREATE_COMMAND) {
    /* istanbul ignore next -- 要求識別子は主体・ルームで有効範囲化されるため、他操作の結果は参照されない防御です。 */
    return {
      ok: false,
      error: new FlareLobbyError("CONFLICT", {
        message: "同じ requestId は別の操作へ再利用できません。",
      }),
    };
  }

  if (JSON.stringify(existing.payload) !== JSON.stringify(input.payload)) {
    return {
      ok: false,
      error: new FlareLobbyError("CONFLICT", {
        message: "同じ requestId に異なる作成条件を指定できません。",
      }),
    };
  }

  return parseCreationResult<TApp>(existing.result);
}

function parseCreationResult<TApp extends AnyFlareLobbyApp>(
  value: JsonValue,
): ProtocolResult<CustomRoomCreationResult<TApp>> {
  if (
    !isJsonObject(value) ||
    !isNonEmptyString(value["roomId"]) ||
    !isNonEmptyString(value["joinToken"]) ||
    !isNonEmptyString(value["websocketUrl"]) ||
    (value["joinMethod"] !== "public" &&
      value["joinMethod"] !== "invitation" &&
      value["joinMethod"] !== "password") ||
    (value["invitationCode"] !== null &&
      !isNonEmptyString(value["invitationCode"])) ||
    !isJsonObject(value["snapshot"])
  ) {
    return {
      ok: false,
      error: new FlareLobbyError("CONNECTION_FAILED"),
    };
  }

  return {
    ok: true,
    value: value as unknown as CustomRoomCreationResult<TApp>,
  };
}
