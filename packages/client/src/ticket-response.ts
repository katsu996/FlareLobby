import {
  FlareLobbyError,
  type AnyFlareLobbyApp,
  type Timestamp,
} from "@flarelobby/core";
import { deepFreeze, isNonEmptyString, isRecord } from "./internal.js";
import { isRoomSnapshot } from "./room-response.js";
import type { MatchmakingTicketSnapshot } from "./matchmaking.js";
import type { RoomConnectionResult } from "./custom-room.js";

export interface MatchmakingTicketEventPayload<TApp extends AnyFlareLobbyApp> {
  readonly ticket: MatchmakingTicketSnapshot<TApp>;
  readonly waitingCount: number;
  readonly activeCount: number;
  readonly sequence: number;
  readonly occurredAt: Timestamp;
  readonly searchWidth?: number;
  readonly connection?: MatchRoomConnection<TApp>;
}

export interface MatchRoomConnection<TApp extends AnyFlareLobbyApp> {
  readonly roomId: string;
  readonly participantId: string;
  readonly role: "player";
  readonly joinToken: string;
  readonly websocketUrl: string;
  readonly snapshot: RoomConnectionResult<TApp>["snapshot"];
}

export interface ParsedTicketEnvelope<TApp extends AnyFlareLobbyApp> {
  readonly ticket: MatchmakingTicketSnapshot<TApp>;
  readonly connection?: MatchRoomConnection<TApp>;
}

export function parseTicketEnvelope<TApp extends AnyFlareLobbyApp>(
  value: unknown,
): ParsedTicketEnvelope<TApp> {
  if (!isRecord(value)) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }

  const rawTicket = Object.hasOwn(value, "ticket") ? value["ticket"] : value;
  const ticket = parseTicket<TApp>(rawTicket);
  const connectionValue =
    isRecord(value) && Object.hasOwn(value, "connection")
      ? value["connection"]
      : isRecord(rawTicket) &&
          isRecord(rawTicket["result"]) &&
          Object.hasOwn(rawTicket["result"], "connection")
        ? rawTicket["result"]["connection"]
        : undefined;
  const connection =
    connectionValue === undefined
      ? parseRoomConnection<TApp>(value)
      : parseRoomConnection<TApp>(connectionValue);

  return {
    ticket,
    ...(connection === undefined ? {} : { connection }),
  };
}

export function parseTicketEventPayload<TApp extends AnyFlareLobbyApp>(
  value: unknown,
): MatchmakingTicketEventPayload<TApp> | null {
  if (!isRecord(value)) {
    return null;
  }

  const ticket = parseTicketSafely<TApp>(value["ticket"]);
  const waitingCount = value["waitingCount"];
  const activeCount = value["activeCount"];
  const sequence = value["sequence"];
  const occurredAt = value["occurredAt"];

  if (
    ticket === null ||
    !isNonNegativeSafeInteger(waitingCount) ||
    !isNonNegativeSafeInteger(activeCount) ||
    !isPositiveSafeInteger(sequence) ||
    !isNonEmptyString(occurredAt)
  ) {
    return null;
  }

  const connection = parseRoomConnection<TApp>(value["connection"]);
  const searchWidth = value["searchWidth"];
  return {
    ticket,
    waitingCount,
    activeCount,
    sequence,
    occurredAt,
    ...(isFiniteNonNegativeNumber(searchWidth) ? { searchWidth } : {}),
    ...(connection === undefined ? {} : { connection }),
  };
}

function parseTicket<TApp extends AnyFlareLobbyApp>(
  value: unknown,
): MatchmakingTicketSnapshot<TApp> {
  const parsed = parseTicketSafely<TApp>(value);
  if (parsed === null) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
  return parsed;
}

function parseTicketSafely<TApp extends AnyFlareLobbyApp>(
  value: unknown,
): MatchmakingTicketSnapshot<TApp> | null {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value["id"]) ||
    !isRecord(value["pool"]) ||
    !isNonEmptyString(value["pool"]["id"]) ||
    !isNonEmptyString(value["pool"]["gameId"]) ||
    !isNonEmptyString(value["pool"]["seasonId"]) ||
    !isNonEmptyString(value["pool"]["mode"]) ||
    !isNonEmptyString(value["pool"]["region"]) ||
    !isRecord(value["player"]) ||
    !isNonEmptyString(value["player"]["id"]) ||
    !isRecord(value["rating"]) ||
    !isNonEmptyString(value["rating"]["playerId"]) ||
    !isNonEmptyString(value["rating"]["poolId"]) ||
    !isFiniteNonNegativeNumber(value["rating"]["value"]) ||
    !isNonEmptyString(value["createdAt"]) ||
    !isNonEmptyString(value["region"]) ||
    !isNonEmptyString(value["inputMethod"]) ||
    !isRecord(value["searchAttributes"]) ||
    !isTimestamp(value["expiresAt"])
  ) {
    return null;
  }

  if (
    value["rating"]["playerId"] !== value["player"]["id"] ||
    value["rating"]["poolId"] !== value["pool"]["id"]
  ) {
    return null;
  }

  const pool = value["pool"];
  const ticketId = value["id"];
  const samePool = (other: unknown) =>
    isRecord(other) &&
    ["id", "gameId", "seasonId", "mode", "region"].every(
      (key) => other[key] === pool[key],
    );
  const validCandidate = (candidate: unknown) => {
    if (!isRecord(candidate)) return false;
    const ids = candidate["ticketIds"];
    return (
      isNonEmptyString(candidate["id"]) &&
      isTimestamp(candidate["createdAt"]) &&
      samePool(candidate["pool"]) &&
      Array.isArray(ids) &&
      ids.length === 2 &&
      ids.every(isNonEmptyString) &&
      ids[0] !== ids[1] &&
      ids.includes(ticketId)
    );
  };
  switch (value["status"]) {
    case "creating":
      break;
    case "waiting":
      if (!isTimestamp(value["queuedAt"])) return null;
      break;
    case "reserved":
      if (
        !isTimestamp(value["reservedAt"]) ||
        !validCandidate(value["candidate"])
      )
        return null;
      break;
    case "matched": {
      const result = value["result"];
      if (
        !isTimestamp(value["matchedAt"]) ||
        !isRecord(result) ||
        !isTimestamp(result["createdAt"]) ||
        !isNonEmptyString(result["matchId"]) ||
        !validCandidate(result["candidate"])
      )
        return null;
      const room = result["room"];
      if (
        !isRecord(room) ||
        room["kind"] !== "match" ||
        room["matchId"] !== result["matchId"] ||
        !isNonEmptyString(room["id"]) ||
        !samePool(room["pool"]) ||
        !isRecord(room["settings"]) ||
        !isRecord(room["metadata"])
      )
        return null;
      break;
    }
    case "cancelled":
      if (!isTimestamp(value["cancelledAt"])) return null;
      break;
    case "expired":
      if (!isTimestamp(value["expiredAt"])) return null;
      break;
    default:
      return null;
  }

  const players = value["players"];
  if (players !== undefined) {
    if (!Array.isArray(players)) return null;
    const ids = players.map((member) =>
      isRecord(member) ? member["id"] : member,
    );
    if (!ids.every(isNonEmptyString)) return null;
    return deepFreeze({
      ...value,
      players: ids,
    } as unknown as MatchmakingTicketSnapshot<TApp>);
  }
  return deepFreeze(value as unknown as MatchmakingTicketSnapshot<TApp>);
}

function parseRoomConnection<TApp extends AnyFlareLobbyApp>(
  value: unknown,
): MatchRoomConnection<TApp> | undefined {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value["roomId"]) ||
    !isNonEmptyString(value["participantId"]) ||
    !isNonEmptyString(value["joinToken"]) ||
    !isNonEmptyString(value["websocketUrl"]) ||
    !isRoomSnapshot<TApp>(value["snapshot"], value["roomId"]) ||
    value["snapshot"].room.kind !== "match"
  ) {
    return undefined;
  }

  return {
    roomId: value["roomId"],
    participantId: value["participantId"],
    role: "player",
    joinToken: value["joinToken"],
    websocketUrl: value["websocketUrl"],
    snapshot: value["snapshot"],
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isFiniteNonNegativeNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 0;
}

function isTimestamp(value: unknown): boolean {
  return isNonEmptyString(value) && Number.isFinite(Date.parse(value));
}
