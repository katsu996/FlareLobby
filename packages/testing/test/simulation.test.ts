import { describe, expect, it } from "vitest";

import {
  DEFAULT_SIMULATION_POOL,
  SeededRandom,
  VirtualClock,
  compareSearchPolicies,
  createVirtualClock,
  formatSimulationOutput,
  generateSimulationPlayers,
  replaySimulation,
  serializeSimulationResult,
  simulateMatchmaking,
  summarizeSimulation,
} from "../src/index.js";
import type {
  MatchmakingSimulationConfig,
  SimulationPlayer,
} from "../src/index.js";
import {
  elo,
  evaluateMatchCandidate,
  getMatchmakingSearchWidth,
} from "@flarelobby/core";
import type {
  MatchmakingPool,
  MatchmakingSearchTicket,
} from "@flarelobby/core";

const NOW = Date.parse("2026-08-11T00:00:00.000Z");
const pool: MatchmakingPool = DEFAULT_SIMULATION_POOL;

function player(
  id: string,
  rating: number,
  joinedAtMs = NOW,
  overrides: Partial<Pick<SimulationPlayer, "region" | "inputMethod">> = {},
): SimulationPlayer {
  return {
    id,
    player: { id },
    rating,
    joinedAt: new Date(joinedAtMs).toISOString(),
    region: overrides.region ?? pool.region,
    inputMethod: overrides.inputMethod ?? "keyboard_mouse",
  };
}

function searchTicket(
  id: string,
  rating: number,
  queuedAtMs = NOW,
): MatchmakingSearchTicket {
  return {
    id,
    pool,
    player: { id: `player-${id}` },
    rating: {
      playerId: `player-${id}`,
      poolId: pool.id,
      value: rating,
    },
    queuedAt: new Date(queuedAtMs).toISOString(),
    region: pool.region,
    inputMethod: "keyboard_mouse",
  };
}

describe("@flarelobby/testing の決定論的テスト補助", () => {
  it("仮想時計は単調に進み、実時間へ依存しない", () => {
    const clock = new VirtualClock(NOW);

    expect(clock.now()).toBe(NOW);
    expect(clock.nowTimestamp()).toBe(new Date(NOW).toISOString());
    expect(clock.advanceBy(1_250)).toBe(NOW + 1_250);
    expect(clock.advanceTo(new Date(NOW + 2_000).toISOString())).toBe(
      NOW + 2_000,
    );
    expect(() => clock.advanceTo(NOW + 1_999)).toThrow("過去へ戻す");
  });

  it("固定乱数と分布生成が同じ種で同じプレイヤー列を返す", () => {
    const options = {
      count: 8,
      rating: { kind: "uniform", min: 1_400, max: 1_700 } as const,
      joinedAt: {
        kind: "uniform",
        from: NOW,
        to: NOW + 5_000,
      } as const,
      idPrefix: "bot-",
    };

    const first = generateSimulationPlayers(options, new SeededRandom(42));
    const second = generateSimulationPlayers(options, new SeededRandom(42));
    const different = generateSimulationPlayers(options, new SeededRandom(43));

    expect(second).toEqual(first);
    expect(different).not.toEqual(first);
    expect(first.every((item) => item.id.startsWith("bot-"))).toBe(true);
    expect(
      first.every((item) => item.rating >= 1_400 && item.rating <= 1_700),
    ).toBe(true);
  });

  it("検索幅の境界と ELO の性質を横断して確認できる", () => {
    expect(getMatchmakingSearchWidth(undefined, 19_999)).toBe(75);
    expect(getMatchmakingSearchWidth(undefined, 20_000)).toBe(150);
    expect(getMatchmakingSearchWidth(undefined, 60_000)).toBe(400);

    const atBoundary = evaluateMatchCandidate(
      searchTicket("a", 1_500),
      searchTicket("b", 1_575),
      { now: NOW },
    );
    const outsideBoundary = evaluateMatchCandidate(
      searchTicket("a", 1_500),
      searchTicket("b", 1_576),
      { now: NOW },
    );

    expect(atBoundary).not.toBeNull();
    expect(outsideBoundary).toBeNull();

    const calculation = elo().calculate({
      ratingA: 1_500,
      ratingB: 1_500,
      result: 1,
    });
    expect(calculation.deltaA).toBe(12);
    expect(calculation.deltaB).toBe(-12);
    expect(calculation.deltaA + calculation.deltaB).toBe(0);
  });

  it("待機時間に応じた検索幅拡大、成立、未成立チケットを再現する", () => {
    const clock = new VirtualClock(NOW);
    const result = simulateMatchmaking(
      {
        seed: "fixed-small-scenario",
        players: [player("a", 1_000), player("b", 1_060), player("c", 1_500)],
        startAt: NOW,
        durationMs: 2_000,
        tickMs: 1_000,
        searchPolicy: {
          stages: [
            { afterMs: 0, maxRatingDifference: 50 },
            { afterMs: 1_000, maxRatingDifference: 100 },
          ],
          maxRatingDifference: 100,
        },
      },
      { clock },
    );

    expect(clock.now()).toBe(NOW + 2_000);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]?.quality).toMatchObject({
      ratingDifference: 60,
      waitingTimeMs: [1_000, 1_000],
      searchWidth: [100, 100],
    });
    expect(result.statistics).toMatchObject({
      generatedPlayerCount: 3,
      joinedTicketCount: 3,
      matchedTicketCount: 2,
      unmatchedTicketCount: 1,
      unmatchedRate: 0.333333,
    });
    expect(result.unmatchedTickets).toHaveLength(1);
    expect(result.unmatchedTickets[0]?.playerId).toBe("c");
    expect(
      result.tickets.find((ticket) => ticket.playerId === "a")?.status,
    ).toBe("matched");
    expect(
      result.tickets.find((ticket) => ticket.playerId === "c")?.status,
    ).toBe("waiting");
  });

  it("同じ設定と乱数種の結果を JSON とリプレイでも完全一致させる", () => {
    const config: MatchmakingSimulationConfig = {
      seed: "replay-seed",
      playerGeneration: {
        count: 24,
        rating: {
          kind: "normal",
          mean: 1_500,
          standardDeviation: 120,
          min: 900,
          max: 2_100,
        },
        joinedAt: {
          kind: "uniform",
          from: NOW,
          to: NOW + 10_000,
        },
      },
      startAt: NOW,
      durationMs: 20_000,
      tickMs: 1_000,
      cancellation: {
        probability: 0.15,
        afterMs: { kind: "uniform", min: 2_000, max: 8_000 },
      },
    };

    const first = simulateMatchmaking(config);
    const second = simulateMatchmaking(config);
    const replay = replaySimulation(first.replay);

    expect(second).toEqual(first);
    expect(replay).toEqual(first);
    expect(serializeSimulationResult(second)).toBe(
      serializeSimulationResult(first),
    );

    const summary = summarizeSimulation(first);
    expect(summary).toContain("待機時間(ms)");
    expect(summary).toContain("成立時レート差");
    expect(summary).toContain("未成立");
  });

  it.each([{ maxMatchesPerSearch: 1 }, { maxTicketsPerSearch: 2 }])(
    "探索上限 %j に達したら次の tick や期限切れを待たず 1ms 後に再探索する",
    (searchPolicy) => {
      const input = {
        seed: "continuation",
        players: ["a", "b", "c", "d"].map((id) => player(id, 1500)),
        startAt: NOW,
        durationMs: 1000,
        ticketTtlMs: 100,
        searchPolicy,
      };
      const coarse = simulateMatchmaking({ ...input, tickMs: 1000 });
      expect(coarse.matches).toHaveLength(2);
      expect(coarse.matches).toEqual(
        simulateMatchmaking({ ...input, tickMs: 1 }).matches,
      );
      expect(replaySimulation(coarse.replay)).toEqual(coarse);
    },
  );

  it("未成立のみの結果は指標をハイフン表示し JSON と要約を同時に出力する", () => {
    const unmatched = simulateMatchmaking({
      seed: "no-match",
      players: [player("a", 1_000), player("b", 3_000)],
      startAt: NOW,
      durationMs: 1_000,
      tickMs: 1_000,
    });

    expect(unmatched.statistics.matchCount).toBe(0);
    expect(unmatched.statistics.waitTimeMs.average).toBeNull();

    const summary = summarizeSimulation(unmatched);
    expect(summary).toContain("-");

    const output = formatSimulationOutput(unmatched);
    expect(output.summary).toBe(summary);
    expect(JSON.parse(output.json)).toMatchObject({
      seed: "no-match",
      statistics: { matchCount: 0 },
    });
    expect(output.json.endsWith("\n")).toBe(true);
  });

  it("検索幅の異なる設定を同じ入力で比較できる", () => {
    const comparison = compareSearchPolicies(
      {
        seed: "width-comparison",
        players: [
          player("a", 1_000),
          player("b", 1_080),
          player("c", 1_160),
          player("d", 1_240),
        ],
        startAt: NOW,
        durationMs: 1_000,
        tickMs: 1_000,
      },
      {
        name: "狭い検索幅",
        policy: {
          stages: [{ afterMs: 0, maxRatingDifference: 50 }],
          maxRatingDifference: 50,
        },
      },
      {
        name: "広い検索幅",
        policy: {
          stages: [{ afterMs: 0, maxRatingDifference: 100 }],
          maxRatingDifference: 100,
        },
      },
    );

    expect(comparison.first.result.statistics.matchCount).toBe(0);
    expect(comparison.second.result.statistics.matchCount).toBe(2);
    expect(comparison.delta.matchedTicketCount).toBe(4);
    expect(comparison.delta.unmatchedRate).toBe(-1);
  });

  it("0人、1人、奇数人数、大きなレート差、キャンセル、期限切れを識別する", () => {
    const empty = simulateMatchmaking({ seed: 1, startAt: NOW, durationMs: 0 });
    expect(empty.statistics.generatedPlayerCount).toBe(0);
    expect(empty.statistics.unmatchedRate).toBe(0);

    const single = simulateMatchmaking({
      seed: 2,
      players: [player("single", 1_500)],
      startAt: NOW,
      durationMs: 1_000,
    });
    expect(single.tickets[0]?.status).toBe("waiting");

    const odd = simulateMatchmaking({
      seed: 3,
      players: [player("a", 1_000), player("b", 1_000), player("c", 1_000)],
      startAt: NOW,
      durationMs: 1_000,
    });
    expect(odd.statistics.matchCount).toBe(1);
    expect(odd.statistics.waitingTicketCount).toBe(1);

    const farApart = simulateMatchmaking({
      seed: 4,
      players: [player("low", 500), player("high", 2_500)],
      startAt: NOW,
      durationMs: 1_000,
    });
    expect(farApart.statistics.matchCount).toBe(0);
    expect(farApart.statistics.unmatchedTicketCount).toBe(2);

    const cancelled = simulateMatchmaking({
      seed: 5,
      players: [player("cancel-a", 1_500), player("cancel-b", 1_500)],
      startAt: NOW,
      durationMs: 1_000,
      cancellation: { probability: 1, afterMs: 0 },
    });
    expect(cancelled.statistics.cancelledTicketCount).toBe(2);
    expect(cancelled.statistics.matchCount).toBe(0);

    const expired = simulateMatchmaking({
      seed: 6,
      players: [player("expire", 1_500)],
      startAt: NOW,
      durationMs: 1_000,
      ticketTtlMs: 0,
    });
    expect(expired.tickets[0]?.status).toBe("expired");
    expect(expired.statistics.expiredTicketCount).toBe(1);
  });

  it("開始前の期限切れを、後から発生したキャンセルで上書きしない", () => {
    const result = simulateMatchmaking({
      seed: 1,
      players: [player("old", 1500)],
      startAt: NOW + 10_000,
      durationMs: 0,
      ticketTtlMs: 1000,
      cancellation: { probability: 1, afterMs: 5000 },
    });
    expect(result.tickets[0]?.status).toBe("expired");
  });

  it("partySize でパーティー単位のチケットを作り、平均レートで成立させる", () => {
    const partyPool: MatchmakingPool = {
      ...pool,
      teamSize: 2,
      maxPartySize: 2,
    };
    const config: MatchmakingSimulationConfig = {
      seed: "party-queue",
      players: [
        player("a", 1_000),
        player("b", 1_040),
        player("c", 1_060),
        player("d", 1_100),
      ],
      partySize: 2,
      startAt: NOW,
      durationMs: 2_000,
      tickMs: 1_000,
      pool: partyPool,
      searchPolicy: {
        stages: [{ afterMs: 0, maxRatingDifference: 100 }],
        maxRatingDifference: 100,
      },
    };

    const result = simulateMatchmaking(config);

    // プレイヤーは ID 順に 2 人ずつグループ化され、パーティーごとに
    // 1 枚のチケットへまとまる。
    expect(result.tickets.map((ticket) => ticket.playerIds)).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    // パーティー平均 (1,020 と 1,080) の差 60 で成立する。
    expect(result.statistics).toMatchObject({
      generatedPlayerCount: 4,
      joinedTicketCount: 2,
      matchedTicketCount: 2,
      matchCount: 1,
    });
    expect(result.matches[0]?.quality).toMatchObject({
      ratingDifference: 60,
    });
    expect(result.matches[0]?.playerIds).toEqual(["a", "b", "c", "d"]);
    expect(
      result.events.find((event) => event.type === "matched")?.playerIds,
    ).toEqual(["a", "b", "c", "d"]);

    // partySize もリプレイ設定に含まれ、同じ結果を再現できる。
    expect(result.config.partySize).toBe(2);
    expect(replaySimulation(result.replay)).toEqual(result);
  });

  it("先着の端数チケットを統計に残しつつ探索枠から除外する", () => {
    const result = simulateMatchmaking({
      seed: 42,
      startAt: NOW,
      durationMs: 1000,
      partySize: 2,
      pool: { ...pool, teamSize: 2, maxPartySize: 2 },
      players: [
        ...["a", "b", "c", "d"].map((id) => player(id, 1500, NOW + 1)),
        player("e", 1500),
      ],
      searchPolicy: { maxTicketsPerSearch: 2 },
    });
    expect(result.matches[0]?.playerIds).toEqual(["a", "b", "c", "d"]);
    expect(result.unmatchedTickets).toMatchObject([
      { playerIds: ["e"], status: "waiting" },
    ]);
    expect(replaySimulation(result.replay)).toEqual(result);
  });

  it("探索対象外でも maxPartySize を超えたチケットを拒否する", () => {
    expect(() =>
      simulateMatchmaking({
        seed: 42,
        startAt: NOW,
        players: [player("a", 1500), player("b", 1500)],
        partySize: 2,
        pool: { ...pool, teamSize: 1, maxPartySize: 1 },
      }),
    ).toThrow(/maxPartySize/u);
  });

  it("maxPartySize を省略した Pool では 2 人チームを指定できない", () => {
    expect(() =>
      simulateMatchmaking({
        seed: 42,
        pool: { ...pool, teamSize: 2 },
        partySize: 2,
        playerGeneration: { count: 4 },
      }),
    ).toThrow(RangeError);
  });

  it("teamSize 既定の Pool ではパーティーチケットが成立しない", () => {
    const result = simulateMatchmaking({
      seed: "party-default-team-size",
      players: [
        player("a", 1_000),
        player("b", 1_040),
        player("c", 1_060),
        player("d", 1_100),
      ],
      partySize: 2,
      startAt: NOW,
      durationMs: 2_000,
      tickMs: 1_000,
      pool: { ...pool, maxPartySize: 2 },
    });

    expect(result.statistics.joinedTicketCount).toBe(2);
    expect(result.statistics.matchCount).toBe(0);
    expect(result.statistics.unmatchedRate).toBe(1);
  });
});

describe("同時刻イベント順序の回帰（Issue #114）", () => {
  it("同時刻では参加→キャンセル/期限切れ→成立の順に処理する", () => {
    // キャンセルなし・期限なし：同時刻参加の直後に成立する。
    const matched = simulateMatchmaking({
      seed: "same-time-join-match",
      players: [player("a", 1_500), player("b", 1_500)],
      startAt: NOW,
      durationMs: 1_000,
      tickMs: 1_000,
    });
    const matchedTypes = matched.events.map((event) => event.type);

    expect(matchedTypes).toEqual(["joined", "joined", "matched"]);
    expect(matched.events[0]?.at).toBe(new Date(NOW).toISOString());
    expect(matched.events[2]?.at).toBe(new Date(NOW).toISOString());
    expect(matched.events.map((event) => event.sequence)).toEqual([1, 2, 3]);
    expect(matched.statistics.matchCount).toBe(1);
  });

  it("期限切れが同時刻の成立より先に適用される", () => {
    // TTL 0：参加と同時に期限切れとなり、成立候補にならない。
    const expired = simulateMatchmaking({
      seed: "same-time-expire-blocks-match",
      players: [player("a", 1_500), player("b", 1_500)],
      startAt: NOW,
      durationMs: 1_000,
      tickMs: 1_000,
      ticketTtlMs: 0,
    });

    expect(expired.tickets.map((ticket) => ticket.status)).toEqual([
      "expired",
      "expired",
    ]);
    expect(expired.statistics).toMatchObject({
      expiredTicketCount: 2,
      cancelledTicketCount: 0,
      matchCount: 0,
    });
    expect(expired.events.map((event) => event.type)).toEqual([
      "joined",
      "joined",
      "expired",
      "expired",
    ]);
  });

  it("キャンセルと期限切れが同時刻ならキャンセルを優先する", () => {
    // afterMs 0 かつ TTL 0：両方が同時刻に発生してもキャンセルが先に適用され、
    // 期限切れにはならない。
    const cancelled = simulateMatchmaking({
      seed: "same-time-cancel-priority",
      players: [player("a", 1_500), player("b", 1_500)],
      startAt: NOW,
      durationMs: 1_000,
      tickMs: 1_000,
      cancellation: { probability: 1, afterMs: 0 },
      ticketTtlMs: 0,
    });

    expect(cancelled.tickets.map((ticket) => ticket.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    expect(cancelled.statistics).toMatchObject({
      cancelledTicketCount: 2,
      expiredTicketCount: 0,
      matchCount: 0,
    });
    expect(cancelled.events.map((event) => event.type)).toEqual([
      "joined",
      "joined",
      "cancelled",
      "cancelled",
    ]);
    expect(cancelled.events.map((event) => event.sequence)).toEqual([
      1, 2, 3, 4,
    ]);
  });

  it("3 人パーティーの最小ケースを平均レートで成立させる", () => {
    const trioPool: MatchmakingPool = {
      ...pool,
      teamSize: 3,
      maxPartySize: 3,
    };
    const result = simulateMatchmaking({
      seed: "trio-minimal",
      players: [
        player("a", 1_000),
        player("b", 1_000),
        player("c", 1_000),
        player("d", 1_020),
        player("e", 1_020),
        player("f", 1_020),
      ],
      partySize: 3,
      startAt: NOW,
      durationMs: 2_000,
      tickMs: 1_000,
      pool: trioPool,
      searchPolicy: {
        stages: [{ afterMs: 0, maxRatingDifference: 100 }],
        maxRatingDifference: 100,
      },
    });

    // ID 順に 3 人ずつグループ化され、平均 1,000 と 1,020 の差 20 で成立する。
    expect(result.tickets.map((ticket) => ticket.playerIds)).toEqual([
      ["a", "b", "c"],
      ["d", "e", "f"],
    ]);
    expect(result.statistics).toMatchObject({
      generatedPlayerCount: 6,
      joinedTicketCount: 2,
      matchedTicketCount: 2,
      matchCount: 1,
    });
    expect(result.matches[0]?.quality).toMatchObject({
      ratingDifference: 20,
    });
    expect(result.matches[0]?.playerIds).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
      "f",
    ]);
    expect(replaySimulation(result.replay)).toEqual(result);
  });
});

describe("シミュレーション設定の検証分岐", () => {
  const baseConfig: MatchmakingSimulationConfig = {
    seed: "validation",
    players: [player("a", 1_500), player("b", 1_500)],
    startAt: NOW,
    durationMs: 1_000,
  };

  it("固定プレイヤーと生成設定の併用と未来の注入時計を拒否する", () => {
    expect(() =>
      simulateMatchmaking({
        ...baseConfig,
        playerGeneration: { count: 2 },
      }),
    ).toThrow("同時に指定できません");

    expect(() =>
      simulateMatchmaking(baseConfig, {
        clock: createVirtualClock(NOW + 1_000),
      }),
    ).toThrow("開始時刻より後");
  });

  it("対応していない乱数アルゴリズムのリプレイを拒否する", () => {
    const result = simulateMatchmaking(baseConfig);

    expect(() =>
      replaySimulation({ ...result.replay, randomAlgorithm: "unknown-v9" }),
    ).toThrow("対応していない乱数アルゴリズム");
  });

  it("終了前に参加しないプレイヤーを未参加として集計する", () => {
    const result = simulateMatchmaking({
      ...baseConfig,
      players: [player("late", 1_500, NOW + 60_000)],
      durationMs: 1_000,
    });

    expect(result.statistics.notJoinedPlayerCount).toBe(1);
    expect(result.statistics.joinedTicketCount).toBe(0);
  });

  it("イベント数の上限超過を拒否する", () => {
    expect(() =>
      simulateMatchmaking({
        ...baseConfig,
        durationMs: 1_100_000,
        tickMs: 1,
      }),
    ).toThrow("上限");
  });

  it("Pool・partySize・キャンセル・tickMs の形式を検証する", () => {
    expect(() =>
      simulateMatchmaking({
        ...baseConfig,
        pool: { gameId: "" } as unknown as MatchmakingPool,
      }),
    ).toThrow("Pool の形式が不正");
    expect(() =>
      simulateMatchmaking({
        ...baseConfig,
        pool: { ...pool, teamSize: 0 },
      }),
    ).toThrow("パーティー設定が不正");
    expect(() => simulateMatchmaking({ ...baseConfig, partySize: 0 })).toThrow(
      "partySize",
    );
    expect(() =>
      simulateMatchmaking({
        ...baseConfig,
        cancellation: { probability: 2, afterMs: 0 },
      }),
    ).toThrow("キャンセル確率");
    expect(() => simulateMatchmaking({ ...baseConfig, tickMs: 0 })).toThrow(
      "1 以上の安全な整数",
    );
    expect(() =>
      simulateMatchmaking({ ...baseConfig, durationMs: -1 }),
    ).toThrow("0 以上の安全な整数");
    expect(() =>
      simulateMatchmaking(null as unknown as MatchmakingSimulationConfig),
    ).toThrow("オブジェクト");
  });

  it("比較対象の名前は空でない文字列で指定する", () => {
    const policy = { stages: [{ afterMs: 0, maxRatingDifference: 50 }] };
    expect(() =>
      compareSearchPolicies(
        baseConfig,
        { name: "", policy },
        { name: "b", policy },
      ),
    ).toThrow("空でない文字列");
  });
});
