import { env } from "cloudflare:test";
import type { ParticipantRow, RoomRow } from "../src/room.js";
import {
  createGatewayPrincipalEnvelope,
  type RoomInitializationOptions,
} from "../src/index.js";

export const NOW = "2026-08-11T00:00:00.000Z";

export function roomPrincipal(id: string) {
  return createGatewayPrincipal(id, `${id}-player`);
}

export function roomRow(overrides: Partial<RoomRow> = {}): RoomRow {
  return {
    roomId: "room-1",
    kind: "custom",
    invitationCode: "ABC123",
    visibility: "public",
    matchId: null,
    poolJson: null,
    settingsJson: "{}",
    metadataJson: "{}",
    state: "waiting",
    stateStartedAt: NOW,
    revision: 1,
    hostParticipantId: "participant-1",
    hostPlayerId: "principal-1-player",
    maxPlayers: 4,
    maxSpectators: 0,
    minimumPlayers: 1,
    requireAllPlayersReady: 1,
    joinMethod: null,
    joinPasswordSalt: null,
    joinPasswordHash: null,
    finishedRoomRetentionMs: 0,
    createdAt: Date.parse(NOW),
    resumeTokenTtlMs: 3_600_000,
    disconnectGracePeriodMs: 0,
    eventHistoryLimit: 100,
    processedCommandRetentionMs: 60_000,
    ...overrides,
  };
}

export function participantRow(
  overrides: Partial<ParticipantRow> = {},
): ParticipantRow {
  return {
    participantId: "participant-1",
    kind: "player",
    playerId: "principal-1-player",
    teamId: null,
    ready: 0,
    ...overrides,
  };
}

export function createRoomOptions(
  roomId: string,
  overrides: Partial<RoomInitializationOptions> = {},
): RoomInitializationOptions {
  return {
    room: {
      id: roomId,
      kind: "custom",
      invitationCode: "4F9K2D",
      visibility: "unlisted",
      settings: { map: "forest" },
      metadata: { title: "検証ルーム" },
    },
    host: {
      participantId: "participant-host",
      playerId: "player-host",
    },
    participants: [
      {
        kind: "player",
        id: "participant-host",
        player: { id: "player-host" },
        teamId: null,
        ready: false,
      },
    ],
    teams: [{ id: "red" }, { id: "blue" }],
    maxPlayers: 4,
    finishedRoomRetentionMs: 60_000,
    ...overrides,
  };
}

export async function createGatewayPrincipal(
  principalId: string,
  playerId = principalId,
): Promise<{ readonly token: string }> {
  const result = await createGatewayPrincipalEnvelope(
    env.FLARE_LOBBY_TOKEN_SECRET,
    { id: principalId, playerId },
  );

  if (!result.ok) {
    throw new Error("Gateway 主体証明を作成できません。");
  }

  return result.value;
}

export async function readErrorCode(
  operation: () => Promise<unknown>,
): Promise<string | undefined> {
  try {
    await operation();
  } catch (error) {
    return (error as { code?: string }).code;
  }

  return undefined;
}
