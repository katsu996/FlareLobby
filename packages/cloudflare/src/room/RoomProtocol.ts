import { FlareLobbyError, PROTOCOL_VERSION } from "@flarelobby/core";
import type {
  JsonObject,
  JsonValue,
  RoomSnapshot,
  ProtocolResult,
  ServerEventEnvelope,
} from "@flarelobby/core";
import { isJsonObject } from "../json.js";
import { FLARE_LOBBY_WEBSOCKET_PROTOCOL } from "../security.js";
import type {
  RoomParticipantRole,
  RoomWebSocketAttachment,
  RoomResumeHandshake,
} from "./RoomTypes.js";
import {
  ROOM_SNAPSHOT_EVENT,
  ROOM_WEBSOCKET_ATTACHMENT_VERSION,
  ROOM_WEBSOCKET_TAG_PREFIX,
  PARTICIPANT_WEBSOCKET_TAG_PREFIX,
  PRINCIPAL_WEBSOCKET_TAG_PREFIX,
  ROLE_WEBSOCKET_TAG_PREFIX,
  RESUME_WEBSOCKET_TAG_PREFIX,
} from "./RoomConstants.js";
import {
  normalizeRequestIdentifier,
  isRoomParticipantRole,
  isRecord,
  isNonEmptyString,
  isPositiveSafeInteger,
  isValidTimestamp,
} from "./RoomInput.js";

/** ルーム単位の Hibernation WebSocket を検索するタグです。 */
export function getRoomWebSocketTag(roomId: string): string {
  return `${ROOM_WEBSOCKET_TAG_PREFIX}${roomId}`;
}

/** 参加者単位の Hibernation WebSocket を検索するタグです。 */
export function getParticipantWebSocketTag(participantId: string): string {
  return `${PARTICIPANT_WEBSOCKET_TAG_PREFIX}${participantId}`;
}

/** 主体単位の Hibernation WebSocket を検索するタグです。 */
export function getPrincipalWebSocketTag(principalId: string): string {
  return `${PRINCIPAL_WEBSOCKET_TAG_PREFIX}${principalId}`;
}

/** WebSocket の役割単位で接続を検索するタグです。 */
export function getRoleWebSocketTag(role: RoomParticipantRole): string {
  return `${ROLE_WEBSOCKET_TAG_PREFIX}${role}`;
}

/** WebSocket の再開識別子を検索するタグです。 */
export function getResumeWebSocketTag(resumeId: string): string {
  return `${RESUME_WEBSOCKET_TAG_PREFIX}${resumeId}`;
}

export function getWebSocketRoomId(request: Request): string | null {
  const match = /^\/v1\/custom-rooms\/([^/]+)\/ws$/u.exec(
    new URL(request.url).pathname,
  );

  if (match?.[1] === undefined) {
    return null;
  }

  try {
    const roomId = decodeURIComponent(match[1]);
    return isNonEmptyString(roomId) ? roomId : null;
  } catch {
    return null;
  }
}

export function hasWebSocketProtocol(request: Request): boolean {
  return (
    request.headers
      .get("Sec-WebSocket-Protocol")
      ?.split(",")
      .some((protocol) => protocol.trim() === FLARE_LOBBY_WEBSOCKET_PROTOCOL) ??
    false
  );
}

export function readPositiveHeader(
  value: string | null,
  fallback: number,
): number {
  if (value === null || !/^\d+$/u.test(value)) {
    return fallback;
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function createWebSocketTags(
  attachment: RoomWebSocketAttachment,
): string[] {
  return [
    getRoomWebSocketTag(attachment.roomId),
    getParticipantWebSocketTag(attachment.participantId),
    getPrincipalWebSocketTag(attachment.principal.id),
    getRoleWebSocketTag(attachment.role),
    getResumeWebSocketTag(attachment.resumeId),
  ];
}

export function readWebSocketAttachment(
  webSocket: WebSocket,
): RoomWebSocketAttachment | null {
  let value: unknown;

  try {
    value = webSocket.deserializeAttachment();
  } catch {
    return null;
  }

  if (
    !isRecord(value) ||
    value["version"] !== ROOM_WEBSOCKET_ATTACHMENT_VERSION
  ) {
    return null;
  }

  const principal = value["principal"];
  const roomId = value["roomId"];
  const participantId = value["participantId"];
  const role = value["role"];
  const connectedAt = value["connectedAt"];
  const resumeId = value["resumeId"];
  const connectionGeneration = value["connectionGeneration"];
  const maxWebSocketMessageBytes = value["maxWebSocketMessageBytes"];
  const maxMessagesPerMinute = value["maxMessagesPerMinute"];

  if (
    !isRecord(principal) ||
    !isNonEmptyString(principal["id"]) ||
    !isNonEmptyString(principal["playerId"]) ||
    !isNonEmptyString(roomId) ||
    !isNonEmptyString(participantId) ||
    !isRoomParticipantRole(role) ||
    !isValidTimestamp(connectedAt) ||
    !isNonEmptyString(resumeId) ||
    !isNonEmptyString(connectionGeneration) ||
    !isPositiveSafeInteger(maxWebSocketMessageBytes) ||
    !isPositiveSafeInteger(maxMessagesPerMinute)
  ) {
    return null;
  }

  return Object.freeze({
    version: ROOM_WEBSOCKET_ATTACHMENT_VERSION,
    roomId,
    principal: Object.freeze({
      id: principal["id"],
      playerId: principal["playerId"],
    }),
    participantId,
    role,
    connectedAt,
    resumeId,
    connectionGeneration,
    hostAllowed: value["hostAllowed"] === true,
    maxWebSocketMessageBytes,
    maxMessagesPerMinute,
  });
}

export function createRoomSnapshotEvent(
  snapshot: RoomSnapshot,
  resume?: RoomResumeHandshake,
): ServerEventEnvelope {
  const payload =
    resume === undefined
      ? snapshot
      : {
          ...snapshot,
          resumeToken: resume.resumeToken,
          resumeTokenExpiresAt: resume.resumeTokenExpiresAt,
          resume,
        };

  return {
    protocolVersion: PROTOCOL_VERSION,
    kind: "event",
    event: ROOM_SNAPSHOT_EVENT,
    revision: snapshot.revision,
    payload: payload as unknown as JsonValue,
  };
}

export function readLastRevision(
  request: Request,
): ProtocolResult<number | null> {
  const url = new URL(request.url);
  const queryValue =
    url.searchParams.get("lastRevision") ?? url.searchParams.get("revision");
  const headerValue = request.headers.get("x-flarelobby-last-revision");

  if (
    queryValue !== null &&
    headerValue !== null &&
    queryValue !== headerValue
  ) {
    return {
      ok: false,
      error: new FlareLobbyError("INVALID_PAYLOAD"),
    };
  }

  const value = queryValue ?? headerValue;

  if (value === null) {
    return { ok: true, value: null };
  }

  if (!/^\d+$/u.test(value)) {
    return {
      ok: false,
      error: new FlareLobbyError("INVALID_PAYLOAD"),
    };
  }

  const revision = Number(value);

  if (!Number.isSafeInteger(revision) || revision < 0) {
    return {
      ok: false,
      error: new FlareLobbyError("INVALID_PAYLOAD"),
    };
  }

  return { ok: true, value: revision };
}

export function scopeWebSocketRequestId(
  principalId: string,
  requestId: string,
): string {
  return normalizeRequestIdentifier(`websocket:${principalId}:${requestId}`);
}

export function requireJsonObject(value: unknown): JsonObject {
  if (!isJsonObject(value)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return value;
}

export function optionalString(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!isNonEmptyString(value)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return value;
}

export function closeWebSocketSafely(
  webSocket: WebSocket,
  code: number,
  reason: string,
): void {
  try {
    if (webSocket.readyState !== 3) {
      webSocket.close(code, reason);
    }
  } catch {
    // すでに閉じた WebSocket の例外は公開しません。
  }
}

export function normalizeWebSocketError(
  error: unknown,
  requestId?: string,
): FlareLobbyError {
  if (error instanceof FlareLobbyError) {
    return error.requestId === undefined && requestId !== undefined
      ? new FlareLobbyError(error.code, {
          message: error.message,
          requestId,
        })
      : error;
  }

  return new FlareLobbyError(
    "CONNECTION_FAILED",
    requestId === undefined ? {} : { requestId },
  );
}
