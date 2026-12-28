import { defineFlareLobby } from "@flarelobby/cloudflare";
import type { FlareLobbyBindings } from "@flarelobby/cloudflare";
import type { FlareLobbyApp } from "@flarelobby/core";

export type ConsumerTestApp = FlareLobbyApp<
  { map: string },
  { name: string },
  {}
>;

const lobby = defineFlareLobby<ConsumerTestApp>({
  customRooms: {
    maxPlayers: 4,
    maxSpectators: 0,
    defaultSettings: { map: "forest" },
  },
  matchmakingPools: [
    {
      id: "solo-1v1",
      gameId: "standalone",
      seasonId: "season-1",
      mode: "duel-1v1",
      region: "jp",
      matchRoom: {
        settings: { map: "forest" },
        metadata: { name: "standalone duel" },
        teamIds: ["blue", "red"],
        maxPlayers: 2,
        minimumPlayers: 2,
        requireAllPlayersReady: false,
      },
    },
  ],
  authenticate: (request) => {
    const authorization = request.headers.get("authorization");
    const token = authorization?.match(/^Bearer\s+(.+)$/u)?.[1]?.trim();
    if (!token) return null;
    return { id: token, playerId: `${token}-player` };
  },
  authorization: {
    authorizeHostOperation: () => true,
    authorizeJoin: () => true,
    authorizeSpectate: () => true,
    authorizeMatchResult: () => true,
  },
  inputLimits: {
    maxHttpRequestBytes: 16 * 1024,
    maxWebSocketMessageBytes: 8 * 1024,
    maxMessagesPerMinute: 120,
    maxRoomCreationsPerMinute: 60,
  },
  cors: {
    allowedOrigins: ["__ALLOWED_ORIGIN__"],
  },
});

export default lobby.createGatewayWorker<FlareLobbyBindings>();

export {
  MatchPoolDurableObject,
  PartyDurableObject,
  PartyMembershipDurableObject,
  RateLimitDurableObject,
  RoomDurableObject,
} from "@flarelobby/cloudflare";
