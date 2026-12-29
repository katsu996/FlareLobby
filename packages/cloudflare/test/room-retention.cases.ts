import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Participant } from "@flarelobby/core";

import type {
  RoomScheduledOperation,
  RoomDurableObject,
} from "../src/index.js";

import {
  createRoomOptions,
  createGatewayPrincipal,
  readErrorCode,
} from "./room-fixtures.js";

describe("Room Durable Object の期限処理と保存データの検証", () => {
  it("処理済みコマンドの保持期限と復元失敗を検証する", async () => {
    const roomId = `room-command-expiry-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);

    await room.initialize(
      createRoomOptions(roomId, {
        participants: [],
        processedCommandRetentionMs: 60_000,
      }),
    );

    expect(
      await readErrorCode(() =>
        room.recordProcessedCommand({
          requestId: "request-unsafe-created-at",
          command: "room.set_ready",
          payload: null,
          result: null,
          createdAt: Number.MAX_SAFE_INTEGER,
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(await readErrorCode(() => room.getProcessedCommand(""))).toBe(
      "INVALID_PAYLOAD",
    );

    await room.recordProcessedCommand({
      requestId: "request-expiring",
      command: "room.set_ready",
      payload: null,
      result: null,
    });
    // 時刻の実待機を避けるため、保存済みの期限と Cleanup Operator の起算時刻を
    // 確定的に過去へ移す。保持期限 1ms のような極端な値では、記録と読み返しの
    // 間に Cleanup alarm が割り込み、読み返しが競合するため大きめの値を使う。
    await runInDurableObject(room, (_instance: RoomDurableObject, state) => {
      state.storage.sql.exec(
        "UPDATE flarelobby_processed_commands SET expires_at = ? WHERE request_id = ?",
        Date.now() - 1,
        "request-expiring",
      );
      state.storage.sql.exec(
        "UPDATE flarelobby_room_scheduled_operations SET due_at = ?",
        Date.now() - 1,
      );
    });
    expect(await room.getProcessedCommand("request-expiring")).toBeNull();
    await runInDurableObject(room, async (instance: RoomDurableObject) => {
      await instance.alarm();
    });
    expect(await room.listScheduledOperations()).toEqual([]);
  });

  it("破損した保存結果の復元を CONNECTION_FAILED で拒否する", async () => {
    const roomId = `room-command-corrupt-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const hostPrincipal = await createGatewayPrincipal(
      "principal-host-corrupt",
      "player-host",
    );

    await room.initialize(createRoomOptions(roomId));

    await room.recordProcessedCommand({
      requestId: "ready-corrupt-result",
      command: "room.set_ready",
      payload: {
        operation: { participantId: "participant-host", ready: true },
      },
      result: [1, 2, 3],
    });
    expect(
      await readErrorCode(() =>
        room.setReady({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          ready: true,
          requestId: "ready-corrupt-result",
        }),
      ),
    ).toBe("CONNECTION_FAILED");

    await room.recordProcessedCommand({
      requestId: "leave-corrupt-result",
      command: "custom_room.leave",
      payload: { participantId: "participant-host", role: "player" },
      result: "broken",
    });
    expect(
      await readErrorCode(() =>
        room.leave({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          role: "player",
          requestId: "leave-corrupt-result",
        }),
      ),
    ).toBe("CONNECTION_FAILED");
  });

  it("処理済みコマンドの後続期限を Alarm で繰り送る", async () => {
    const roomId = `room-command-cleanup-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);

    await room.initialize(
      createRoomOptions(roomId, {
        participants: [],
        processedCommandRetentionMs: 1_000,
      }),
    );

    await room.recordProcessedCommand({
      requestId: "cleanup-first",
      command: "room.set_ready",
      payload: null,
      result: null,
    });
    const laterCreatedAt = Date.now() + 60_000;
    await room.recordProcessedCommand({
      requestId: "cleanup-second",
      command: "room.set_ready",
      payload: null,
      result: null,
      createdAt: laterCreatedAt,
    });

    await runInDurableObject(room, (_instance: RoomDurableObject, state) => {
      const past = Date.now() - 1;
      state.storage.sql.exec(
        "UPDATE flarelobby_processed_commands SET expires_at = ? WHERE request_id = ?",
        past,
        "cleanup-first",
      );
      state.storage.sql.exec(
        "UPDATE flarelobby_room_scheduled_operations SET due_at = ? WHERE operation_id = ?",
        past,
        "__flarelobby_processed_command_cleanup__",
      );
    });

    await runInDurableObject(room, async (instance: RoomDurableObject) => {
      await instance.alarm();
    });

    expect(await room.getProcessedCommand("cleanup-first")).toBeNull();
    expect(await room.getProcessedCommand("cleanup-second")).not.toBeNull();
    const operations = await room.listScheduledOperations();
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({
      id: "__flarelobby_processed_command_cleanup__",
      dueAt: laterCreatedAt + 1_000,
    });
  });

  it("期限処理の取消と活性な Room の保持期限予約を検証する", async () => {
    const roomId = `room-cancel-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    await room.initialize(createRoomOptions(roomId, { participants: [] }));

    await room.scheduleOperation({
      id: "op-cancel",
      dueAt: Date.now() + 5_000,
    });
    expect(await room.cancelScheduledOperation("op-cancel")).toBe(true);
    expect(await room.listScheduledOperations()).toEqual([]);
    expect(await room.cancelScheduledOperation("op-cancel")).toBe(false);
    expect(await readErrorCode(() => room.cancelScheduledOperation(""))).toBe(
      "INVALID_PAYLOAD",
    );

    await room.scheduleOperation({
      id: "__flarelobby_room_retention__",
      kind: "room_retention",
      dueAt: Date.now() - 1,
    });
    await runInDurableObject(room, async (instance: RoomDurableObject) => {
      await instance.alarm();
    });

    expect(await room.listScheduledOperations()).toEqual([]);
    expect((await room.getSnapshot())?.state.status).toBe("waiting");
    expect(await room.getNextAlarm()).toBeNull();
  });

  it("切断猶予より早い Alarm では参加者を削除せず、元の期限に再予約する", async () => {
    const roomId = `room-early-alarm-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    await room.initialize(
      createRoomOptions(roomId, { disconnectGracePeriodMs: 60_000 }),
    );
    await room.disconnect({
      gatewayPrincipal: await createGatewayPrincipal(
        "principal-early",
        "player-host",
      ),
      participantId: "participant-host",
    });
    const before = await room.getSnapshot();
    const [operation] = await room.listScheduledOperations();
    expect(operation).toBeDefined();
    const alarm = await runInDurableObject(
      room,
      async (instance: RoomDurableObject, state) => {
        state.storage.sql.exec(
          "UPDATE flarelobby_room_scheduled_operations SET due_at = ? WHERE operation_id = ?",
          Date.now() - 1,
          operation!.id,
        );
        await instance.alarm();
        return state.storage.getAlarm();
      },
    );
    expect(alarm).toBe(operation!.dueAt);
    expect(await room.listScheduledOperations()).toEqual([operation]);
    expect(await room.getSnapshot()).toEqual(before);
  });

  it("切断猶予の期限処理を Room 状態別に検証する", async () => {
    // 終了済み Room では切断処理を何もせず破棄する
    const finishedRoomId = `room-grace-finished-${crypto.randomUUID()}`;
    const finishedRoom = env.FLARE_LOBBY_ROOMS.getByName(finishedRoomId);
    const hostPrincipal = await createGatewayPrincipal(
      "principal-host-grace-finished",
      "player-host",
    );
    await finishedRoom.initialize(createRoomOptions(finishedRoomId));
    await finishedRoom.disconnect({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
    });
    await finishedRoom.close({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
    });
    await runInDurableObject(
      finishedRoom,
      (_instance: RoomDurableObject, state) => {
        state.storage.sql.exec(
          "UPDATE flarelobby_room_scheduled_operations SET due_at = ? WHERE operation_id = ?",
          Date.now() - 1,
          "__flarelobby_disconnect__:participant-host",
        );
      },
    );
    await runInDurableObject(
      finishedRoom,
      async (instance: RoomDurableObject) => {
        await instance.alarm();
      },
    );
    expect(
      (await finishedRoom.listScheduledOperations()).map(
        (operation: RoomScheduledOperation) => operation.kind,
      ),
    ).toContain("room_retention");
    expect((await finishedRoom.getSnapshot())?.state.status).toBe("finished");

    // 移譲先のいないホストの猶予切れは Room 閉鎖になる
    const hostOnlyRoomId = `room-grace-host-only-${crypto.randomUUID()}`;
    const hostOnlyRoom = env.FLARE_LOBBY_ROOMS.getByName(hostOnlyRoomId);
    const hostOnlyPrincipal = await createGatewayPrincipal(
      "principal-host-grace-only",
      "player-host",
    );
    await hostOnlyRoom.initialize(
      createRoomOptions(hostOnlyRoomId, { disconnectGracePeriodMs: 0 }),
    );
    await hostOnlyRoom.disconnect({
      gatewayPrincipal: hostOnlyPrincipal,
      participantId: "participant-host",
    });
    await runInDurableObject(
      hostOnlyRoom,
      async (instance: RoomDurableObject) => {
        await instance.alarm();
      },
    );
    const hostOnlySnapshot = await hostOnlyRoom.getSnapshot();
    expect(hostOnlySnapshot?.state.status).toBe("finished");
    expect(hostOnlySnapshot?.participants).toEqual([]);
    expect(
      (await hostOnlyRoom.listScheduledOperations()).map(
        (operation: RoomScheduledOperation) => operation.kind,
      ),
    ).toEqual(["room_retention"]);

    // 移譲先のいる非ホストの猶予切れは参加者削除だけを行う
    const playerRoomId = `room-grace-player-${crypto.randomUUID()}`;
    const playerRoom = env.FLARE_LOBBY_ROOMS.getByName(playerRoomId);
    const playerPrincipal = await createGatewayPrincipal(
      "principal-player-grace",
      "player-two",
    );
    await playerRoom.initialize(
      createRoomOptions(playerRoomId, {
        disconnectGracePeriodMs: 0,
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
    await playerRoom.disconnect({
      gatewayPrincipal: playerPrincipal,
      participantId: "participant-two",
    });
    await runInDurableObject(
      playerRoom,
      async (instance: RoomDurableObject) => {
        await instance.alarm();
      },
    );
    const playerSnapshot = await playerRoom.getSnapshot();
    expect(playerSnapshot?.state.status).toBe("waiting");
    expect(playerSnapshot?.host).toEqual({
      participantId: "participant-host",
      playerId: "player-host",
    });
    expect(
      playerSnapshot?.participants.map(
        (participant: Participant) => participant.id,
      ),
    ).toEqual(["participant-host"]);
    expect(playerSnapshot?.revision).toBe(1);
  });
});
