import {
  FlareLobbyError,
  type AnyFlareLobbyApp,
  type MatchmakingTicketStatus,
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
    !isMatchmakingTicketStatus(value["status"]) ||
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
    !isFiniteNumber(value["rating"]["value"]) ||
    !isNonEmptyString(value["createdAt"]) ||
    !isNonEmptyString(value["region"]) ||
    !isNonEmptyString(value["inputMethod"]) ||
    !isRecord(value["searchAttributes"]) ||
    !isNonEmptyString(value["expiresAt"])
  ) {
    return null;
  }

  if (
    value["rating"]["playerId"] !== value["player"]["id"] ||
    value["rating"]["poolId"] !== value["pool"]["id"]
  ) {
    return null;
  }

  if (value["status"] === "waiting" && !isNonEmptyString(value["queuedAt"])) {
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

function isMatchmakingTicketStatus(
  value: unknown,
): value is MatchmakingTicketStatus {
  return (
    value === "creating" ||
    value === "waiting" ||
    value === "reserved" ||
    value === "matched" ||
    value === "cancelled" ||
    value === "expired"
  );
}
