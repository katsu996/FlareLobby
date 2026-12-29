import {
  FlareLobbyError,
  type MatchCandidate,
  type MatchmakingTicketStatus,
} from "@flarelobby/core";
import type { RoomInitializationOptions } from "../room.js";
import type {
  MatchmakingTicketRecord,
  MatchmakingMatchResult,
} from "./MatchTypes.js";
import { isRecord, isNonEmptyString } from "../json.js";
import {
  normalizePool,
  normalizeJsonObject,
  deepFreeze,
  toMatchmakingAttributeObject,
  isTimestamp,
} from "./MatchInput.js";
export function parseStoredRoomInitialization(
  value: string,
): RoomInitializationOptions {
  try {
    const parsed: unknown = JSON.parse(value);

    if (!isRecord(parsed) || !isRecord(parsed["room"])) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    return parsed as unknown as RoomInitializationOptions;
  } catch (error) {
    if (error instanceof FlareLobbyError) {
      throw error;
    }

    throw new FlareLobbyError("CONNECTION_FAILED");
  }
}

export function parseStoredTicketResult(
  value: string,
): MatchmakingTicketRecord {
  try {
    const parsed: unknown = JSON.parse(value);

    if (
      !isRecord(parsed) ||
      !isNonEmptyString(parsed["id"]) ||
      !isMatchmakingTicketStatus(parsed["status"]) ||
      !isRecord(parsed["pool"]) ||
      !isRecord(parsed["player"]) ||
      !isNonEmptyString(parsed["player"]["id"])
    ) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    return deepFreeze(parsed as unknown as MatchmakingTicketRecord);
  } catch (error) {
    if (error instanceof FlareLobbyError) {
      throw error;
    }
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
}

export function parseCandidate(value: string): MatchCandidate {
  try {
    const parsed: unknown = JSON.parse(value);

    if (!isRecord(parsed)) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const pool = normalizePool(parsed["pool"]);
    const ticketIds = parsed["ticketIds"];

    if (
      !isNonEmptyString(parsed["id"]) ||
      !Array.isArray(ticketIds) ||
      ticketIds.length !== 2 ||
      !ticketIds.every(isNonEmptyString) ||
      !isTimestamp(parsed["createdAt"])
    ) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const firstTicketId = ticketIds[0];
    const secondTicketId = ticketIds[1];

    if (!isNonEmptyString(firstTicketId) || !isNonEmptyString(secondTicketId)) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    return deepFreeze({
      id: parsed["id"],
      pool,
      ticketIds: [firstTicketId, secondTicketId] as const,
      createdAt: parsed["createdAt"],
    });
  } catch (error) {
    if (error instanceof FlareLobbyError) {
      throw error;
    }
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
}

export function parseMatchResult(value: string): MatchmakingMatchResult {
  try {
    const parsed: unknown = JSON.parse(value);

    if (!isRecord(parsed)) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const candidate = parseCandidate(JSON.stringify(parsed["candidate"]));
    const roomValue = parsed["room"];

    if (
      !isNonEmptyString(parsed["matchId"]) ||
      !isRecord(roomValue) ||
      roomValue["kind"] !== "match" ||
      !isNonEmptyString(roomValue["id"]) ||
      !isNonEmptyString(roomValue["matchId"]) ||
      !isTimestamp(parsed["createdAt"])
    ) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const roomPool = normalizePool(roomValue["pool"]);
    const room = {
      id: roomValue["id"],
      kind: "match" as const,
      matchId: roomValue["matchId"],
      pool: roomPool,
      settings: toMatchmakingAttributeObject(
        normalizeJsonObject(roomValue["settings"]),
      ),
      metadata: toMatchmakingAttributeObject(
        normalizeJsonObject(roomValue["metadata"]),
      ),
    };

    return deepFreeze({
      matchId: parsed["matchId"],
      candidate,
      room,
      createdAt: parsed["createdAt"],
    });
  } catch (error) {
    if (error instanceof FlareLobbyError) {
      throw error;
    }
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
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
