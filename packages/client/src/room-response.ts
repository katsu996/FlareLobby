import {
  FlareLobbyError,
  type AnyFlareLobbyApp,
  type RoomSnapshot,
} from "@flarelobby/core";
import { isNonEmptyString, isRecord, deepFreeze } from "./internal.js";
import type {
  RoomConnectionResult,
  CustomRoomJoinMethod,
  CustomRoomListPage,
  CustomRoomSummary,
} from "./custom-room.js";

function isCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isParticipant(value: unknown): boolean {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value["id"]) ||
    !isRecord(value["player"]) ||
    !isNonEmptyString(value["player"]["id"])
  )
    return false;
  return (
    value["kind"] === "spectator" ||
    (value["kind"] === "player" &&
      typeof value["ready"] === "boolean" &&
      (value["teamId"] === null || isNonEmptyString(value["teamId"])))
  );
}

function isState(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const status = value["status"];
  if (status === "waiting") return true;
  const at =
    status === "preparing"
      ? value["preparationStartedAt"]
      : status === "in_progress"
        ? value["startedAt"]
        : status === "finished"
          ? value["finishedAt"]
          : undefined;
  return isNonEmptyString(at) && Number.isFinite(Date.parse(at));
}

export function isRoomSnapshot<TApp extends AnyFlareLobbyApp>(
  value: unknown,
  expectedId?: string,
): value is RoomSnapshot<TApp> {
  if (
    !isRecord(value) ||
    !isCount(value["revision"]) ||
    !isState(value["state"]) ||
    !Array.isArray(value["participants"]) ||
    !value["participants"].every(isParticipant) ||
    !Array.isArray(value["teams"]) ||
    !value["teams"].every(
      (team) => isRecord(team) && isNonEmptyString(team["id"]),
    )
  )
    return false;
  const room = value["room"];
  if (
    !isRecord(room) ||
    !isNonEmptyString(room["id"]) ||
    (expectedId !== undefined && room["id"] !== expectedId) ||
    !isRecord(room["settings"]) ||
    !isRecord(room["metadata"])
  )
    return false;
  if (room["kind"] === "match") {
    const pool = room["pool"];
    return (
      isNonEmptyString(room["matchId"]) &&
      isRecord(pool) &&
      ["id", "gameId", "seasonId", "mode", "region"].every((key) =>
        isNonEmptyString(pool[key]),
      )
    );
  }
  const host = value["host"];
  return (
    room["kind"] === "custom" &&
    (room["visibility"] === "public" || room["visibility"] === "unlisted") &&
    isNonEmptyString(room["invitationCode"]) &&
    isRecord(host) &&
    isNonEmptyString(host["participantId"]) &&
    isNonEmptyString(host["playerId"])
  );
}

export function parseJoinResult<TApp extends AnyFlareLobbyApp>(
  value: unknown,
): RoomConnectionResult<TApp> {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value["roomId"]) ||
    !isNonEmptyString(value["participantId"]) ||
    (value["role"] !== "player" && value["role"] !== "spectator") ||
    !isNonEmptyString(value["joinToken"]) ||
    !isNonEmptyString(value["websocketUrl"]) ||
    !isRoomSnapshot<TApp>(value["snapshot"], value["roomId"]) ||
    value["snapshot"].room.kind !== "custom"
  )
    throw new FlareLobbyError("CONNECTION_FAILED");
  return value as unknown as RoomConnectionResult<TApp>;
}

export function parseCreationResult<TApp extends AnyFlareLobbyApp>(
  value: unknown,
): RoomConnectionResult<TApp> {
  const result = parseJoinResult<TApp>(value);
  if (
    !isRecord(value) ||
    result.role !== "player" ||
    !isCustomRoomJoinMethod(value["joinMethod"]) ||
    (value["invitationCode"] !== null &&
      !isNonEmptyString(value["invitationCode"]))
  )
    throw new FlareLobbyError("CONNECTION_FAILED");
  return result;
}

function isSummary(room: unknown): boolean {
  if (!isRecord(room)) return false;
  const status = room["state"];
  return (
    isNonEmptyString(room["id"]) &&
    room["kind"] === "custom" &&
    room["visibility"] === "public" &&
    (status === "waiting" ||
      status === "preparing" ||
      status === "in_progress" ||
      status === "finished") &&
    isCount(room["playerCount"]) &&
    isCount(room["maxPlayers"]) &&
    (room["roomId"] === undefined || room["roomId"] === room["id"]) &&
    (room["joinMethod"] === undefined ||
      isCustomRoomJoinMethod(room["joinMethod"])) &&
    (room["requiresPassword"] === undefined ||
      typeof room["requiresPassword"] === "boolean") &&
    ["mode", "region"].every(
      (key) => room[key] == null || typeof room[key] === "string",
    ) &&
    [
      "spectatorCount",
      "maxSpectators",
      "availableSlots",
      "availableSpectatorSlots",
      "revision",
      "createdAt",
      "updatedAt",
    ].every((key) => room[key] === undefined || isCount(room[key])) &&
    (room["name"] === undefined || typeof room["name"] === "string") &&
    ["settings", "metadata"].every(
      (key) => room[key] === undefined || isRecord(room[key]),
    )
  );
}

export function parseListPage<TApp extends AnyFlareLobbyApp>(
  value: unknown,
): CustomRoomListPage<TApp> {
  if (!isRecord(value)) throw new FlareLobbyError("CONNECTION_FAILED");
  const rooms = value["rooms"] ?? value["items"];
  const nextCursor = value["nextCursor"] ?? value["cursor"] ?? null;
  if (
    !Array.isArray(rooms) ||
    !rooms.every(isSummary) ||
    (nextCursor !== null && !isNonEmptyString(nextCursor))
  )
    throw new FlareLobbyError("CONNECTION_FAILED");
  return deepFreeze({
    rooms: rooms as readonly CustomRoomSummary<TApp>[],
    nextCursor,
  });
}

function isCustomRoomJoinMethod(value: unknown): value is CustomRoomJoinMethod {
  return value === "public" || value === "invitation" || value === "password";
}
