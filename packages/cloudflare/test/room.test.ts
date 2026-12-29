// Workers の起動と D1 初期化は機能別のケースで共有する。
import "./room-validation.cases.js";
import "./room-host.cases.js";
import "./room-retention.cases.js";
import { evictDurableObject, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Participant } from "@flarelobby/core";

import type {
  RoomOperationResult,
  RoomScheduledOperationOptions,
  RoomScheduledOperation,
  RoomDurableObject,
} from "../src/index.js";

import {
  createRoomOptions,
  createGatewayPrincipal,
  readErrorCode,
} from "./room-fixtures.js";

describe("Room Durable Object の永続状態とライフサイクル", () => {
  it("roomId から同じ Durable Object を解決し、初期化を冪等に実行する", async () => {
    const roomId = `room-init-${crypto.randomUUID()}`;
    const firstStub = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const secondStub = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const options = createRoomOptions(roomId);

    expect(env.FLARE_LOBBY_ROOMS.idFromName(roomId).toString()).toBe(
      env.FLARE_LOBBY_ROOMS.idFromName(roomId).toString(),
    );

    const first = await firstStub.initialize(options);
    const second = await secondStub.initialize({
      ...options,
      participants: [],
    });

    expect(second).toEqual(first);
    expect(second.revision).toBe(0);
    expect(second.participants).toHaveLength(1);

    const concurrentRoomId = `room-concurrent-${crypto.randomUUID()}`;
    const concurrentStub = env.FLARE_LOBBY_ROOMS.getByName(concurrentRoomId);
    const concurrentOptions = createRoomOptions(concurrentRoomId);
    const concurrent = await Promise.all([
      concurrentStub.initialize(concurrentOptions),
      concurrentStub.initialize(concurrentOptions),
    ]);

    expect(concurrent[0]).toEqual(concurrent[1]);
    expect(concurrent[0]?.participants).toHaveLength(1);

    await runInDurableObject(firstStub, async (_instance, state) => {
      const roomCount = state.storage.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM flarelobby_rooms",
        )
        .one().count;
      const participantCount = state.storage.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM flarelobby_room_participants",
        )
        .one().count;

      expect(roomCount).toBe(1);
      expect(participantCount).toBe(1);
    });
  });

  it("v7 から v8 への再構築で期限処理・処理済みコマンド・状態を保持する", async () => {
    const roomId = `room-migration-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const snapshot = await room.initialize(createRoomOptions(roomId));
    const operation = await room.scheduleOperation({
      id: "pending",
      kind: "noop",
      dueAt: Date.now() + 60_000,
      payload: { value: 1 },
    });
    const command = await room.recordProcessedCommand({
      requestId: "saved",
      command: "ready",
      payload: { ready: true },
      result: { revision: snapshot.revision },
    });
    await runInDurableObject(room, (_instance, state) => {
      // 現行の新規作成用 DDL は v8 と同じ制約なので、旧テーブルを再現する。
      state.storage.sql.exec(`
        CREATE TABLE legacy_operations (
          operation_id TEXT PRIMARY KEY, due_at INTEGER NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('noop', 'room_retention')),
          payload_json TEXT NOT NULL
        );
        INSERT INTO legacy_operations SELECT * FROM flarelobby_room_scheduled_operations;
        DROP TABLE flarelobby_room_scheduled_operations;
        ALTER TABLE legacy_operations RENAME TO flarelobby_room_scheduled_operations;
        DELETE FROM flarelobby_room_schema_migrations WHERE version = 8;
      `);
    });
    await evictDurableObject(room);
    expect(await room.getSnapshot()).toEqual(snapshot);
    expect(await room.listScheduledOperations()).toContainEqual(operation);
    expect(await room.getProcessedCommand(command.requestId)).toEqual(command);
    await runInDurableObject(room, (_instance, state) => {
      expect(
        state.storage.sql
          .exec(
            "SELECT MAX(version) AS version FROM flarelobby_room_schema_migrations",
          )
          .one()["version"],
      ).toBe(8);
    });
  });

  it("SQLite の状態を復元し、許可された遷移だけ revision を増加させる", async () => {
    const roomId = `room-transition-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const options = createRoomOptions(roomId);
    const initialized = await room.initialize(options);
    const preparingAt = new Date(Date.now() + 1_000).toISOString();
    const inProgressAt = new Date(Date.now() + 2_000).toISOString();

    const preparing = await room.transitionState({
      status: "preparing",
      at: preparingAt,
    });
    expect(preparing.state).toEqual({
      status: "preparing",
      preparationStartedAt: preparingAt,
    });
    expect(preparing.revision).toBe(initialized.revision + 1);

    const duplicatePreparing = await room.transition("preparing");
    expect(duplicatePreparing.revision).toBe(preparing.revision);

    const conflictCode = await runInDurableObject(
      room,
      async (instance: RoomDurableObject) => {
        try {
          await instance.transition("waiting");
        } catch (error) {
          return (error as { code?: string }).code;
        }

        return undefined;
      },
    );
    expect(conflictCode).toBe("CONFLICT");

    const inProgress = await room.transition("in_progress", inProgressAt);
    expect(inProgress.state).toEqual({
      status: "in_progress",
      startedAt: inProgressAt,
    });
    expect(inProgress.revision).toBe(preparing.revision + 1);

    await evictDurableObject(room);
    const restored = await room.getSnapshot();
    expect(restored).toEqual(inProgress);

    const finished = await room.transition("finished");
    expect(finished.revision).toBe(inProgress.revision + 1);
    const finishedCode = await runInDurableObject(
      room,
      async (instance: RoomDurableObject) => {
        try {
          await instance.transition("preparing");
        } catch (error) {
          return (error as { code?: string }).code;
        }

        return undefined;
      },
    );
    expect(finishedCode).toBe("ROOM_FINISHED");
  });

  it("複数の期限を最も近い単一 Alarm で処理し、再実行しても重複しない", async () => {
    const roomId = `room-alarm-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    await room.initialize(createRoomOptions(roomId, { participants: [] }));

    const now = Date.now();
    // フルスイート実行時の負荷でも期限切れにならないよう余裕を持たせる。
    const later: RoomScheduledOperationOptions = {
      id: "later",
      dueAt: now + 120_000,
      payload: { name: "later" },
    };
    const earlier: RoomScheduledOperationOptions = {
      id: "earlier",
      dueAt: now + 60_000,
      payload: { name: "earlier" },
    };

    await room.scheduleOperation(later);
    await room.scheduleDeadline(earlier);

    expect(await room.getNextAlarm()).toBe(earlier.dueAt);
    await expect(room.listScheduledOperations()).resolves.toEqual([
      {
        id: "earlier",
        dueAt: earlier.dueAt,
        kind: "noop",
        payload: { name: "earlier" },
      },
      {
        id: "later",
        dueAt: later.dueAt,
        kind: "noop",
        payload: { name: "later" },
      },
    ]);

    await room.scheduleOperation({
      id: "due-now",
      dueAt: Date.now() - 1,
      payload: null,
    });
    await runInDurableObject(room, async (instance: RoomDurableObject) => {
      await instance.alarm();
    });

    expect(await room.listScheduledOperations()).toEqual([
      {
        id: "earlier",
        dueAt: earlier.dueAt,
        kind: "noop",
        payload: { name: "earlier" },
      },
      {
        id: "later",
        dueAt: later.dueAt,
        kind: "noop",
        payload: { name: "later" },
      },
    ]);
  });

  it("ホストの指定時刻で Room の保持期間を延長できない", async () => {
    const id = crypto.randomUUID();
    const room = env.FLARE_LOBBY_ROOMS.getByName(id);
    await room.initialize(
      createRoomOptions(id, { finishedRoomRetentionMs: 60_000 }),
    );
    const start = Date.now();
    await room.close({
      gatewayPrincipal: await createGatewayPrincipal(
        "principal-host",
        "player-host",
      ),
      participantId: "participant-host",
      at: new Date(start + 86_400_000).toISOString(),
    });
    const retention = (await room.listScheduledOperations()).find(
      (op: RoomScheduledOperation) => op.kind === "room_retention",
    );
    expect(retention?.dueAt).toBeGreaterThanOrEqual(start + 60_000);
    expect(retention?.dueAt).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("終了済み Room を保持期間後に削除し、Alarm 再実行で状態を二重処理しない", async () => {
    const roomId = `room-retention-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    await room.initialize(
      createRoomOptions(roomId, { finishedRoomRetentionMs: 0 }),
    );

    await room.transition(
      "finished",
      new Date(Date.now() - 1_000).toISOString(),
    );
    expect((await room.getSnapshot())?.state.status).toBe("finished");

    await runInDurableObject(room, async (instance: RoomDurableObject) => {
      await instance.alarm();
    });
    await expect(room.getSnapshot()).resolves.toBeNull();
    await runInDurableObject(room, async (instance: RoomDurableObject) => {
      await instance.alarm();
    });
    await expect(room.listScheduledOperations()).resolves.toEqual([]);
  });

  it("公開一覧の削除に失敗したら終了済み Room を保持し、再試行で両方を削除する", async () => {
    const db = env.FLARE_LOBBY_DB;
    const roomId = `room-delete-retry-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const options = createRoomOptions(roomId, { finishedRoomRetentionMs: 0 });
    await room.initialize({
      ...options,
      room: { ...options.room, visibility: "public" },
    });
    await room.transition(
      "finished",
      new Date(Date.now() - 1_000).toISOString(),
    );
    const index = db
      .prepare(
        "SELECT room_id FROM flarelobby_custom_room_index WHERE room_id = ?",
      )
      .bind(roomId);
    await db
      .prepare(`CREATE TRIGGER fail_room_delete
      BEFORE DELETE ON flarelobby_custom_room_index
      WHEN OLD.room_id LIKE 'room-delete-retry-%'
      BEGIN SELECT RAISE(ABORT, 'test index failure'); END`)
      .run();
    try {
      const now = Date.now();
      const alarm = await runInDurableObject(
        room,
        async (instance: RoomDurableObject, state) => {
          await instance.alarm();
          return state.storage.getAlarm();
        },
      );
      expect(alarm).toBeGreaterThan(now);
      expect((await room.getSnapshot())?.state.status).toBe("finished");
      expect(await index.first()).toEqual({ room_id: roomId });
    } finally {
      await db.prepare("DROP TRIGGER fail_room_delete").run();
    }
    await runInDurableObject(
      room,
      async (instance: RoomDurableObject, state) => {
        state.storage.sql.exec(
          "UPDATE flarelobby_room_scheduled_operations SET due_at = 0 WHERE kind = 'room_retention'",
        );
        await instance.alarm();
        expect(await state.storage.getAlarm()).toBeNull();
      },
    );
    expect(await room.getSnapshot()).toBeNull();
    expect(await index.first()).toBeNull();
  });

  it("処理済みコマンドを SQLite に保存し、同じ requestId の再送を返す", async () => {
    const roomId = `room-command-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    await room.initialize(createRoomOptions(roomId));

    const command = {
      requestId: "request-1",
      command: "room.set_ready",
      payload: { ready: true },
      result: { revision: 1 },
      createdAt: 1_000,
    } as const;

    await expect(room.recordProcessedCommand(command)).resolves.toEqual(
      command,
    );
    await expect(room.recordProcessedCommand(command)).resolves.toEqual(
      command,
    );
    const conflictCode = await runInDurableObject(
      room,
      async (instance: RoomDurableObject) => {
        try {
          await instance.recordProcessedCommand({
            ...command,
            payload: { ready: false },
          });
        } catch (error) {
          return (error as { code?: string }).code;
        }

        return undefined;
      },
    );
    expect(conflictCode).toBe("CONFLICT");
  });

  it("状態イベント履歴を上限件数で保持し、古い履歴を削除する", async () => {
    const roomId = `room-event-history-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const hostPrincipal = await createGatewayPrincipal(
      `principal-event-history-${crypto.randomUUID()}`,
      "player-host",
    );

    await room.initialize(
      createRoomOptions(roomId, {
        eventHistoryLimit: 2,
      }),
    );

    await room.setReady({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      ready: true,
    });
    await room.setReady({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      ready: false,
    });
    await room.setReady({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      ready: true,
    });

    await runInDurableObject(room, (_instance, state) => {
      expect(
        state.storage.sql
          .exec<{ revision: number }>(
            "SELECT revision FROM flarelobby_room_events ORDER BY revision ASC",
          )
          .toArray()
          .map((event) => event.revision),
      ).toEqual([2, 3]);
    });
  });

  it("ホストの切断猶予終了後に最古のプレイヤーへ自動移譲する", async () => {
    const roomId = `room-disconnect-grace-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const hostPrincipal = await createGatewayPrincipal(
      `principal-disconnect-grace-${crypto.randomUUID()}`,
      "player-host",
    );

    await room.initialize(
      createRoomOptions(roomId, {
        disconnectGracePeriodMs: 0,
        participants: [
          {
            kind: "player",
            id: "participant-host",
            player: { id: "player-host" },
            teamId: null,
            ready: true,
          },
          {
            kind: "player",
            id: "participant-oldest",
            player: { id: "player-oldest" },
            teamId: null,
            ready: false,
          },
        ],
      }),
    );

    const disconnectedAt = new Date(Date.now() - 1_000).toISOString();
    await room.disconnect({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      role: "player",
      at: disconnectedAt,
    });

    await runInDurableObject(room, async (instance: RoomDurableObject) => {
      await instance.alarm();
    });

    const snapshot = await room.getSnapshot();
    if (snapshot === null) {
      throw new Error("切断猶予処理後のスナップショットがありません。");
    }

    expect(snapshot.host).toEqual({
      participantId: "participant-oldest",
      playerId: "player-oldest",
    });
    expect(
      snapshot.participants.map((participant: Participant) => participant.id),
    ).toEqual(["participant-oldest"]);
    expect(snapshot.revision).toBe(1);
  });
});

describe("Room Durable Object のカスタムルーム操作", () => {
  it("本人だけが準備状態と許可されたチームを変更できる", async () => {
    const roomId = `room-operations-self-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const hostPrincipal = await createGatewayPrincipal(
      "principal-host-self",
      "player-host",
    );
    const playerPrincipal = await createGatewayPrincipal(
      "principal-player-self",
      "player-self",
    );
    const outsiderPrincipal = await createGatewayPrincipal(
      "principal-outsider-self",
      "player-outsider",
    );

    await room.initialize(
      createRoomOptions(roomId, {
        maxPlayers: 2,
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
            id: "participant-self",
            player: { id: "player-self" },
            teamId: null,
            ready: false,
          },
        ],
      }),
    );

    const ready = await room.setReady({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      ready: true,
    });
    expect(ready.revision).toBe(1);
    expect(ready.participants[0]).toMatchObject({ ready: true });

    const selected = await room.selectTeam({
      gatewayPrincipal: playerPrincipal,
      participantId: "participant-self",
      teamId: "blue",
    });
    expect(selected.revision).toBeGreaterThan(ready.revision);
    expect(selected.participants).toContainEqual({
      kind: "player",
      id: "participant-self",
      player: { id: "player-self" },
      teamId: "blue",
      ready: false,
    });

    expect(
      await readErrorCode(() =>
        room.selectTeam({
          gatewayPrincipal: playerPrincipal,
          participantId: "participant-self",
          teamId: "unknown",
        }),
      ),
    ).toBe("CONFLICT");

    expect(
      await readErrorCode(() =>
        room.setReady({
          gatewayPrincipal: outsiderPrincipal,
          participantId: "participant-host",
          ready: false,
        }),
      ),
    ).toBe("FORBIDDEN");

    const disconnected = await room.disconnect({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
    });
    expect(disconnected.host).toEqual({
      participantId: "participant-host",
      playerId: "player-host",
    });
    expect(disconnected.revision).toBe(selected.revision);
  });

  it("ホストだけが設定更新・移譲・強制退出を実行できる", async () => {
    const roomId = `room-operations-host-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const hostPrincipal = await createGatewayPrincipal(
      "principal-host-operation",
      "player-host",
    );
    const playerOnePrincipal = await createGatewayPrincipal(
      "principal-player-one-operation",
      "player-one",
    );
    const playerTwoPrincipal = await createGatewayPrincipal(
      "principal-player-two-operation",
      "player-two",
    );

    await room.initialize(
      createRoomOptions(roomId, {
        maxPlayers: 3,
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
            id: "participant-one",
            player: { id: "player-one" },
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
    });
    expect(updated.room.settings).toEqual({ map: "desert" });

    expect(
      await readErrorCode(() =>
        room.updateSettings({
          gatewayPrincipal: playerOnePrincipal,
          participantId: "participant-one",
          settings: { map: "cheat" },
        }),
      ),
    ).toBe("FORBIDDEN");

    const transferred = await room.transferHost({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      targetParticipantId: "participant-one",
      requestId: "transfer-host-once",
    });
    expect(transferred.host).toEqual({
      participantId: "participant-one",
      playerId: "player-one",
    });
    expect(transferred.revision).toBeGreaterThan(updated.revision);

    expect(
      await readErrorCode(() =>
        room.kick({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          targetParticipantId: "participant-two",
        }),
      ),
    ).toBe("FORBIDDEN");

    const kicked = await room.kick({
      gatewayPrincipal: playerOnePrincipal,
      participantId: "participant-one",
      targetPlayerId: "player-two",
      reason: "AFK",
    });
    expect(kicked.revision).toBeGreaterThan(transferred.revision);
    expect(
      kicked.participants.map((participant: Participant) => participant.id),
    ).toEqual(["participant-host", "participant-one"]);

    expect(
      await readErrorCode(() =>
        room.startMatch({
          gatewayPrincipal: playerTwoPrincipal,
          participantId: "participant-two",
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("ホスト退出時に最古のプレイヤーへ自動移譲する", async () => {
    const roomId = `room-operations-leave-host-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const hostPrincipal = await createGatewayPrincipal(
      "principal-host-leave",
      "player-host",
    );

    await room.initialize(
      createRoomOptions(roomId, {
        maxPlayers: 3,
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
            id: "participant-oldest",
            player: { id: "player-oldest" },
            teamId: null,
            ready: false,
          },
          {
            kind: "player",
            id: "participant-newest",
            player: { id: "player-newest" },
            teamId: null,
            ready: false,
          },
        ],
      }),
    );

    await runInDurableObject(room, (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE flarelobby_room_participants
         SET joined_at = CASE participant_id
           WHEN 'participant-host' THEN 10
           WHEN 'participant-oldest' THEN 20
           WHEN 'participant-newest' THEN 30
         END`,
      );
    });

    const left = await room.leave({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      role: "player",
      requestId: "host-leave-once",
    });
    expect(left.snapshot.host).toEqual({
      participantId: "participant-oldest",
      playerId: "player-oldest",
    });
    expect(
      left.snapshot.participants.map(
        (participant: Participant) => participant.id,
      ),
    ).toEqual(["participant-oldest", "participant-newest"]);

    const resent = await room.leave({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      role: "player",
      requestId: "host-leave-once",
    });
    expect(resent).toEqual(left);
  });

  it("開始条件を検証し、準備完了後に対戦中へ遷移する", async () => {
    const roomId = `room-operations-start-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const hostPrincipal = await createGatewayPrincipal(
      "principal-host-start",
      "player-host",
    );
    const playerPrincipal = await createGatewayPrincipal(
      "principal-player-start",
      "player-start",
    );

    await room.initialize(
      createRoomOptions(roomId, {
        maxPlayers: 3,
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
            id: "participant-start",
            player: { id: "player-start" },
            teamId: null,
            ready: false,
          },
        ],
      }),
    );

    expect(
      await readErrorCode(() =>
        room.startMatch({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          at: "2026-08-11T00:00:00.000Z",
        }),
      ),
    ).toBe("CONFLICT");

    await room.setReady({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      ready: true,
    });
    await room.setReady({
      gatewayPrincipal: playerPrincipal,
      participantId: "participant-start",
      ready: true,
    });

    const started = await room.startMatch({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
      at: "2026-08-11T00:00:00.000Z",
    });
    expect(started.state).toEqual({
      status: "in_progress",
      startedAt: "2026-08-11T00:00:00.000Z",
    });
    expect(started.revision).toBe(4);

    expect(
      await readErrorCode(() =>
        room.setReady({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          ready: false,
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("時刻を省略した開始・閉鎖の再送は初回の時刻と revision を返す", async () => {
    const id = `room-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(id);
    const host = {
      gatewayPrincipal: await createGatewayPrincipal("host", "player-host"),
      participantId: "participant-host",
    };
    await room.initialize(
      createRoomOptions(id, {
        minimumPlayers: 1,
        finishedRoomRetentionMs: 60_000,
      }),
    );
    await room.setReady({ ...host, ready: true });
    for (const command of ["startMatch", "close"] as const) {
      const request = { ...host, requestId: command, requestPayload: {} };
      const first = await room[command](request);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(await room[command](request)).toEqual(first);
      expect(
        await readErrorCode(() =>
          room[command]({ ...request, at: "2026-08-11T00:00:00.000Z" }),
        ),
      ).toBe("CONFLICT");
    }
  });

  it("同じ要求 ID の再送では revision を二重に増やさず、閉鎖後の操作を拒否する", async () => {
    const roomId = `room-operations-idempotency-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const hostPrincipal = await createGatewayPrincipal(
      "principal-host-idempotency",
      "player-host",
    );

    await room.initialize(
      createRoomOptions(roomId, {
        maxPlayers: 1,
        minimumPlayers: 1,
        finishedRoomRetentionMs: 60_000,
      }),
    );

    const readyResults = await Promise.all(
      Array.from({ length: 3 }, () =>
        room.setReady({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          ready: true,
          requestId: "ready-once",
        }),
      ),
    );
    expect(
      new Set(
        readyResults.map((result: RoomOperationResult) => result.revision),
      ),
    ).toEqual(new Set([1]));
    expect((await room.getSnapshot())?.revision).toBe(1);

    const closeAt = new Date(Date.now() + 1_000).toISOString();
    const closeResults = await Promise.all(
      Array.from({ length: 2 }, () =>
        room.close({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          requestId: "close-once",
          at: closeAt,
        }),
      ),
    );
    expect(
      new Set(
        closeResults.map((result: RoomOperationResult) => result.revision),
      ),
    ).toEqual(new Set([2]));
    expect(closeResults[0]?.state.status).toBe("finished");

    expect(
      await readErrorCode(() =>
        room.setReady({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          ready: false,
        }),
      ),
    ).toBe("ROOM_FINISHED");
    expect(
      await readErrorCode(() =>
        room.updateSettings({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          settings: { map: "desert" },
        }),
      ),
    ).toBe("ROOM_FINISHED");
    expect(
      await readErrorCode(() =>
        room.leave({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          role: "player",
        }),
      ),
    ).toBe("ROOM_FINISHED");
  });
});
