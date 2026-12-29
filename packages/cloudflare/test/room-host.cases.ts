import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Participant } from "@flarelobby/core";

import type { RoomScheduledOperation } from "../src/index.js";

import {
  createRoomOptions,
  createGatewayPrincipal,
  readErrorCode,
} from "./room-fixtures.js";

describe("Room Durable Object のホスト操作の冪等性と対象検証", () => {
  it("移譲と強制退出の対象・同一要求 ID の再送を個別に検証する", async () => {
    const roomId = `room-host-ops-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const hostPrincipal = await createGatewayPrincipal(
      "principal-host-host-ops",
      "player-host",
    );
    const successorPrincipal = await createGatewayPrincipal(
      "principal-successor-host-ops",
      "player-two",
    );

    await room.initialize(
      createRoomOptions(roomId, {
        maxPlayers: 4,
        minimumPlayers: 2,
        participants: [
          {
            kind: "player",
            id: "participant-host",
            player: { id: "player-host" },
            teamId: null,
            ready: false,
          },
          {
            kind: "player",
            id: "participant-two",
            player: { id: "player-two" },
            teamId: null,
            ready: false,
          },
          {
            kind: "spectator",
            id: "participant-spec",
            player: { id: "player-spec" },
          },
        ],
      }),
    );

    expect(
      await readErrorCode(() =>
        room.transferHost({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          targetParticipantId: "   ",
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.transferHost({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          targetParticipantId: "participant-host",
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await readErrorCode(() =>
        room.transferHost({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          targetParticipantId: "participant-spec",
        }),
      ),
    ).toBe("CONFLICT");

    const transferred = await room.transferHost({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      targetParticipantId: "participant-two",
      requestId: "transfer-host-coverage",
    });
    const transferredReplay = await room.transferHost({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      targetParticipantId: "participant-two",
      requestId: "transfer-host-coverage",
    });
    expect(transferredReplay).toEqual(transferred);
    expect(transferredReplay.host).toEqual({
      participantId: "participant-two",
      playerId: "player-two",
    });

    expect(
      await readErrorCode(() =>
        room.kick({
          gatewayPrincipal: successorPrincipal,
          participantId: "participant-two",
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.kick({
          gatewayPrincipal: successorPrincipal,
          participantId: "participant-two",
          targetParticipantId: "participant-host",
          targetPlayerId: "player-host",
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.kick({
          gatewayPrincipal: successorPrincipal,
          participantId: "participant-two",
          targetPlayerId: "p".repeat(257),
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.kick({
          gatewayPrincipal: successorPrincipal,
          participantId: "participant-two",
          targetPlayerId: "player-host",
          reason: "r".repeat(257),
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.kick({
          gatewayPrincipal: successorPrincipal,
          participantId: "participant-two",
          targetParticipantId: "participant-missing",
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await readErrorCode(() =>
        room.kick({
          gatewayPrincipal: successorPrincipal,
          participantId: "participant-two",
          targetParticipantId: "participant-two",
        }),
      ),
    ).toBe("CONFLICT");

    const kicked = await room.kick({
      gatewayPrincipal: successorPrincipal,
      participantId: "participant-two",
      targetPlayerId: "player-spec",
      reason: "AFK",
      requestId: "kick-coverage",
    });
    const kickedReplay = await room.kick({
      gatewayPrincipal: successorPrincipal,
      participantId: "participant-two",
      targetPlayerId: "player-spec",
      reason: "AFK",
      requestId: "kick-coverage",
    });
    expect(kickedReplay).toEqual(kicked);
    expect(
      kicked.participants.map((participant: Participant) => participant.id),
    ).toEqual(["participant-host", "participant-two"]);

    await room.setReady({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      ready: true,
    });
    await room.setReady({
      gatewayPrincipal: successorPrincipal,
      participantId: "participant-two",
      ready: true,
    });

    expect(
      await readErrorCode(() =>
        room.startMatch({
          gatewayPrincipal: successorPrincipal,
          participantId: "participant-two",
          at: "invalid-timestamp",
        }),
      ),
    ).toBe("INVALID_PAYLOAD");

    const started = await room.startMatch({
      gatewayPrincipal: successorPrincipal,
      participantId: "participant-two",
      at: "2026-08-11T00:00:00.000Z",
      requestId: "start-match-coverage",
    });
    const startedReplay = await room.startMatch({
      gatewayPrincipal: successorPrincipal,
      participantId: "participant-two",
      at: "2026-08-11T00:00:00.000Z",
      requestId: "start-match-coverage",
    });
    expect(startedReplay).toEqual(started);
    expect(started.state.status).toBe("in_progress");

    const closed = await room.closeRoom({
      gatewayPrincipal: successorPrincipal,
      participantId: "participant-two",
    });
    expect(closed.state.status).toBe("finished");
  });

  it("設定更新・退出・操作の同一要求 ID 異再送を拒否する", async () => {
    const roomId = `room-replay-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const hostPrincipal = await createGatewayPrincipal(
      "principal-host-replay",
      "player-host",
    );
    const playerPrincipal = await createGatewayPrincipal(
      "principal-player-replay",
      "player-two",
    );

    await room.initialize(
      createRoomOptions(roomId, {
        maxPlayers: 2,
        participants: [
          {
            kind: "player",
            id: "participant-host",
            player: { id: "player-host" },
            teamId: null,
            ready: false,
          },
          {
            kind: "player",
            id: "participant-two",
            player: { id: "player-two" },
            teamId: null,
            ready: false,
          },
        ],
      }),
    );

    const updated = await room.updateSettings({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      settings: { map: "desert" },
      requestId: "update-settings-coverage",
    });
    const updatedReplay = await room.updateSettings({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      settings: { map: "desert" },
      requestId: "update-settings-coverage",
    });
    expect(updatedReplay).toEqual(updated);
    expect(updatedReplay.room.settings).toEqual({ map: "desert" });

    const left = await room.leave({
      gatewayPrincipal: playerPrincipal,
      participantId: "participant-two",
      role: "player",
      requestId: "leave-coverage",
    });
    expect(left.participantId).toBe("participant-two");
    expect(
      await readErrorCode(() =>
        room.leave({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          role: "player",
          requestId: "leave-coverage",
        }),
      ),
    ).toBe("CONFLICT");

    await room.setReady({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      ready: true,
      requestId: "ready-duplicate",
    });
    expect(
      await readErrorCode(() =>
        room.setReady({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          ready: false,
          requestId: "ready-duplicate",
        }),
      ),
    ).toBe("CONFLICT");

    const leftAlias = await room.leaveParticipant({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      role: "player",
    });
    expect(leftAlias.snapshot.participants).toEqual([]);
    expect(leftAlias.snapshot.state.status).toBe("finished");
    const operations = await room.listScheduledOperations();
    expect(
      operations.map((operation: RoomScheduledOperation) => operation.kind),
    ).toContain("room_retention");
  });

  it("観戦者・無効な主体・無効なチーム指定を個別に拒否する", async () => {
    const roomId = `room-permissions-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const hostPrincipal = await createGatewayPrincipal(
      "principal-host-permissions",
      "player-host",
    );
    const playerPrincipal = await createGatewayPrincipal(
      "principal-player-permissions",
      "player-two",
    );
    const spectatorPrincipal = await createGatewayPrincipal(
      "principal-spectator-permissions",
      "player-spectator",
    );
    const invalidPrincipal = {
      token: "invalid-token",
    } as unknown as Parameters<typeof room.setReady>[0]["gatewayPrincipal"];

    await room.initialize(
      createRoomOptions(roomId, {
        maxPlayers: 4,
        participants: [
          {
            kind: "player",
            id: "participant-host",
            player: { id: "player-host" },
            teamId: null,
            ready: false,
          },
          {
            kind: "player",
            id: "participant-two",
            player: { id: "player-two" },
            teamId: null,
            ready: false,
          },
          {
            kind: "spectator",
            id: "participant-spec",
            player: { id: "player-spectator" },
          },
        ],
      }),
    );

    expect(
      await readErrorCode(() =>
        room.setReady({
          gatewayPrincipal: spectatorPrincipal,
          participantId: "participant-spec",
          ready: true,
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await readErrorCode(() =>
        room.selectTeam({
          gatewayPrincipal: spectatorPrincipal,
          participantId: "participant-spec",
          teamId: "red",
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await readErrorCode(() =>
        room.selectTeam({
          gatewayPrincipal: playerPrincipal,
          participantId: "participant-two",
          teamId: 5 as unknown as string,
        }),
      ),
    ).toBe("INVALID_PAYLOAD");

    const selected = await room.selectTeam({
      gatewayPrincipal: playerPrincipal,
      participantId: "participant-two",
      teamId: " blue ",
    });
    expect(selected.participants).toContainEqual({
      kind: "player",
      id: "participant-two",
      player: { id: "player-two" },
      teamId: "blue",
      ready: false,
    });

    const deselected = await room.selectTeam({
      gatewayPrincipal: playerPrincipal,
      participantId: "participant-two",
      teamId: null,
    });
    expect(deselected.participants).toContainEqual({
      kind: "player",
      id: "participant-two",
      player: { id: "player-two" },
      teamId: null,
      ready: false,
    });

    expect(
      await readErrorCode(() =>
        room.setReady({
          gatewayPrincipal: invalidPrincipal,
          participantId: "participant-host",
          ready: true,
        }),
      ),
    ).toBe("UNAUTHENTICATED");
    expect(
      await readErrorCode(() =>
        room.join({
          gatewayPrincipal: invalidPrincipal,
          role: "player",
        }),
      ),
    ).toBe("UNAUTHENTICATED");
    expect(
      await readErrorCode(() =>
        room.leave({
          gatewayPrincipal: invalidPrincipal,
          participantId: "participant-host",
          role: "player",
        }),
      ),
    ).toBe("UNAUTHENTICATED");
    expect(
      await readErrorCode(() =>
        room.disconnect({
          gatewayPrincipal: invalidPrincipal,
          participantId: "participant-host",
          role: "player",
        }),
      ),
    ).toBe("UNAUTHENTICATED");
    expect(
      await readErrorCode(() =>
        room.disconnect({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          role: "spectator",
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("参加の別名 RPC と識別子不一致の初期化を検証する", async () => {
    const roomId = `room-alias-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const joiner = await createGatewayPrincipal(
      "principal-joiner-alias",
      "player-alias",
    );

    await room.initialize(createRoomOptions(roomId));

    const joined = await room.joinParticipant({
      gatewayPrincipal: joiner,
      role: "player",
    });
    expect(joined.role).toBe("player");
    expect(await room.getRoomSnapshot()).toEqual(await room.getSnapshot());

    const mismatchRoomId = `room-alias-mismatch-${crypto.randomUUID()}`;
    const mismatchRoom = env.FLARE_LOBBY_ROOMS.getByName(mismatchRoomId);
    const mismatchOptions = createRoomOptions(mismatchRoomId);
    await mismatchRoom.initialize(mismatchOptions);
    expect(
      await readErrorCode(() =>
        mismatchRoom.initialize({
          ...mismatchOptions,
          room: { ...mismatchOptions.room, id: `${mismatchRoomId}-other` },
        }),
      ),
    ).toBe("CONFLICT");
  });
});
