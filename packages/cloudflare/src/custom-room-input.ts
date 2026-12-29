import { FlareLobbyError } from "@flarelobby/core";

import type { AnyFlareLobbyApp, JsonObject, RequestId } from "@flarelobby/core";

import { encodeBase64Url } from "./base64url.js";
import { isJsonObject, isNonEmptyString } from "./json.js";

import type { FlareLobbyConfiguration } from "./config.js";

import type {
  CustomRoomJoinMethod,
  CustomRoomParticipantRole,
} from "./custom-room.js";
const DEFAULT_ROOM_NAME = "ルーム";
const MAX_REQUEST_ID_LENGTH = 128;
const MAX_ROOM_NAME_LENGTH = 80;
const MAX_PASSWORD_LENGTH = 128;
const JOIN_ROOM_ROUTE_PATTERN = /^\/v1\/custom-rooms\/([^/]+)\/join$/u;
const LEAVE_ROOM_ROUTE_PATTERN = /^\/v1\/custom-rooms\/([^/]+)\/leave$/u;

interface NormalizedCustomRoomCreationInput {
  readonly requestId: RequestId;
  readonly name: string;
  readonly visibility: "public" | "unlisted";
  readonly joinMethod: CustomRoomJoinMethod;
  readonly maxPlayers: number;
  readonly maxSpectators: number;
  readonly password: string | null;
  readonly passwordFingerprint: string | null;
  readonly settings: JsonObject;
  readonly payload: JsonObject;
}

interface NormalizedCustomRoomJoinInput {
  readonly requestId: RequestId;
  readonly roomId: string | null;
  readonly invitationCode: string | null;
  readonly role: CustomRoomParticipantRole;
  readonly password: string | null;
  readonly payload: JsonObject;
}

interface NormalizedCustomRoomLeaveInput {
  readonly requestId: RequestId;
  readonly roomId: string;
  readonly joinToken: string;
  readonly participantId: string | null;
  readonly role: CustomRoomParticipantRole | null;
  readonly payload: JsonObject;
}

export async function normalizeCustomRoomJoinInput(
  request: Request,
  value: JsonObject,
): Promise<NormalizedCustomRoomJoinInput> {
  const requestId = normalizeRequestId(request, value);
  let roomId = normalizeOptionalIdentifier(value["roomId"]);
  let invitationCode = normalizeOptionalInvitationCode(value["invitationCode"]);
  const routeIdentifier = getRoomRouteIdentifier(request, "join");

  if (roomId === null && invitationCode === null && routeIdentifier !== null) {
    if (routeIdentifier.startsWith("room_")) {
      roomId = routeIdentifier;
    } else {
      invitationCode = normalizeInvitationCode(routeIdentifier);
    }
  }

  if (roomId === null && invitationCode === null) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "roomId または invitationCode を指定してください。",
    });
  }

  const bodyRole = value["role"];
  const aliasRole = value["participantType"];

  if (
    bodyRole !== undefined &&
    aliasRole !== undefined &&
    bodyRole !== aliasRole
  ) {
    throw new FlareLobbyError("CONFLICT", {
      message: "role と participantType が一致しません。",
    });
  }

  const role = normalizeParticipantRole(bodyRole ?? aliasRole ?? "player");
  const password =
    value["password"] === undefined
      ? null
      : normalizeRoomPassword(value["password"]);
  const passwordFingerprint =
    password === null ? null : await createPasswordFingerprint(password);

  return {
    requestId,
    roomId,
    invitationCode,
    role,
    password,
    payload: {
      requestId,
      roomId,
      invitationCode,
      role,
      passwordFingerprint,
    },
  };
}

export function normalizeCustomRoomLeaveInput(
  request: Request,
  value: JsonObject,
): NormalizedCustomRoomLeaveInput {
  const requestId = normalizeRequestId(request, value);
  const routeRoomId = getRoomRouteIdentifier(request, "leave");
  const roomId = normalizeOptionalIdentifier(value["roomId"]) ?? routeRoomId;

  if (roomId === null) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "退出には roomId が必要です。",
    });
  }

  const tokenValue =
    value["joinToken"] === undefined ? value["token"] : value["joinToken"];
  const authorization = request.headers.get("authorization");
  const bearerToken =
    tokenValue === undefined && authorization?.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : tokenValue;

  if (!isNonEmptyString(bearerToken)) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "退出には joinToken が必要です。",
    });
  }

  const participantId = normalizeOptionalIdentifier(value["participantId"]);
  const roleValue = value["role"];
  const role =
    roleValue === undefined ? null : normalizeParticipantRole(roleValue);

  return {
    requestId,
    roomId,
    joinToken: bearerToken,
    participantId,
    role,
    payload: {
      requestId,
      roomId,
      participantId,
      role,
    },
  };
}

function normalizeRequestId(request: Request, value: JsonObject): RequestId {
  const bodyRequestId = value["requestId"];
  const headerRequestId = request.headers.get("Idempotency-Key");

  if (
    bodyRequestId !== undefined &&
    (!isNonEmptyString(bodyRequestId) ||
      bodyRequestId.length > MAX_REQUEST_ID_LENGTH)
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `requestId は 1 文字以上 ${MAX_REQUEST_ID_LENGTH} 文字以下の文字列で指定してください。`,
    });
  }

  if (
    headerRequestId !== null &&
    (!isNonEmptyString(headerRequestId) ||
      headerRequestId.length > MAX_REQUEST_ID_LENGTH)
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `Idempotency-Key は 1 文字以上 ${MAX_REQUEST_ID_LENGTH} 文字以下の文字列で指定してください。`,
    });
  }

  if (
    bodyRequestId !== undefined &&
    headerRequestId !== null &&
    bodyRequestId !== headerRequestId
  ) {
    throw new FlareLobbyError("CONFLICT", {
      message: "requestId と Idempotency-Key が一致しません。",
    });
  }

  return bodyRequestId ?? headerRequestId ?? crypto.randomUUID();
}

function normalizeOptionalIdentifier(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }

  if (!isNonEmptyString(value) || value.length > 256) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return value.trim();
}

function normalizeOptionalInvitationCode(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }

  return normalizeInvitationCode(value);
}

function normalizeInvitationCode(value: unknown): string {
  if (!isNonEmptyString(value) || value.length > 128) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return value.trim().toUpperCase();
}

function normalizeParticipantRole(value: unknown): CustomRoomParticipantRole {
  if (value !== "player" && value !== "spectator") {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "role は player または spectator で指定してください。",
    });
  }

  return value;
}

function getRoomRouteIdentifier(
  request: Request,
  operation: "join" | "leave",
): string | null {
  const routePattern =
    operation === "join" ? JOIN_ROOM_ROUTE_PATTERN : LEAVE_ROOM_ROUTE_PATTERN;
  const match = routePattern.exec(new URL(request.url).pathname);

  if (match?.[1] === undefined) {
    return null;
  }

  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }
}

export async function normalizeCustomRoomCreationInput<
  TApp extends AnyFlareLobbyApp,
>(
  request: Request,
  value: JsonObject,
  configuration: FlareLobbyConfiguration<TApp>,
): Promise<NormalizedCustomRoomCreationInput> {
  const requestId = normalizeRequestId(request, value);
  const rawName = value["name"] === undefined ? value["title"] : value["name"];
  const name =
    rawName === undefined ? DEFAULT_ROOM_NAME : normalizeRoomName(rawName);
  const rawVisibility =
    value["visibility"] === undefined ? value["listing"] : value["visibility"];
  const visibility = normalizeVisibility(rawVisibility);
  const rawJoinMethod =
    value["joinMethod"] === undefined ? value["joinMode"] : value["joinMethod"];
  const joinMethod = normalizeJoinMethod(rawJoinMethod);
  const password =
    value["password"] === undefined
      ? null
      : normalizeRoomPassword(value["password"]);

  if (joinMethod === "password" && password === null) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "パスワード方式ではパスワードが必要です。",
    });
  }

  if (joinMethod !== "password" && password !== null) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "パスワード方式以外ではパスワードを指定できません。",
    });
  }

  const passwordFingerprint =
    password === null ? null : await createPasswordFingerprint(password);
  const maxPlayers = normalizeMaxPlayers(
    value["maxPlayers"],
    configuration.customRooms.maxPlayers,
  );
  const configuredMaxSpectators = configuration.customRooms.maxSpectators;
  const maxSpectators = normalizeMaxSpectators(
    value["maxSpectators"],
    configuredMaxSpectators ?? 0,
    configuredMaxSpectators,
  );
  const settings = normalizeSettings(
    value["settings"],
    configuration.customRooms.defaultSettings,
  );

  return {
    requestId,
    name,
    visibility,
    joinMethod,
    maxPlayers,
    maxSpectators,
    password,
    passwordFingerprint,
    settings,
    payload: {
      requestId,
      name,
      visibility,
      joinMethod,
      maxPlayers,
      maxSpectators,
      passwordFingerprint,
      settings,
    },
  };
}

function normalizeRoomName(value: unknown): string {
  if (!isNonEmptyString(value)) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `name は 1 文字以上 ${MAX_ROOM_NAME_LENGTH} 文字以下の文字列で指定してください。`,
    });
  }

  const name = value.trim();

  if (name.length > MAX_ROOM_NAME_LENGTH) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `name は 1 文字以上 ${MAX_ROOM_NAME_LENGTH} 文字以下の文字列で指定してください。`,
    });
  }

  return name;
}

function normalizeVisibility(value: unknown): "public" | "unlisted" {
  if (value === undefined) {
    return "public";
  }

  if (value !== "public" && value !== "unlisted") {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "visibility は public または unlisted で指定してください。",
    });
  }

  return value;
}

function normalizeJoinMethod(value: unknown): CustomRoomJoinMethod {
  if (value === undefined || value === "public" || value === "open") {
    return "public";
  }

  if (value === "invitation" || value === "invite") {
    return "invitation";
  }

  if (value === "password") {
    return "password";
  }

  throw new FlareLobbyError("INVALID_PAYLOAD", {
    message:
      "joinMethod は public、invitation、password のいずれかで指定してください。",
  });
}

function normalizeRoomPassword(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_PASSWORD_LENGTH
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `password は 1 文字以上 ${MAX_PASSWORD_LENGTH} 文字以下の文字列で指定してください。`,
    });
  }

  return value;
}

function normalizeMaxPlayers(
  value: unknown,
  configuredMaximum: number,
): number {
  const maxPlayers = value === undefined ? configuredMaximum : value;

  if (!isPositiveSafeInteger(maxPlayers) || maxPlayers > configuredMaximum) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `maxPlayers は 1 以上 ${configuredMaximum} 以下の整数で指定してください。`,
    });
  }

  return maxPlayers;
}

function normalizeMaxSpectators(
  value: unknown,
  defaultValue: number,
  configuredMaximum: number | undefined,
): number {
  const maxSpectators = value === undefined ? defaultValue : value;

  if (
    !isNonNegativeSafeInteger(maxSpectators) ||
    (configuredMaximum !== undefined && maxSpectators > configuredMaximum)
  ) {
    const maximumMessage =
      configuredMaximum === undefined
        ? "0 以上"
        : `0 以上 ${configuredMaximum} 以下`;
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `maxSpectators は ${maximumMessage}の整数で指定してください。`,
    });
  }

  return maxSpectators;
}

function normalizeSettings(
  value: unknown,
  defaultSettings: unknown,
): JsonObject {
  const settings = value === undefined ? defaultSettings : value;

  if (!isJsonObject(settings)) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "settings は JSON オブジェクトで指定してください。",
    });
  }

  return settings;
}

async function createPasswordFingerprint(password: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(password),
  );

  return encodeBase64Url(new Uint8Array(digest));
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
