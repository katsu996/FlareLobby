import {
  FlareLobbyError,
  type JsonValue,
  type Timestamp,
} from "@flarelobby/core";
import { isNonEmptyString, isRecord, deepFreeze } from "./internal.js";
import type {
  PartyMemberSnapshot,
  PartyEvent,
  PartyEventType,
  PartyInvite,
  PartySnapshot,
} from "./party.js";

export function parsePartyEnvelope(value: unknown): PartySnapshot | null {
  if (!isRecord(value)) {
    throw new FlareLobbyError("INVALID_MESSAGE");
  }

  const payload = value["party"];
  return payload === null ? null : parsePartySnapshot(payload);
}

function parsePartySnapshot(value: unknown): PartySnapshot {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value["partyId"]) ||
    !isFiniteNonNegativeNumber(value["revision"]) ||
    !isFiniteNonNegativeNumber(value["maxPartySize"]) ||
    !Array.isArray(value["members"]) ||
    !Array.isArray(value["invites"]) ||
    !isTimestamp(value["createdAt"]) ||
    !isTimestamp(value["updatedAt"])
  ) {
    throw new FlareLobbyError("INVALID_MESSAGE");
  }

  const queuedTicketValue = value["queuedTicket"];
  let queuedTicket: PartySnapshot["queuedTicket"] = null;
  if (queuedTicketValue !== null) {
    if (
      !isRecord(queuedTicketValue) ||
      !isNonEmptyString(queuedTicketValue["ticketId"]) ||
      !isNonEmptyString(queuedTicketValue["poolKey"])
    ) {
      throw new FlareLobbyError("INVALID_MESSAGE");
    }

    queuedTicket = deepFreeze({
      ticketId: queuedTicketValue["ticketId"],
      poolKey: queuedTicketValue["poolKey"],
      ...(isNonEmptyString(queuedTicketValue["poolId"])
        ? { poolId: queuedTicketValue["poolId"] }
        : {}),
    });
  }

  return deepFreeze({
    partyId: value["partyId"],
    revision: value["revision"],
    maxPartySize: value["maxPartySize"],
    members: deepFreeze(value["members"].map(parsePartyMember)),
    invites: deepFreeze(value["invites"].map(parsePartyInvite)),
    queuedTicket,
    createdAt: value["createdAt"],
    updatedAt: value["updatedAt"],
  });
}

function parsePartyMember(value: unknown): PartyMemberSnapshot {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value["playerId"]) ||
    (value["role"] !== "leader" && value["role"] !== "member") ||
    !isTimestamp(value["joinedAt"])
  ) {
    throw new FlareLobbyError("INVALID_MESSAGE");
  }

  return deepFreeze({
    playerId: value["playerId"],
    role: value["role"],
    joinedAt: value["joinedAt"],
  });
}

function parsePartyInvite(value: unknown): PartyInvite {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value["playerId"]) ||
    !isNonEmptyString(value["token"]) ||
    !isTimestamp(value["expiresAt"]) ||
    !isTimestamp(value["createdAt"])
  ) {
    throw new FlareLobbyError("INVALID_MESSAGE");
  }

  return deepFreeze({
    playerId: value["playerId"],
    token: value["token"],
    expiresAt: value["expiresAt"],
    createdAt: value["createdAt"],
  });
}

export function parseInviteEnvelope(value: unknown): PartyInvite {
  if (!isRecord(value)) {
    throw new FlareLobbyError("INVALID_MESSAGE");
  }

  return parsePartyInvite(value["invite"]);
}

export function parsePartyEvent(value: JsonValue): PartyEvent | null {
  if (
    !isRecord(value) ||
    !isFiniteNonNegativeNumber(value["sequence"]) ||
    !isFiniteNonNegativeNumber(value["partyRevision"]) ||
    !isPartyEventType(value["type"]) ||
    !isTimestamp(value["occurredAt"])
  ) {
    return null;
  }

  try {
    const snapshot = parsePartySnapshot(value["snapshot"]);
    if (snapshot.revision !== value["partyRevision"]) {
      return null;
    }

    return deepFreeze({
      sequence: value["sequence"],
      partyRevision: value["partyRevision"],
      type: value["type"],
      snapshot,
      occurredAt: value["occurredAt"],
    });
  } catch {
    return null;
  }
}

const PARTY_EVENT_TYPES: readonly PartyEventType[] = [
  "created",
  "member_joined",
  "member_left",
  "leader_transferred",
  "invite_created",
  "invite_expired",
  "queue_started",
  "queue_ended",
  "dissolved",
];

function isPartyEventType(value: unknown): value is PartyEventType {
  return (
    typeof value === "string" &&
    PARTY_EVENT_TYPES.some((type) => type === value)
  );
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isTimestamp(value: unknown): value is Timestamp {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}
