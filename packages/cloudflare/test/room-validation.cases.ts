import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Participant, JsonValue } from "@flarelobby/core";

import type {
  RoomInitializationOptions,
  RoomScheduledOperationKind,
  RoomStateTransitionOptions,
  RoomDurableObject,
} from "../src/index.js";

import {
  createRoomOptions,
  createGatewayPrincipal,
  readErrorCode,
} from "./room-fixtures.js";

describe("Room Durable Object の参加認証と入力検証", () => {
  it("招待コード制ルームは正しい招待コードでの参加だけを許可する", async () => {
    const roomId = `room-join-invitation-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    await room.initialize(
      createRoomOptions(roomId, {
        joinMethod: "invitation",
        maxPlayers: 4,
      }),
    );
    const joiner = await createGatewayPrincipal(
      `principal-invitation-${crypto.randomUUID()}`,
      "player-invitation",
    );

    expect(
      await readErrorCode(() =>
        room.join({ gatewayPrincipal: joiner, role: "player" }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await readErrorCode(() =>
        room.join({
          gatewayPrincipal: joiner,
          role: "player",
          invitationCode: "000000",
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await readErrorCode(() =>
        room.join({
          gatewayPrincipal: joiner,
          role: "player",
          invitationCode: "",
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.join({
          gatewayPrincipal: joiner,
          role: "player",
          invitationCode: "A".repeat(129),
        }),
      ),
    ).toBe("INVALID_PAYLOAD");

    const joined = await room.join({
      gatewayPrincipal: joiner,
      role: "player",
      // 小文字で指定しても大文字へ正規化されて照合されます。
      invitationCode: "4f9k2d",
    });
    expect(joined.role).toBe("player");
    expect(joined.snapshot.participants).toContainEqual({
      kind: "player",
      id: joined.participantId,
      player: { id: "player-invitation" },
      teamId: null,
      ready: false,
    });
  });

  it("パスワード制ルームは保存したハッシュと一致するパスワードでの参加だけを許可する", async () => {
    const roomId = `room-join-password-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    await room.initialize(
      createRoomOptions(roomId, {
        joinMethod: "password",
        password: "room-pass-1234",
        maxPlayers: 4,
      }),
    );
    const joiner = await createGatewayPrincipal(
      `principal-password-${crypto.randomUUID()}`,
      "player-password",
    );

    expect(
      await readErrorCode(() =>
        room.join({ gatewayPrincipal: joiner, role: "player" }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await readErrorCode(() =>
        room.join({
          gatewayPrincipal: joiner,
          role: "player",
          password: "wrong-pass",
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await readErrorCode(() =>
        room.join({ gatewayPrincipal: joiner, role: "player", password: "" }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.join({
          gatewayPrincipal: joiner,
          role: "player",
          password: "p".repeat(129),
        }),
      ),
    ).toBe("INVALID_PAYLOAD");

    const joined = await room.join({
      gatewayPrincipal: joiner,
      role: "player",
      password: "room-pass-1234",
    });
    expect(joined.role).toBe("player");
    expect(joined.snapshot.participants).toHaveLength(2);
  });

  it("対戦ルームはホストや既定参加者なしで初期化され、Pool を検証する", async () => {
    const roomId = `room-init-match-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const pool = {
      id: "pool-match-init",
      gameId: "game-1",
      seasonId: "season-1",
      mode: "casual",
      region: "ap-northeast-1",
      maxPartySize: 2,
      teamSize: 1,
    } as const;

    const initialized = await room.initialize({
      room: {
        id: roomId,
        kind: "match",
        matchId: `match-${crypto.randomUUID()}`,
        pool,
        settings: {},
        metadata: {},
      },
    });

    expect(initialized.room).toMatchObject({ kind: "match", pool });
    expect(initialized.host).toBeUndefined();
    expect(initialized.participants).toEqual([]);
    expect(initialized.teams).toEqual([]);

    const brokenPoolRoomId = `room-init-match-broken-${crypto.randomUUID()}`;
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(brokenPoolRoomId).initialize({
          room: {
            id: brokenPoolRoomId,
            kind: "match",
            matchId: `match-${crypto.randomUUID()}`,
            pool: { ...pool, region: "" },
            settings: {},
            metadata: {},
          },
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
  });

  it("初期化時の設定・参加者・チームの入力を検証する", async () => {
    // settings がオブジェクトでないカスタムルーム
    const invalidSettingsRoomId = `room-init-settings-${crypto.randomUUID()}`;
    const invalidSettingsOptions = createRoomOptions(invalidSettingsRoomId);
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(invalidSettingsRoomId).initialize({
          ...invalidSettingsOptions,
          room: {
            ...invalidSettingsOptions.room,
            settings: [
              "broken",
            ] as unknown as typeof invalidSettingsOptions.room.settings,
          },
        }),
      ),
    ).toBe("INVALID_PAYLOAD");

    // 参加者 ID の重複
    const duplicateParticipantRoomId = `room-init-duplicate-participant-${crypto.randomUUID()}`;
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(duplicateParticipantRoomId).initialize(
          createRoomOptions(duplicateParticipantRoomId, {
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
                id: "participant-host",
                player: { id: "player-host" },
                teamId: null,
                ready: true,
              },
            ],
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");

    // プレイヤー参加者に準備状態がない
    const missingReadyRoomId = `room-init-missing-ready-${crypto.randomUUID()}`;
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(missingReadyRoomId).initialize(
          createRoomOptions(missingReadyRoomId, {
            participants: [
              {
                kind: "player",
                id: "participant-host",
                player: { id: "player-host" },
                teamId: null,
              },
            ] as unknown as Participant[],
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");

    // 不明な参加者種別
    const unknownKindRoomId = `room-init-unknown-kind-${crypto.randomUUID()}`;
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(unknownKindRoomId).initialize(
          createRoomOptions(unknownKindRoomId, {
            participants: [
              {
                kind: "moderator",
                id: "participant-moderator",
                player: { id: "player-moderator" },
              },
            ] as unknown as Participant[],
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");

    // チーム ID の重複
    const duplicateTeamRoomId = `room-init-duplicate-team-${crypto.randomUUID()}`;
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(duplicateTeamRoomId).initialize(
          createRoomOptions(duplicateTeamRoomId, {
            teams: [{ id: "red" }, { id: "red" }],
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");

    // チームが配列でない
    const nonArrayTeamsRoomId = `room-init-non-array-teams-${crypto.randomUUID()}`;
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(nonArrayTeamsRoomId).initialize(
          createRoomOptions(nonArrayTeamsRoomId, {
            teams: "red" as unknown as [{ id: string }],
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");

    // 観戦者はチームも準備状態も持たずに登録される
    const spectatorRoomId = `room-init-spectator-${crypto.randomUUID()}`;
    const spectatorRoom = env.FLARE_LOBBY_ROOMS.getByName(spectatorRoomId);
    await spectatorRoom.initialize(
      createRoomOptions(spectatorRoomId, {
        participants: [
          {
            kind: "player",
            id: "participant-host",
            player: { id: "player-host" },
            teamId: null,
            ready: false,
          },
          {
            kind: "spectator",
            id: "participant-spectator",
            player: { id: "player-spectator" },
          },
        ],
      }),
    );
    const spectatorSnapshot = await spectatorRoom.getSnapshot();
    expect(spectatorSnapshot?.participants).toContainEqual({
      kind: "spectator",
      id: "participant-spectator",
      player: { id: "player-spectator" },
    });
  });

  it("状態遷移・期限処理・処理済みコマンドの入力を検証する", async () => {
    const roomId = `room-validation-state-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    await room.initialize(createRoomOptions(roomId));

    // 不明な状態
    expect(
      await readErrorCode(() =>
        room.transitionState({
          status: "unknown",
          at: new Date().toISOString(),
        } as unknown as RoomStateTransitionOptions),
      ),
    ).toBe("INVALID_PAYLOAD");
    // 不正な状態変更時刻
    expect(
      await readErrorCode(() =>
        room.transitionState({
          status: "preparing",
          at: "not-a-timestamp",
        } as RoomStateTransitionOptions),
      ),
    ).toBe("INVALID_PAYLOAD");

    // 期限処理の識別子と期限
    expect(
      await readErrorCode(() =>
        room.scheduleOperation({ id: "", dueAt: Date.now() + 1_000 }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.scheduleOperation({ id: "op-invalid-due", dueAt: -1 }),
      ),
    ).toBe("INVALID_PAYLOAD");
    // 不明な期限処理種別
    expect(
      await readErrorCode(() =>
        room.scheduleOperation({
          id: "op-unknown-kind",
          dueAt: Date.now() + 1_000,
          kind: "bogus" as RoomScheduledOperationKind,
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    // 保持期限用の識別子は保持期限以外で予約できない
    expect(
      await readErrorCode(() =>
        room.scheduleOperation({
          id: "__flarelobby_room_retention__",
          dueAt: Date.now() + 1_000,
          kind: "noop",
        }),
      ),
    ).toBe("CONFLICT");
    // JSON 値にならない payload
    expect(
      await runInDurableObject(room, (instance: RoomDurableObject) =>
        readErrorCode(() =>
          instance.scheduleOperation({
            id: "op-non-json-payload",
            dueAt: Date.now() + 1_000,
            payload: (() => undefined) as unknown as JsonValue,
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");

    // 処理済みコマンドの入力
    expect(
      await readErrorCode(() =>
        room.recordProcessedCommand({
          requestId: "",
          command: "room.set_ready",
          payload: null,
          result: null,
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.recordProcessedCommand({
          requestId: "request-validation",
          command: "room.set_ready",
          payload: null,
          result: null,
          createdAt: -1,
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
  });

  it("操作の要求 ID を検証する", async () => {
    const roomId = `room-validation-request-id-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const hostPrincipal = await createGatewayPrincipal(
      `principal-host-request-id-${crypto.randomUUID()}`,
      "player-host",
    );
    await room.initialize(createRoomOptions(roomId));

    expect(
      await readErrorCode(() =>
        room.setReady({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          ready: true,
          requestId: "",
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect((await room.getSnapshot())?.revision).toBe(0);
  });
  it("参加の事前条件を個別に拒否し、同一主体の再参加を収束させる", async () => {
    const joiner = await createGatewayPrincipal(
      `principal-join-precondition-${crypto.randomUUID()}`,
      "player-join-precondition",
    );

    // 対戦ルームには参加できない
    const matchRoomId = `room-join-match-${crypto.randomUUID()}`;
    const matchRoom = env.FLARE_LOBBY_ROOMS.getByName(matchRoomId);
    await matchRoom.initialize({
      room: {
        id: matchRoomId,
        kind: "match",
        matchId: `match-${crypto.randomUUID()}`,
        pool: {
          id: "pool-join-precondition",
          gameId: "game-1",
          seasonId: "season-1",
          mode: "casual",
          region: "ap-northeast-1",
        },
        settings: {},
        metadata: {},
      },
    });
    expect(
      await readErrorCode(() =>
        matchRoom.join({ gatewayPrincipal: joiner, role: "player" }),
      ),
    ).toBe("CONFLICT");

    // 定員が空いていないカスタムルーム
    const fullRoomId = `room-join-full-${crypto.randomUUID()}`;
    const fullRoom = env.FLARE_LOBBY_ROOMS.getByName(fullRoomId);
    const hostPrincipal = await createGatewayPrincipal(
      `principal-join-host-${crypto.randomUUID()}`,
      "player-host",
    );
    await fullRoom.initialize(createRoomOptions(fullRoomId, { maxPlayers: 1 }));
    expect(
      await readErrorCode(() =>
        fullRoom.join({ gatewayPrincipal: joiner, role: "player" }),
      ),
    ).toBe("ROOM_FULL");

    // 同じ主体を別の役割で重複参加させられない
    expect(
      await readErrorCode(() =>
        fullRoom.join({
          gatewayPrincipal: hostPrincipal,
          role: "spectator",
        }),
      ),
    ).toBe("CONFLICT");

    // 同じ役割での再参加は既存の参加者として収束する
    const rejoined = await fullRoom.join({
      gatewayPrincipal: hostPrincipal,
      role: "player",
    });
    expect(rejoined.participantId).toBe("participant-host");

    // 閉鎖済みルームには参加できない
    await fullRoom.close({
      gatewayPrincipal: hostPrincipal,
      participantId: "participant-host",
    });
    expect(
      await readErrorCode(() =>
        fullRoom.join({ gatewayPrincipal: joiner, role: "player" }),
      ),
    ).toBe("ROOM_FINISHED");
  });
});

describe("Room Durable Object の未初期化状態と入力検証", () => {
  it("未初期化 Room への状態操作を CONFLICT で拒否する", async () => {
    const roomId = `room-uninitialized-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const principal = await createGatewayPrincipal(
      "principal-uninitialized",
      "player-uninitialized",
    );

    expect(await room.getSnapshot()).toBeNull();
    expect(
      await readErrorCode(() =>
        room.join({ gatewayPrincipal: principal, role: "player" }),
      ),
    ).toBe("CONFLICT");
    expect(
      await readErrorCode(() =>
        room.leave({
          gatewayPrincipal: principal,
          participantId: "participant-host",
          role: "player",
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await readErrorCode(() =>
        room.setReady({
          gatewayPrincipal: principal,
          participantId: "participant-host",
          ready: true,
        }),
      ),
    ).toBe("CONFLICT");
    expect(await readErrorCode(() => room.transition("preparing"))).toBe(
      "CONFLICT",
    );
    expect(
      await readErrorCode(() =>
        room.scheduleOperation({ id: "op-uninit", dueAt: Date.now() + 1_000 }),
      ),
    ).toBe("CONFLICT");
    expect(
      await readErrorCode(() =>
        room.recordProcessedCommand({
          requestId: "request-uninit",
          command: "room.set_ready",
          payload: null,
          result: null,
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("初期化入力の不足と範囲外の値を個別に拒否する", async () => {
    const baseRoomId = `room-init-validation-${crypto.randomUUID()}`;
    const base = createRoomOptions(baseRoomId);

    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-no-code-${crypto.randomUUID()}`,
        ).initialize({
          ...base,
          room: { ...base.room, invitationCode: "" },
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-no-host-${crypto.randomUUID()}`,
        ).initialize({
          ...base,
          host: undefined,
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-broken-host-${crypto.randomUUID()}`,
        ).initialize({
          ...base,
          host: { participantId: "", playerId: "" },
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-pass-no-pass-${crypto.randomUUID()}`,
        ).initialize(
          createRoomOptions(`room-init-pass-no-pass-${crypto.randomUUID()}`, {
            joinMethod: "password",
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-public-with-pass-${crypto.randomUUID()}`,
        ).initialize(
          createRoomOptions(
            `room-init-public-with-pass-${crypto.randomUUID()}`,
            {
              joinMethod: "public",
              password: "room-pass",
            },
          ),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-bad-kind-${crypto.randomUUID()}`,
        ).initialize({
          ...base,
          room: { ...base.room, kind: "arena" as unknown as "custom" },
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-bad-participants-${crypto.randomUUID()}`,
        ).initialize({
          ...base,
          participants: "host" as unknown as Participant[],
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-bad-conditions-${crypto.randomUUID()}`,
        ).initialize({
          ...base,
          startConditions:
            "nope" as unknown as RoomInitializationOptions["startConditions"],
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-bad-ready-${crypto.randomUUID()}`,
        ).initialize({
          ...base,
          requireAllPlayersReady: "yes" as unknown as boolean,
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-min-over-${crypto.randomUUID()}`,
        ).initialize(
          createRoomOptions(`room-init-min-over-${crypto.randomUUID()}`, {
            maxPlayers: 2,
            minimumPlayers: 3,
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-max-players-${crypto.randomUUID()}`,
        ).initialize(
          createRoomOptions(`room-init-max-players-${crypto.randomUUID()}`, {
            maxPlayers: 0,
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-max-spec-${crypto.randomUUID()}`,
        ).initialize(
          createRoomOptions(`room-init-max-spec-${crypto.randomUUID()}`, {
            maxSpectators: -1,
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-resume-ttl-${crypto.randomUUID()}`,
        ).initialize(
          createRoomOptions(`room-init-resume-ttl-${crypto.randomUUID()}`, {
            resumeTokenTtlMs: 0,
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-grace-${crypto.randomUUID()}`,
        ).initialize(
          createRoomOptions(`room-init-grace-${crypto.randomUUID()}`, {
            disconnectGracePeriodMs: -1,
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-history-${crypto.randomUUID()}`,
        ).initialize(
          createRoomOptions(`room-init-history-${crypto.randomUUID()}`, {
            eventHistoryLimit: 0,
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-retention-${crypto.randomUUID()}`,
        ).initialize(
          createRoomOptions(`room-init-retention-${crypto.randomUUID()}`, {
            finishedRoomRetentionMs: -1,
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        env.FLARE_LOBBY_ROOMS.getByName(
          `room-init-cmd-retention-${crypto.randomUUID()}`,
        ).initialize(
          createRoomOptions(`room-init-cmd-retention-${crypto.randomUUID()}`, {
            processedCommandRetentionMs: 0,
          }),
        ),
      ),
    ).toBe("INVALID_PAYLOAD");
  });

  it("操作入力の型と識別子を個別に検証する", async () => {
    const roomId = `room-input-validation-${crypto.randomUUID()}`;
    const room = env.FLARE_LOBBY_ROOMS.getByName(roomId);
    const hostPrincipal = await createGatewayPrincipal(
      "principal-host-input",
      "player-host",
    );

    await room.initialize(createRoomOptions(roomId));

    expect(
      await readErrorCode(() =>
        room.setReady({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          ready: "yes" as unknown as boolean,
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.setReady({
          gatewayPrincipal: hostPrincipal,
          participantId: "   ",
          ready: true,
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.setReady({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          ready: true,
          requestPayload: (() => undefined) as unknown as JsonValue,
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.updateSettings({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          settings: "desert" as unknown as Record<string, never>,
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.leave({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          role: "moderator" as unknown as "player",
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.join({
          gatewayPrincipal: hostPrincipal,
          role: "moderator" as unknown as "player",
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.disconnect({
          gatewayPrincipal: hostPrincipal,
          participantId: "",
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect(
      await readErrorCode(() =>
        room.disconnect({
          gatewayPrincipal: hostPrincipal,
          participantId: "participant-host",
          at: "not-a-timestamp",
        }),
      ),
    ).toBe("INVALID_PAYLOAD");
    expect((await room.getSnapshot())?.revision).toBe(0);
  });
});
