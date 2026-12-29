import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  MatchPoolDurableObject,
  createMatchmakingMatchId,
  createMatchmakingRoomId,
} from "../src/index.js";
import type { MatchCandidate } from "@flarelobby/core";
import type { MatchmakingMatchResult } from "../src/index.js";

import {
  createPool,
  createGatewayPrincipal,
  createInitializedPool,
  createTicketOptions,
  getQueuedAt,
  extractErrorCode,
  captureErrorCode,
} from "./match-pool-fixtures.js";
describe("Match Pool Durable Object の予約と成立", () => {
  it("候補探索と成立意図の取得は入力を検証し、意図は識別子の種類ごとに読める", async () => {
    const { pool, stub } = await createInitializedPool();
    const firstPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const secondPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const first = await stub.createTicket(
      createTicketOptions(firstPrincipal, {
        rating: 1_500,
        expiresAt: Date.now() + 300_000,
      }),
    );
    const second = await stub.createTicket(
      createTicketOptions(secondPrincipal, {
        rating: 1_600,
        expiresAt: Date.now() + 300_000,
      }),
    );
    const thirdPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    await stub.createTicket(
      createTicketOptions(thirdPrincipal, { rating: 300 }),
    );

    const immediate = await stub.findCandidates({
      now: new Date().toISOString(),
    });
    expect(immediate.candidates).toHaveLength(0);
    expect(immediate.inspectedTicketCount).toBe(3);

    const queuedAt = Math.max(
      Date.parse(getQueuedAt(first)),
      Date.parse(getQueuedAt(second)),
    );
    const atBoundary = await stub.searchCandidates({ now: queuedAt + 20_000 });
    expect(atBoundary.candidates).toHaveLength(1);

    const reserved = await stub.findAndReserveCandidates({
      now: queuedAt + 20_000,
    });
    expect(reserved.candidates).toHaveLength(1);

    // 遠い未来の now では待機行がすべて対象外になる
    const future = await stub.searchAndReserveCandidates({
      now: Date.now() + 10 * 60_000,
    });
    expect(future.candidates).toHaveLength(0);
    expect(future.inspectedTicketCount).toBe(0);
    expect(future.nextSearchAt).toBeNull();

    const matched = await stub.getTicket(first.id);
    if (matched === null || matched.status !== "matched") {
      throw new Error("候補が自動成立していません");
    }
    const result = matched.result;
    await expect(stub.getMatchIntent(result.matchId)).resolves.toMatchObject({
      matchId: result.matchId,
      status: "matched",
    });
    await expect(
      stub.getMatchIntent(result.candidate.id),
    ).resolves.toMatchObject({
      candidate: result.candidate,
      status: "matched",
    });
    await expect(
      stub.getMatchIntent({ matchId: result.matchId }),
    ).resolves.toMatchObject({ status: "matched" });
    await expect(
      stub.getMatchIntent({ candidateId: result.candidate.id }),
    ).resolves.toMatchObject({ status: "matched" });
    await expect(
      stub.getMatchIntent(`candidate-${crypto.randomUUID()}`),
    ).resolves.toBeNull();

    await expect(
      captureErrorCode(stub, (instance) => instance.getMatchIntent({})),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.processPendingMatches({ maxMatches: 0 }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.processPendingMatches({ now: -1 }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.searchCandidates({ now: "not-a-timestamp" }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");

    await expect(stub.settleMatches()).resolves.toEqual([]);
    await expect(stub.processMatchmaking()).resolves.toEqual([]);

    await expect(stub.getSnapshot()).resolves.toMatchObject({
      pool,
      waitingCount: 1,
      activeCount: 1,
      ticketCount: 3,
    });
  });

  it("matchCandidate は成立済み結果の再適用を冪等に返し、不整合な適用を CONFLICT で拒否する", async () => {
    const { stub } = await createInitializedPool();
    const firstPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const secondPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const first = await stub.createTicket(
      createTicketOptions(firstPrincipal, { rating: 1_500 }),
    );
    await stub.createTicket(
      createTicketOptions(secondPrincipal, { rating: 1_575 }),
    );

    const matched = await stub.getTicket(first.id);
    if (matched === null || matched.status !== "matched") {
      throw new Error("候補が自動成立していません");
    }

    // RPC 境界で ticketIds が配列へ広げて見えるため、契約型へ戻す。
    const result = matched.result as MatchmakingMatchResult;
    await runInDurableObject(stub, async (instance: MatchPoolDurableObject) => {
      const [appliedFirst, appliedSecond] = await instance.matchCandidate({
        result,
      });
      expect(appliedFirst.status).toBe("matched");
      expect(appliedSecond.status).toBe("matched");
    });

    // 同一チケットへ異なる結果は適用できない
    const altered = {
      ...result,
      createdAt: new Date(Date.parse(result.createdAt) + 1).toISOString(),
    };
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.matchCandidate({ result: altered }),
      ),
    ).resolves.toBe("CONFLICT");

    // 正常系の型を持つが対象チケットが存在しない成立結果
    const fabricatedMatchId = createMatchmakingMatchId("candidate-fabricated");
    const fabricated = {
      matchId: fabricatedMatchId,
      candidate: {
        id: "candidate-fabricated",
        pool: matched.pool,
        ticketIds: ["ticket_left", "ticket_right"],
        createdAt: new Date().toISOString(),
      },
      room: {
        id: createMatchmakingRoomId(fabricatedMatchId),
        kind: "match",
        matchId: fabricatedMatchId,
        pool: matched.pool,
        settings: {},
        metadata: {},
      },
      createdAt: new Date().toISOString(),
    } as MatchmakingMatchResult;
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.matchCandidate({ result: fabricated }),
      ),
    ).resolves.toBe("CONFLICT");

    // 待機中チケットと成立済みチケットの混在は予約済み候補として扱えない
    const thirdPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const third = await stub.createTicket(
      createTicketOptions(thirdPrincipal, { rating: 300 }),
    );
    const mixed = {
      ...fabricated,
      candidate: {
        ...fabricated.candidate,
        id: "candidate-mixed",
        ticketIds: [first.id, third.id] as const,
      },
    };
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.matchTickets({
          result: mixed as MatchmakingMatchResult,
        }),
      ),
    ).resolves.toBe("CONFLICT");
  });

  it("成立処理中の Match Pool は Room 設定を変更できない", async () => {
    const pool = createPool();
    const { stub } = await createInitializedPool(pool);
    const firstPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const secondPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    await stub.createTicket(
      createTicketOptions(firstPrincipal, { rating: 1_500 }),
    );
    await stub.createTicket(
      createTicketOptions(secondPrincipal, { rating: 2_500 }),
    );

    // 障害復旧の途中で pending の成立意図が残った状態を再現する
    await runInDurableObject(
      stub,
      (_instance: MatchPoolDurableObject, state) => {
        const now = Date.now();
        state.storage.sql.exec(
          `INSERT INTO flarelobby_matchmaking_match_intents (
             match_id, candidate_id, pool_id, room_id, candidate_json,
             initialization_json, status, attempt_count, max_attempts,
             next_attempt_at, created_at, updated_at
           ) VALUES ('match_seed', 'candidate_seed', ?, 'room_seed', '{}', '{}',
             'pending', 0, 8, ?, ?, ?)`,
          pool.id,
          now + 3_600_000,
          now,
          now,
        );
      },
    );

    await expect(
      captureErrorCode(stub, (instance) =>
        instance.initialize({
          pool,
          matchRoom: { teamIds: ["alpha", "bravo"] },
        }),
      ),
    ).resolves.toBe("CONFLICT");
  });

  it("reserveCandidate は候補の形状と Pool 一致を検証する", async () => {
    const { pool, stub } = await createInitializedPool();
    const asCandidate = (value: unknown): MatchCandidate =>
      value as MatchCandidate;

    await expect(
      captureErrorCode(stub, (instance) =>
        instance.reserveCandidate({ candidate: asCandidate(null) }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.reserveCandidate({
          candidate: asCandidate({
            id: `candidate-${crypto.randomUUID()}`,
            pool,
            ticketIds: ["ticket_only"],
            createdAt: new Date().toISOString(),
          }),
        }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.reserveCandidate({
          candidate: asCandidate({
            id: `candidate-${crypto.randomUUID()}`,
            pool,
            ticketIds: ["ticket_same", "ticket_same"],
            createdAt: new Date().toISOString(),
          }),
        }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.reserveCandidate({
          candidate: asCandidate({
            id: `candidate-${crypto.randomUUID()}`,
            pool: { ...pool, id: `other-${pool.id}` },
            ticketIds: ["ticket_left", "ticket_right"],
            createdAt: new Date().toISOString(),
          }),
        }),
      ),
    ).resolves.toBe("CONFLICT");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.reserveCandidate({
          candidate: asCandidate({
            id: `candidate-${crypto.randomUUID()}`,
            pool,
            ticketIds: ["ticket_left", "ticket_right"],
            createdAt: new Date().toISOString(),
          }),
        }),
      ),
    ).resolves.toBe("CONFLICT");
  });

  it("検索幅外の 2 件でも reserveTicket / reserveTickets で確保し成立できる", async () => {
    const { pool, stub } = await createInitializedPool();
    const firstPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const secondPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const first = await stub.createTicket(
      createTicketOptions(firstPrincipal, {
        rating: 1_500,
        expiresAt: Date.now() + 300_000,
      }),
    );
    const second = await stub.createTicket(
      createTicketOptions(secondPrincipal, {
        rating: 2_500,
        expiresAt: Date.now() + 300_000,
      }),
    );

    const single = await stub.reserveTicket({
      candidate: {
        id: `candidate-${crypto.randomUUID()}`,
        pool,
        ticketIds: [first.id, second.id],
        createdAt: new Date().toISOString(),
      },
    });
    expect(single.id).toBe(first.id);
    // 確保後は直ちに成立処理が進むため matched へ到達する
    expect(single.status).toBe("matched");

    const thirdPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const fourthPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const third = await stub.createTicket(
      createTicketOptions(thirdPrincipal, {
        rating: 1_300,
        expiresAt: Date.now() + 300_000,
      }),
    );
    const fourth = await stub.createTicket(
      createTicketOptions(fourthPrincipal, {
        rating: 2_300,
        expiresAt: Date.now() + 300_000,
      }),
    );
    const [pairedFirst, pairedSecond] = await stub.reserveTickets({
      candidate: {
        id: `candidate-${crypto.randomUUID()}`,
        pool,
        ticketIds: [third.id, fourth.id],
        createdAt: new Date().toISOString(),
      },
    });
    expect(pairedFirst?.status).toBe("matched");
    expect(pairedSecond?.status).toBe("matched");
  });

  it("matchCandidate は成立結果の Room 形状と Pool 一致を検証する", async () => {
    const { pool, stub } = await createInitializedPool();
    const matchId = createMatchmakingMatchId(
      `candidate-${crypto.randomUUID()}`,
    );
    const base = {
      matchId,
      candidate: {
        id: `candidate-${crypto.randomUUID()}`,
        pool,
        ticketIds: ["ticket_left", "ticket_right"] as const,
        createdAt: new Date().toISOString(),
      },
      createdAt: new Date().toISOString(),
    };
    const room = {
      id: createMatchmakingRoomId(matchId),
      kind: "match",
      matchId,
      pool,
      settings: {},
      metadata: {},
    } as const;

    await expect(
      captureErrorCode(stub, (instance) =>
        instance.matchCandidate({ result: null as never }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.matchCandidate({
          result: {
            ...base,
            room: { ...room, kind: "duel" },
          } as never,
        }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.matchCandidate({
          result: {
            ...base,
            room: { ...room, pool: { ...pool, id: `other-${pool.id}` } },
          } as never,
        }),
      ),
    ).resolves.toBe("CONFLICT");
  });
});
describe("MatchPool 破損データの処理", () => {
  it.each(["{", "{}"])(
    "作成結果の保存データが壊れていても再送で別チケットを作らない (%s)",
    async (garbage) => {
      const { stub } = await createInitializedPool();
      const gatewayPrincipal = await createGatewayPrincipal(
        crypto.randomUUID(),
      );
      const request = createTicketOptions(gatewayPrincipal);
      const ticket = await stub.createTicket(request);
      await stub.cancelTicket({ gatewayPrincipal, ticketId: ticket.id });
      const before = await stub.getSnapshot();
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE flarelobby_matchmaking_processed_commands SET result_json = ? WHERE request_id = ?",
          garbage,
          request.requestId,
        );
      });
      expect(
        await captureErrorCode(stub, (instance) =>
          instance.createTicket(request),
        ),
      ).toBe("CONNECTION_FAILED");
      expect(await stub.getSnapshot()).toEqual(before);
      expect((await stub.getTicket(ticket.id))?.status).toBe("cancelled");
    },
  );

  it("壊れた構成員 JSON のチケット読取は失敗する", async () => {
    const { pool, stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const created = await stub.createTicket(
      createTicketOptions(principal, { rating: 1_500, pool }),
    );

    for (const garbage of ["[]", '[{"id":1}]']) {
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE flarelobby_matchmaking_tickets SET members_json = ? WHERE ticket_id = ?",
          garbage,
          created.id,
        );
      });
      const code = await runInDurableObject(
        stub,
        async (instance: MatchPoolDurableObject) => {
          try {
            await instance.getTicket(created.id);
          } catch (error) {
            return extractErrorCode(error);
          }
          return undefined;
        },
      );
      expect(code).toBe("CONNECTION_FAILED");
    }
  });

  it("壊れた初期化 JSON の意図読取は失敗する", async () => {
    const { pool, stub } = await createInitializedPool();
    const now = Date.now();

    for (const [matchId, initializationJson] of [
      ["match_corrupt_array", "[1,2]"],
      ["match_corrupt_syntax", "[1,2"],
    ] as const) {
      const candidateId = `candidate-${matchId}`;
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          `INSERT INTO flarelobby_matchmaking_match_intents (
            match_id, candidate_id, pool_id, room_id, candidate_json,
            initialization_json, status, attempt_count, max_attempts,
            next_attempt_at, last_error_code, result_json,
            created_at, updated_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, 3, ?, NULL, NULL, ?, ?, NULL)`,
          matchId,
          candidateId,
          pool.id,
          `room-${matchId}`,
          "{}",
          initializationJson,
          now,
          now,
          now,
        );
      });
      const code = await runInDurableObject(
        stub,
        async (instance: MatchPoolDurableObject) => {
          try {
            await instance.getMatchIntent(matchId);
          } catch (error) {
            return extractErrorCode(error);
          }
          return undefined;
        },
      );
      expect(code).toBe("CONNECTION_FAILED");
    }
  });
});
