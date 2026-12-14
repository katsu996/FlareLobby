import { env } from "cloudflare:test";
import {
  createGatewayPrincipalEnvelope,
  type RoomInitializationOptions,
} from "../src/index.js";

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
