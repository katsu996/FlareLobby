import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  MATCHMAKING_POOL_KEY_SEPARATOR,
  MatchPoolDurableObject,
  createMatchmakingMatchId,
  createMatchmakingPoolKey,
  createMatchmakingRoomId,
} from "../src/index.js";
import type { JsonObject, JsonValue, MatchmakingPool } from "@flarelobby/core";
import type {
  MatchmakingSearchPolicy,
  MatchmakingTicketCreationOptions,
} from "../src/index.js";

import {
  type TicketOptionOverrides,
  createPool,
  createGatewayPrincipal,
  createInitializedPool,
  createTicketOptions,
  extractErrorCode,
  errorCodeOf,
  captureErrorCode,
} from "./match-pool-fixtures.js";
describe("Match Pool Durable Object の入力検証", () => {
  it("プール識別子と成立 ID の生成ヘルパーは不正な入力を INVALID_PAYLOAD で拒否する", () => {
    const pool = createPool();

    expect(createMatchmakingPoolKey(pool)).toBe(
      [
        encodeURIComponent(pool.gameId),
        encodeURIComponent(pool.seasonId),
        encodeURIComponent(pool.mode),
        encodeURIComponent(pool.region),
      ].join(MATCHMAKING_POOL_KEY_SEPARATOR),
    );
    // 意図的に型違反の入力を渡して実行時検証を確認する
    const invalidPoolInput = null as unknown as MatchmakingPool;
    expect(errorCodeOf(() => createMatchmakingPoolKey(invalidPoolInput))).toBe(
      "INVALID_PAYLOAD",
    );
    expect(
      errorCodeOf(() => createMatchmakingPoolKey({ ...pool, gameId: " " })),
    ).toBe("INVALID_PAYLOAD");

    expect(createMatchmakingMatchId("candidate-1")).toBe("match_candidate-1");
    expect(createMatchmakingRoomId("match_candidate-1")).toBe(
      "room_match_candidate-1",
    );
    expect(errorCodeOf(() => createMatchmakingMatchId(""))).toBe(
      "INVALID_PAYLOAD",
    );
    expect(errorCodeOf(() => createMatchmakingRoomId(""))).toBe(
      "INVALID_PAYLOAD",
    );
    expect(errorCodeOf(() => createMatchmakingMatchId("x".repeat(2_049)))).toBe(
      "INVALID_PAYLOAD",
    );
    expect(errorCodeOf(() => createMatchmakingRoomId("x".repeat(2_049)))).toBe(
      "INVALID_PAYLOAD",
    );
  });

  it("未初期化の Match Pool は参照が null、操作は CONFLICT で拒否される", async () => {
    const stub = env.FLARE_LOBBY_MATCH_POOLS.getByName(
      createMatchmakingPoolKey(createPool()),
    );
    const policy: MatchmakingSearchPolicy = {
      stages: [{ afterMs: 0, maxRatingDifference: 20 }],
      maxRatingDifference: 20,
      maxTicketsPerSearch: 16,
      maxCandidatesPerSearch: 64,
      maxMatchesPerSearch: 4,
    };
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );

    await expect(stub.getPool()).resolves.toBeNull();
    await expect(stub.getSearchPolicy()).resolves.toBeNull();
    await expect(stub.getSnapshot()).resolves.toBeNull();
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.configureSearchPolicy(policy),
      ),
    ).resolves.toBe("CONFLICT");
    await expect(
      captureErrorCode(stub, (instance) => instance.searchCandidates()),
    ).resolves.toBe("CONFLICT");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.createTicket(createTicketOptions(principal)),
      ),
    ).resolves.toBe("CONFLICT");
  });

  it("再初期化は同一設定を冪等に返し、不正や不一致は拒否され、設定変更は反映される", async () => {
    const pool = createPool();
    const { stub } = await createInitializedPool(pool);
    const policy: MatchmakingSearchPolicy = {
      stages: [{ afterMs: 0, maxRatingDifference: 20 }],
      maxRatingDifference: 20,
      maxTicketsPerSearch: 16,
      maxCandidatesPerSearch: 64,
      maxMatchesPerSearch: 4,
    };

    await expect(stub.initializePool({ pool })).resolves.toEqual(pool);
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.initialize({ pool: { ...pool, seasonId: "" } }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.initialize({ pool: { ...pool, region: "us" } }),
      ),
    ).resolves.toBe("CONFLICT");

    const revisionBefore = (await stub.getSnapshot())?.revision ?? 0;
    await expect(stub.configureSearchPolicy(policy)).resolves.toMatchObject({
      maxRatingDifference: 20,
    });
    await expect(
      stub.initialize({ pool, matchRoom: { teamIds: ["red", "blue"] } }),
    ).resolves.toEqual(pool);

    expect((await stub.getSnapshot())?.revision).toBeGreaterThan(
      revisionBefore,
    );
    await expect(stub.getSearchPolicy()).resolves.toMatchObject({
      maxRatingDifference: 20,
    });
  });

  it("チケット作成は主体と request ID を検証する", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    // 意図的に gatewayPrincipal を欠いた要求
    const unauthenticatedOptions = {} as MatchmakingTicketCreationOptions;

    await expect(
      captureErrorCode(stub, (instance) =>
        instance.createTicket(unauthenticatedOptions),
      ),
    ).resolves.toBe("UNAUTHENTICATED");

    const tamperedPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.createTicket({
          ...createTicketOptions(principal),
          gatewayPrincipal: { token: `${tamperedPrincipal.token}-broken` },
        }),
      ),
    ).resolves.toBe("UNAUTHENTICATED");

    await expect(
      captureErrorCode(stub, (instance) =>
        instance.createTicket(
          createTicketOptions(principal, { playerId: "someone-else" }),
        ),
      ),
    ).resolves.toBe("FORBIDDEN");

    await expect(
      captureErrorCode(stub, (instance) =>
        instance.createTicket(
          createTicketOptions(principal, { requestId: "" }),
        ),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
  });

  it("チケット作成の属性指定は不正値を対応するエラーコードで拒否する", async () => {
    const { pool, stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    // 配列は JSON オブジェクトとして妥当でない検索属性
    const arraySearchAttributes = [
      ["platform", "web"],
    ] as unknown as MatchmakingTicketCreationOptions["searchAttributes"];
    const cases: readonly {
      readonly name: string;
      readonly overrides: TicketOptionOverrides;
      readonly code: string;
    }[] = [
      {
        name: "非整数のレート",
        overrides: { rating: 1_500.5 },
        code: "INVALID_PAYLOAD",
      },
      {
        name: "主体不一致のレート",
        overrides: { rating: { value: 1_500, playerId: "other-player" } },
        code: "CONFLICT",
      },
      {
        name: "Pool 不一致のレート",
        overrides: { rating: { value: 1_500, poolId: "other-pool" } },
        code: "CONFLICT",
      },
      {
        name: "リージョン不一致",
        overrides: { region: "us" },
        code: "CONFLICT",
      },
      {
        name: "空リージョン",
        overrides: { region: "" },
        code: "INVALID_PAYLOAD",
      },
      {
        name: "入力方法の不整合",
        overrides: { inputMethod: "controller", inputMode: "keyboard_mouse" },
        code: "CONFLICT",
      },
      {
        name: "長すぎる入力方法",
        overrides: { inputMethod: "x".repeat(129) },
        code: "INVALID_PAYLOAD",
      },
      {
        name: "expiresAt と ttlMs の併用",
        overrides: { expiresAt: Date.now() + 1_000, ttlMs: 1_000 },
        code: "CONFLICT",
      },
      {
        name: "解析できない expiresAt",
        overrides: { expiresAt: "yesterday" },
        code: "INVALID_PAYLOAD",
      },
      {
        name: "負の ttlMs",
        overrides: { expiresAt: undefined, ttlMs: -1 },
        code: "INVALID_PAYLOAD",
      },
      {
        name: "配列の検索属性",
        overrides: {
          searchAttributes: arraySearchAttributes as JsonObject,
        },
        code: "INVALID_PAYLOAD",
      },
      {
        name: "Pool 不一致の作成要求",
        overrides: { pool: { ...pool, mode: "casual-4v4" } },
        code: "CONFLICT",
      },
    ];

    for (const testCase of cases) {
      await expect(
        captureErrorCode(stub, (instance) =>
          instance.createTicket(
            createTicketOptions(principal, testCase.overrides),
          ),
        ),
      ).resolves.toBe(testCase.code);
    }
  });

  it("チケット作成は別形式の指定と省略時既定を受け付ける", async () => {
    const { pool, stub } = await createInitializedPool();

    const ttlPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const ttlTicket = await stub.createTicket(
      createTicketOptions(ttlPrincipal, {
        ttlMs: 120_000,
        expiresAt: undefined,
      }),
    );
    expect(Date.parse(ttlTicket.expiresAt)).toBeGreaterThan(
      Date.now() + 60_000,
    );

    const isoExpiresAt = new Date(Date.now() + 90_000).toISOString();
    const isoPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const isoTicket = await stub.createTicket(
      createTicketOptions(isoPrincipal, {
        rating: { value: 900 },
        inputMethod: undefined,
        inputMode: "gamepad",
        expiresAt: isoExpiresAt,
      }),
    );
    expect(isoTicket.rating.value).toBe(900);
    expect(isoTicket.inputMethod).toBe("gamepad");
    expect(isoTicket.region).toBe(pool.region);
    expect(isoTicket.expiresAtMs).toBe(Date.parse(isoExpiresAt));

    await expect(
      stub.getTicket({ ticketId: isoTicket.id }),
    ).resolves.toMatchObject({ id: isoTicket.id });
    await expect(
      stub.getMatchmakingTicket(isoTicket.id),
    ).resolves.toMatchObject({
      id: isoTicket.id,
    });
    await expect(
      stub.getActiveTicket({ gatewayPrincipal: isoPrincipal }),
    ).resolves.toMatchObject({ id: isoTicket.id });

    const idlePrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    await expect(
      stub.getTicketForPrincipal({ gatewayPrincipal: idlePrincipal }),
    ).resolves.toBeNull();
  });

  it("同じ requestId の作成再送は記録済み結果へ収束し、条件変更は CONFLICT で拒否される", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const options = createTicketOptions(principal, {
      requestId: `request-${crypto.randomUUID()}`,
    });

    const created = await stub.createTicket(options);
    await expect(stub.createTicket(options)).resolves.toMatchObject({
      id: created.id,
    });

    await expect(
      captureErrorCode(stub, (instance) =>
        instance.createTicket({ ...options, rating: 1_234 }),
      ),
    ).resolves.toBe("CONFLICT");
  });

  it("キャンセルは状態遷移の境界で拒否され、終端状態はそのまま返す", async () => {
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

    // 成立済みチケットはキャンセルできない
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.cancelTicket({
          gatewayPrincipal: firstPrincipal,
          ticketId: first.id,
        }),
      ),
    ).resolves.toBe("CONFLICT");

    // 存在しないチケット
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.cancelTicket({
          gatewayPrincipal: firstPrincipal,
          ticketId: "ticket_missing",
        }),
      ),
    ).resolves.toBe("CONFLICT");

    // 他人のチケット
    const thirdPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const third = await stub.createTicket(
      createTicketOptions(thirdPrincipal, { rating: 300 }),
    );
    const stranger = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.cancelTicket({
          gatewayPrincipal: stranger,
          ticketId: third.id,
        }),
      ),
    ).resolves.toBe("FORBIDDEN");

    // 同一 requestId でも条件が異なる再生は拒否する
    const replayPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const replayTicket = await stub.createTicket(
      createTicketOptions(replayPrincipal, { rating: 700 }),
    );
    const replayRequestId = `cancel-${crypto.randomUUID()}`;
    await stub.cancelTicket({
      gatewayPrincipal: replayPrincipal,
      ticketId: replayTicket.id,
      requestId: replayRequestId,
    });
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.cancelTicket({
          gatewayPrincipal: replayPrincipal,
          ticketId: replayTicket.id,
          requestId: replayRequestId,
          requestPayload: { ticketId: replayTicket.id, reason: "retry" },
        }),
      ),
    ).resolves.toBe("CONFLICT");

    // 期限切れチケットはそのまま返る
    const expiringPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const expiring = await stub.createTicket(
      createTicketOptions(expiringPrincipal, {
        rating: 1_100,
        expiresAt: Date.now() - 1,
      }),
    );
    await runInDurableObject(stub, async (instance: MatchPoolDurableObject) => {
      await instance.expireDueTickets(Date.now());
    });
    await expect(
      stub.cancelTicket({
        gatewayPrincipal: expiringPrincipal,
        ticketId: expiring.id,
      }),
    ).resolves.toMatchObject({ status: "expired" });

    // requestId 無しでもキャンセルできる
    await expect(
      stub.cancelTicket({
        gatewayPrincipal: thirdPrincipal,
        ticketId: third.id,
      }),
    ).resolves.toMatchObject({ status: "cancelled" });
  });

  it("相対期限の再送は期限を延長せず、取消の再送は対象を検証する", async () => {
    const { stub } = await createInitializedPool();
    const gatewayPrincipal = await createGatewayPrincipal(crypto.randomUUID());
    const opts = createTicketOptions(gatewayPrincipal, {
      ttlMs: 60000,
      expiresAt: undefined,
    });
    const first = await stub.createTicket(opts);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await stub.createTicket(opts)).toEqual(first);
    const cancel = {
      gatewayPrincipal,
      requestId: crypto.randomUUID(),
      requestPayload: {},
    };
    await stub.cancelTicket({ ...cancel, ticketId: first.id });
    const second = await stub.createTicket(
      createTicketOptions(gatewayPrincipal),
    );
    expect(
      await captureErrorCode(stub, (instance) =>
        instance.cancelTicket({ ...cancel, ticketId: second.id }),
      ),
    ).toBe("CONFLICT");
    expect((await stub.getTicket(second.id))?.status).toBe("waiting");
  });

  it("既定期限でも60秒後の検索幅で成立できる", async () => {
    const { stub } = await createInitializedPool();
    for (const rating of [1500, 1800])
      await stub.createTicket(
        createTicketOptions(await createGatewayPrincipal(crypto.randomUUID()), {
          rating,
          expiresAt: undefined,
        }),
      );
    expect(
      (await stub.searchCandidates({ now: Date.now() + 61000 })).candidates,
    ).toHaveLength(1);
  });

  it("expireTicket は期限と状態の境界を検査する", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const ticket = await stub.createTicket(createTicketOptions(principal));

    await expect(
      captureErrorCode(stub, (instance) =>
        instance.expireTicket({ ticketId: "ticket_missing" }),
      ),
    ).resolves.toBe("CONFLICT");

    // 期限未到達のチケットは期限切れにできない
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.expireTicket({ ticketId: ticket.id }),
      ),
    ).resolves.toBe("CONFLICT");

    const expired = await stub.expireTicket({
      ticketId: ticket.id,
      now: ticket.expiresAtMs + 1,
    });
    expect(expired.status).toBe("expired");
    await expect(stub.expireTicket({ ticketId: ticket.id })).resolves.toEqual(
      expired,
    );
    await expect(stub.expireDueTickets()).resolves.toEqual([]);

    const next = await stub.createTicket(
      createTicketOptions(principal, { rating: 400 }),
    );
    expect(next.status).toBe("waiting");
    // 成立済みチケットは期限切れにできない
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
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.expireTicket({ ticketId: first.id }),
      ),
    ).resolves.toBe("CONFLICT");
  });

  it("searchPolicy を変えて再初期化すると待機チケットの再検索が走る", async () => {
    const pool = createPool();
    const stub = env.FLARE_LOBBY_MATCH_POOLS.getByName(
      createMatchmakingPoolKey(pool),
    );
    await stub.initialize({
      pool,
      searchPolicy: { stages: [{ afterMs: 0, maxRatingDifference: 10 }] },
    });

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
    await stub.createTicket(
      createTicketOptions(secondPrincipal, {
        rating: 1_600,
        expiresAt: Date.now() + 300_000,
      }),
    );
    expect((await stub.getTicket(first.id))?.status).toBe("waiting");

    const updated = await stub.initialize({
      pool,
      matchRoom: { teamIds: ["newA", "newB"] },
      searchPolicy: { stages: [{ afterMs: 0, maxRatingDifference: 200 }] },
    });
    expect(updated.id).toBe(pool.id);
    await expect(stub.getSearchPolicy()).resolves.toMatchObject({
      stages: [{ maxRatingDifference: 200 }],
    });
    const matched = await stub.getTicket(first.id);
    if (matched?.status !== "matched")
      throw new Error("再検索が成立していません");
    const room = (await env.FLARE_LOBBY_ROOMS.getByName(
      matched.result.room.id,
    ).getSnapshot()) as import("@flarelobby/core").RoomSnapshot | null;
    expect(room?.teams.map((team) => team.id)).toEqual(["newA", "newB"]);
  });

  it("初期化の Pool 定員と Room 設定は不正値を対応するエラーコードで拒否する", async () => {
    const base = createPool();
    const stub = env.FLARE_LOBBY_MATCH_POOLS.getByName(
      createMatchmakingPoolKey(base),
    );

    await expect(
      captureErrorCode(stub, (instance) =>
        instance.initialize({ pool: { ...base, maxPartySize: 0 } }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.initialize({ pool: { ...base, teamSize: 1.5 } }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.initialize({ pool: base, matchRoom: "ranked" as never }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.initialize({
          pool: base,
          matchRoom: { teamIds: ["alpha"], teams: ["bravo", "charlie"] },
        }),
      ),
    ).resolves.toBe("CONFLICT");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.initialize({ pool: base, matchRoom: { teamIds: ["alpha"] } }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.initialize({
          pool: base,
          matchRoom: { teamIds: ["alpha", "alpha"] },
        }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.initialize({ pool: base, matchRoom: { maxPlayers: 1 } }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.initialize({
          pool: base,
          matchRoom: { maxPlayers: 2, minimumPlayers: 3 },
        }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");

    // 拒否された初期化は状態を残さないため、正しい設定なら初期化できる
    await expect(stub.initialize({ pool: base })).resolves.toMatchObject({
      id: base.id,
    });
  });

  it("別名の作成・キャンセル RPC は requestPayload の JSON 性を検証する", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );

    const ticket = await stub.createMatchmakingTicket(
      createTicketOptions(principal),
    );
    expect(ticket.status).toBe("waiting");

    // 循環参照を含む requestPayload は JSON 化できないため拒否する
    const cyclic: Record<string, unknown> = { ticketId: ticket.id };
    cyclic["self"] = cyclic;
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.cancelTicket({
          gatewayPrincipal: principal,
          ticketId: ticket.id,
          requestPayload: cyclic as unknown as JsonValue,
        }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");

    // JSON 値にできない構成員は拒否する
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.cancelTicket({
          gatewayPrincipal: principal,
          ticketId: ticket.id,
          requestPayload: { reason: undefined } as unknown as JsonValue,
        }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");

    // 配列や数値など正当な JSON 値はそのまま記録される
    const arrayCancelled = await stub.cancelTicket({
      gatewayPrincipal: principal,
      ticketId: ticket.id,
      requestPayload: ["user", 1.5],
    });
    expect(arrayCancelled.status).toBe("cancelled");

    const numberCancelled = await stub.cancelTicket({
      gatewayPrincipal: principal,
      ticketId: (await stub.createTicket(createTicketOptions(principal))).id,
      requestPayload: { reason: "user", weight: 1.5 },
    });
    expect(numberCancelled.status).toBe("cancelled");
  });

  it("同じ requestId の同時作成は進行中の要求へ収束し、条件が違えば CONFLICT になる", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const requestId = `request-${crypto.randomUUID()}`;
    const expiresAt = Date.now() + 300_000;

    const [left, right] = await Promise.all([
      stub.createTicket(
        createTicketOptions(principal, { requestId, expiresAt }),
      ),
      stub.createTicket(
        createTicketOptions(principal, { requestId, expiresAt }),
      ),
    ]);
    expect(right.id).toBe(left.id);

    const secondPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const conflictRequestId = `request-${crypto.randomUUID()}`;
    const [win, lose] = await Promise.allSettled([
      stub.createTicket(
        createTicketOptions(secondPrincipal, {
          requestId: conflictRequestId,
          expiresAt,
        }),
      ),
      stub.createTicket(
        createTicketOptions(secondPrincipal, {
          requestId: conflictRequestId,
          expiresAt,
          rating: 1_700,
        }),
      ),
    ]);
    const outcomes = [win, lose].map((outcome) => outcome.status);
    expect(outcomes).toContain("fulfilled");
    const rejected = [win, lose].find(
      (outcome) => outcome.status === "rejected",
    );
    if (rejected === undefined || rejected.status !== "rejected") {
      throw new Error("条件違いの同時作成が拒否されていません");
    }
    expect(extractErrorCode(rejected.reason)).toBe("CONFLICT");
  });

  it("expiresAt / ttlMs の境界値は INVALID_PAYLOAD で拒否される", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );

    await expect(
      captureErrorCode(stub, (instance) =>
        instance.createTicket(
          createTicketOptions(principal, {
            requestId: `request-${crypto.randomUUID()}`,
            expiresAt: -1,
          }),
        ),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.createTicket(
          createTicketOptions(principal, {
            requestId: `request-${crypto.randomUUID()}`,
            expiresAt: "+999999-12-31T23:59:59.999Z",
          }),
        ),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.createTicket(
          createTicketOptions(principal, {
            requestId: `request-${crypto.randomUUID()}`,
            expiresAt: undefined as unknown as string,
            ttlMs: Number.MAX_SAFE_INTEGER,
          }),
        ),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.createTicket(
          createTicketOptions(principal, {
            requestId: `request-${crypto.randomUUID()}`,
            expiresAt: undefined,
            ttlMs: -1,
          }),
        ),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
  });

  it("searchAttributes は JSON オブジェクトだけを受け付ける", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );

    await expect(
      captureErrorCode(stub, (instance) =>
        instance.createTicket({
          ...createTicketOptions(principal, {
            requestId: `request-${crypto.randomUUID()}`,
          }),
          searchAttributes: { platform: undefined } as unknown as JsonObject,
        }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.createTicket({
          ...createTicketOptions(principal, {
            requestId: `request-${crypto.randomUUID()}`,
          }),
          searchAttributes: ["web", "mobile"] as never,
        }),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
  });
});
