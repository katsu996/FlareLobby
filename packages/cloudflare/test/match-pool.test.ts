// Workers の起動と D1 初期化は機能別のケースで共有する。
import "./match-pool-validation.cases.js";
import "./match-pool-events.cases.js";
import "./match-pool-settlement.cases.js";
import { runInDurableObject, evictDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { MatchPoolDurableObject } from "../src/index.js";

import type { MatchmakingSearchPolicy } from "../src/index.js";

import {
  createPool,
  createGatewayPrincipal,
  createInitializedPool,
  createTicketOptions,
  getQueuedAt,
  captureErrorCode,
} from "./match-pool-fixtures.js";

describe("Match Pool Durable Object", () => {
  it("旧版の負レートで Alarm がない待機も再起動後に探索できる", async () => {
    const { stub } = await createInitializedPool();
    const first = await stub.createTicket(
      createTicketOptions(await createGatewayPrincipal("old")),
    );
    await runInDurableObject(
      stub,
      async (_instance: MatchPoolDurableObject, state) => {
        state.storage.sql.exec(
          "UPDATE flarelobby_matchmaking_tickets SET rating_value=-12 WHERE ticket_id=?",
          first.id,
        );
        await state.storage.deleteAlarm();
      },
    );
    await evictDurableObject(stub);
    expect((await stub.getTicket(first.id))?.rating.value).toBe(0);
    expect(await stub.getNextAlarm()).not.toBeNull();
    expect(
      (
        await stub.createTicket(
          createTicketOptions(await createGatewayPrincipal("next"), {
            rating: 0,
          }),
        )
      ).status,
    ).toBe("matched");
  });
  it("探索・予約失敗時は新規登録と既存チケットの予約を一緒に戻す", async () => {
    const { stub } = await createInitializedPool();
    const first = await stub.createTicket(
      createTicketOptions(await createGatewayPrincipal("first")),
    );
    const request = createTicketOptions(await createGatewayPrincipal("second"));
    await runInDurableObject(
      stub,
      async (instance: MatchPoolDurableObject, state) => {
        state.storage.sql.exec(
          `CREATE TRIGGER fail_reservation BEFORE INSERT ON flarelobby_matchmaking_match_intents BEGIN SELECT RAISE(ABORT, 'reservation failed'); END;`,
        );
        await expect(instance.createTicket(request)).rejects.toThrow();
        state.storage.sql.exec("DROP TRIGGER fail_reservation");
        expect(await instance.getSnapshot()).toMatchObject({
          waitingCount: 1,
          activeCount: 1,
        });
        expect((await instance.getTicket(first.id))?.status).toBe("waiting");
      },
    );
    expect((await stub.createTicket(request)).status).toBe("matched");
  });
  it("プールを決定的に識別し、チケットの検索属性を SQLite へ保存する", async () => {
    const { pool, stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const ticket = await stub.createTicket(
      createTicketOptions(principal, { region: pool.region }),
    );

    expect(ticket.status).toBe("waiting");
    expect(ticket.pool).toEqual(pool);
    expect(ticket.rating.value).toBe(1_500);
    expect(ticket.region).toBe("jp");
    expect(ticket.inputMethod).toBe("keyboard_mouse");
    expect(ticket.searchAttributes).toEqual({
      platform: "web",
      role: "duelist",
    });

    await runInDurableObject(
      stub,
      (_instance: MatchPoolDurableObject, state) => {
        const row = state.storage.sql
          .exec<{
            status: string;
            region: string;
            inputMethod: string;
            searchAttributes: string;
          }>(
            `SELECT status, region, input_method AS inputMethod,
                    search_attributes_json AS searchAttributes
             FROM flarelobby_matchmaking_tickets
             WHERE ticket_id = ?`,
            ticket.id,
          )
          .one();

        expect(row).toEqual({
          status: "waiting",
          region: "jp",
          inputMethod: "keyboard_mouse",
          searchAttributes: JSON.stringify({
            platform: "web",
            role: "duelist",
          }),
        });
      },
    );
  });

  it("同じ作成要求の同時再送を同じチケットへ収束させる", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const options = createTicketOptions(principal);
    const tickets = await Promise.all(
      Array.from({ length: 4 }, () => stub.createTicket(options)),
    );

    expect(new Set(tickets.map((ticket) => ticket.id)).size).toBe(1);
    expect(tickets.every((ticket) => ticket.status === "waiting")).toBe(true);

    const duplicate = await stub.createTicket(options);
    expect(duplicate.id).toBe(tickets[0]?.id);
    expect(duplicate.inputMethod).toBe("keyboard_mouse");

    const duplicateCode = await runInDurableObject(
      stub,
      async (instance: MatchPoolDurableObject) => {
        try {
          await instance.createTicket({
            ...options,
            inputMethod: "controller",
          });
        } catch (error) {
          return (error as { code?: string }).code;
        }
        return undefined;
      },
    );
    expect(duplicateCode).toBe("CONFLICT");
  });

  it("同一 Pool の同一プレイヤーを有効チケットへ重複参加させない", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    await stub.createTicket(createTicketOptions(principal));

    const duplicateCode = await runInDurableObject(
      stub,
      async (instance: MatchPoolDurableObject) => {
        try {
          await instance.createTicket(createTicketOptions(principal));
        } catch (error) {
          return (error as { code?: string }).code;
        }
        return undefined;
      },
    );
    expect(duplicateCode).toBe("CONFLICT");
  });

  it("待機中チケットをキャンセルし、同じキャンセル要求を冪等に返す", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const ticket = await stub.createTicket(createTicketOptions(principal));
    const requestId = `cancel-${crypto.randomUUID()}`;
    const options = {
      gatewayPrincipal: principal,
      ticketId: ticket.id,
      requestId,
    } as const;

    const cancelled = await stub.cancelTicket(options);
    const retried = await stub.cancelTicket(options);

    expect(cancelled.status).toBe("cancelled");
    expect(retried).toEqual(cancelled);
    await expect(stub.getTicket(ticket.id)).resolves.toMatchObject({
      status: "cancelled",
    });
  });

  it("Alarm 前でも片方の期限が来た候補を手動予約しない", async () => {
    const { stub } = await createInitializedPool();
    const first = await stub.createTicket(
      createTicketOptions(await createGatewayPrincipal(crypto.randomUUID())),
    );
    const second = await stub.createTicket(
      createTicketOptions(await createGatewayPrincipal(crypto.randomUUID()), {
        rating: 2000,
      }),
    );
    await runInDurableObject(
      stub,
      async (instance: MatchPoolDurableObject, state) => {
        state.storage.sql.exec(
          "UPDATE flarelobby_matchmaking_tickets SET expires_at_ms=? WHERE ticket_id=?",
          Date.now(),
          second.id,
        );
        const candidate = {
          id: "expired",
          pool: first.pool,
          ticketIds: [first.id, second.id] as const,
          createdAt: new Date().toISOString(),
        };
        await expect(
          instance.reserveCandidate({ candidate }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect((await instance.getTicket(first.id))?.status).toBe("waiting");
        expect(
          await instance.getMatchIntent({ candidateId: candidate.id }),
        ).toBeNull();
      },
    );
  });

  it("成立処理後のキャンセル競合は CONFLICT で拒否し、matched を維持する", async () => {
    const { stub } = await createInitializedPool();
    const firstPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const secondPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const first = await stub.createTicket(createTicketOptions(firstPrincipal));
    const second = await stub.createTicket(
      createTicketOptions(secondPrincipal, { rating: 1_600 }),
    );
    const candidate = {
      id: `candidate-${crypto.randomUUID()}`,
      pool: first.pool,
      ticketIds: [first.id, second.id] as const,
      createdAt: new Date().toISOString(),
    };

    const reserved = await stub.reserveCandidate({ candidate });
    expect(reserved.map((ticket) => ticket.status)).toEqual([
      "matched",
      "matched",
    ]);

    const cancelCode = await runInDurableObject(
      stub,
      async (instance: MatchPoolDurableObject) => {
        try {
          await instance.cancelTicket({
            gatewayPrincipal: firstPrincipal,
            ticketId: first.id,
          });
        } catch (error) {
          return (error as { code?: string }).code;
        }
        return undefined;
      },
    );
    expect(cancelCode).toBe("CONFLICT");
    await expect(stub.getTicket(first.id)).resolves.toMatchObject({
      status: "matched",
    });
  });

  it("期限切れを Alarm ごとに64件ずつ処理し、イベント時点の残数を保存する", async () => {
    const { stub, pool } = await createInitializedPool();
    await runInDurableObject(stub, async (instance, state) => {
      const now = new Date().toISOString();
      for (let i = 0; i < 65; i++) {
        state.storage.sql.exec(
          `INSERT INTO flarelobby_matchmaking_tickets
          (ticket_id,pool_id,player_id,rating_value,created_at,queued_at,region,input_method,search_attributes_json,status,expires_at_ms)
          VALUES (?,?,?,1500,?,?,?,'keyboard_mouse','{}','waiting',0)`,
          `ticket-${i}`,
          pool.id,
          `player-${i}`,
          now,
          now,
          pool.region,
        );
      }
      await instance.alarm();
      expect((await instance.getSnapshot())?.waitingCount).toBe(1);
      expect(await instance.getNextAlarm()).not.toBeNull();
      await instance.alarm();
      const rows = state.storage.sql
        .exec(
          "SELECT waiting_count, active_count FROM flarelobby_matchmaking_events WHERE type='expired' ORDER BY event_id",
        )
        .toArray();
      expect(rows).toEqual(
        Array.from({ length: 65 }, (_, i) => ({
          waiting_count: 64 - i,
          active_count: 64 - i,
        })),
      );
      expect(await instance.getNextAlarm()).toBeNull();
    });
  });

  it("期限到達時に待機中チケットを expired へ遷移し、Alarm 再試行で重複しない", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const ticket = await stub.createTicket(
      createTicketOptions(principal, { expiresAt: Date.now() - 1 }),
    );

    await runInDurableObject(stub, async (instance: MatchPoolDurableObject) => {
      await instance.alarm();
    });
    const expired = await stub.getTicket(ticket.id);
    expect(expired?.status).toBe("expired");

    const eventCountBeforeRetry = await runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) AS count FROM flarelobby_matchmaking_events WHERE ticket_id = ?",
            ticket.id,
          )
          .one().count,
    );
    await runInDurableObject(stub, async (instance: MatchPoolDurableObject) => {
      await instance.alarm();
    });
    const eventCountAfterRetry = await runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) AS count FROM flarelobby_matchmaking_events WHERE ticket_id = ?",
            ticket.id,
          )
          .one().count,
    );

    expect(eventCountAfterRetry).toBe(eventCountBeforeRetry);
  });

  it("終端状態を待機状態へ戻さず、異なる Pool のチケットを分離する", async () => {
    const firstSetup = await createInitializedPool();
    const secondSetup = await createInitializedPool(
      createPool(crypto.randomUUID()),
    );
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const first = await firstSetup.stub.createTicket(
      createTicketOptions(principal, { expiresAt: Date.now() - 1 }),
    );
    const second = await secondSetup.stub.createTicket(
      createTicketOptions(principal, { expiresAt: Date.now() + 60_000 }),
    );

    expect(first.pool).not.toEqual(second.pool);
    expect(first.status).toBe("waiting");
    expect(second.status).toBe("waiting");

    await runInDurableObject(
      firstSetup.stub,
      async (instance: MatchPoolDurableObject) => {
        await instance.expireDueTickets(Date.now());
      },
    );

    await expect(firstSetup.stub.getTicket(first.id)).resolves.toMatchObject({
      status: "expired",
    });
    await expect(secondSetup.stub.getTicket(second.id)).resolves.toMatchObject({
      status: "waiting",
    });

    const events = await firstSetup.stub.getTicketEvents({
      gatewayPrincipal: principal,
      ticketId: first.id,
    });
    expect(events.map((event) => event.type)).toEqual([
      "creating",
      "waiting",
      "expired",
    ]);
  });

  it("チケット追加時に検索幅内の候補を自動確保し、不要な Alarm を残さない", async () => {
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
    const second = await stub.createTicket(
      createTicketOptions(secondPrincipal, { rating: 1_575 }),
    );

    expect(first.status).toBe("waiting");
    expect(second.status).toBe("matched");
    await expect(stub.getTicket(first.id)).resolves.toMatchObject({
      status: "matched",
    });
    await expect(stub.getNextAlarm()).resolves.toBeNull();

    const events = await stub.getTicketEvents({
      gatewayPrincipal: secondPrincipal,
      ticketId: second.id,
    });
    expect(events.map((event) => event.type)).toEqual([
      "creating",
      "waiting",
      "reserved",
      "matched",
    ]);
  });

  it("検索幅境界で品質説明を返し、幅拡大後だけ候補を確保する", async () => {
    const { stub } = await createInitializedPool();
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
    const latestQueuedAt = Math.max(
      Date.parse(getQueuedAt(first)),
      Date.parse(getQueuedAt(second)),
    );

    const tooEarly = await stub.searchCandidates({
      now: latestQueuedAt + 19_999,
    });
    expect(tooEarly.candidates).toHaveLength(0);

    const atBoundary = await stub.searchCandidates({
      now: latestQueuedAt + 20_000,
    });
    expect(atBoundary.candidates).toHaveLength(1);
    expect(atBoundary.candidates[0]?.quality).toMatchObject({
      ratingDifference: 100,
      regionMatch: true,
      inputMethodMatch: true,
    });
    expect(atBoundary.candidates[0]?.quality.waitingTimeMs).toHaveLength(2);

    const reserved = await stub.searchAndReserveCandidates({
      now: latestQueuedAt + 20_000,
    });
    expect(reserved.candidates).toHaveLength(1);
    expect(new Set(reserved.candidates[0]?.candidate.ticketIds)).toEqual(
      new Set([first.id, second.id]),
    );
    await expect(stub.getNextAlarm()).resolves.toBeNull();
  });

  it("既定期限内の最終検索で成立し、古い終端履歴だけを一括削除する", async () => {
    const { stub } = await createInitializedPool();
    const [a, b] = await Promise.all([
      createGatewayPrincipal(crypto.randomUUID()),
      createGatewayPrincipal(crypto.randomUUID()),
    ]);
    const first = await stub.createTicket(
      createTicketOptions(a, { expiresAt: undefined }),
    );
    const second = await stub.createTicket(
      createTicketOptions(b, { rating: 1900, expiresAt: undefined }),
    );
    const now = Date.parse(getQueuedAt(second)) + 60_000;
    expect(first.expiresAtMs).toBeGreaterThan(now);
    expect(
      (await stub.searchAndReserveCandidates({ now })).candidates,
    ).toHaveLength(1);
    await stub.processPendingMatches({ now });
    const matched = await stub.getTicket(first.id);
    expect(matched?.status).toBe("matched");
    const waiting = await stub.createTicket(createTicketOptions(a));
    expect(await stub.pruneHistory(0)).toBe(0);
    const deleted = await runInDurableObject(stub, (instance, state) => {
      state.storage.sql.exec(
        `UPDATE flarelobby_matchmaking_tickets SET matched_at='2000-01-01T00:00:00.000Z' WHERE status='matched'`,
      );
      return instance.pruneHistory(Date.now());
    });
    expect(deleted).toBe(2);
    expect(await stub.getTicket(waiting.id)).toMatchObject({
      status: "waiting",
    });
    expect(await stub.getTicket(first.id)).toBeNull();
    await runInDurableObject(stub, (_, state) => {
      for (const table of ["events", "processed_commands", "match_intents"]) {
        expect(
          state.storage.sql
            .exec(`SELECT COUNT(*) AS n FROM flarelobby_matchmaking_${table}`)
            .one()["n"],
        ).toBe(table === "events" ? 2 : table === "processed_commands" ? 1 : 0);
      }
    });
  });

  it("検索幅変更時刻の Alarm で候補探索を起動する", async () => {
    const { stub } = await createInitializedPool();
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
    const oldestQueuedAt = Math.min(
      Date.parse(getQueuedAt(first)),
      Date.parse(getQueuedAt(second)),
    );
    const nextAlarm = await stub.getNextAlarm();

    expect(nextAlarm).toBe(oldestQueuedAt + 20_000);

    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE flarelobby_matchmaking_tickets
         SET queued_at = ?
         WHERE ticket_id IN (?, ?)`,
        new Date(Date.now() - 20_000).toISOString(),
        first.id,
        second.id,
      );
    });
    await runInDurableObject(stub, async (instance) => {
      await instance.alarm();
    });

    await expect(stub.getTicket(first.id)).resolves.toMatchObject({
      status: "matched",
    });
    await expect(stub.getTicket(second.id)).resolves.toMatchObject({
      status: "matched",
    });
    await expect(stub.getNextAlarm()).resolves.toBeNull();
  });

  it("別の組で使われた候補 ID は待機状態を変えずに拒否する", async () => {
    const { stub } = await createInitializedPool();
    const ids: string[] = [];
    for (const rating of [1200, 1400, 1600, 1800]) {
      const principal = await createGatewayPrincipal(crypto.randomUUID());
      ids.push(
        (await stub.createTicket(createTicketOptions(principal, { rating })))
          .id,
      );
    }
    const candidate = {
      id: crypto.randomUUID(),
      pool: (await stub.getSnapshot())!.pool,
      createdAt: new Date().toISOString(),
    };
    await stub.reserveCandidate({
      candidate: { ...candidate, ticketIds: [ids[0]!, ids[1]!] },
    });
    expect(
      await captureErrorCode(stub, (instance) =>
        instance.reserveCandidate({
          candidate: { ...candidate, ticketIds: [ids[2]!, ids[3]!] },
        }),
      ),
    ).toBe("CONFLICT");
    expect((await stub.getSnapshot())?.waitingCount).toBe(2);
  });

  it.each([
    { maxMatchesPerSearch: 1 },
    {
      maxTicketsPerSearch: 8,
      maxMatchesPerSearch: 2,
      maxCandidatesPerSearch: 1,
    },
  ])(
    "最終段階で探索上限に達した場合も次回 Alarm で残りの組を成立させる: %o",
    async (policy) => {
      const { stub } = await createInitializedPool();
      const expiresAt = Date.now() + 90_000;
      for (const rating of [1200, 1300, 1400, 1500]) {
        const principal = await createGatewayPrincipal(crypto.randomUUID());
        await stub.createTicket(
          createTicketOptions(principal, { rating, expiresAt }),
        );
      }
      await runInDurableObject(stub, async (instance, state) => {
        await instance.configureSearchPolicy(policy);
        state.storage.sql.exec(
          "UPDATE flarelobby_matchmaking_tickets SET queued_at = ?",
          new Date(Date.now() - 61_000).toISOString(),
        );
        await instance.alarm();
        expect((await instance.getSnapshot())?.waitingCount).toBe(2);
        expect(await instance.getNextAlarm()).toBeLessThan(expiresAt);
        await instance.alarm();
        expect((await instance.getSnapshot())?.waitingCount).toBe(0);
        expect(await instance.getNextAlarm()).toBeNull();
      });
    },
  );

  it("先頭のキャンセルで探索範囲に入った組を期限前に成立させる", async () => {
    const { stub } = await createInitializedPool();
    await stub.configureSearchPolicy({
      maxTicketsPerSearch: 2,
      stages: [{ afterMs: 0, maxRatingDifference: 10 }],
    });
    const principal = await createGatewayPrincipal("first");
    const expiresAt = Date.now() + 60_000;
    const first = await stub.createTicket(
      createTicketOptions(principal, { rating: 1200, expiresAt }),
    );
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec(
        "UPDATE flarelobby_matchmaking_tickets SET queued_at = ?",
        new Date(Date.now() - 1000).toISOString(),
      );
    });
    for (const id of ["second", "third"])
      await stub.createTicket(
        createTicketOptions(await createGatewayPrincipal(id), { expiresAt }),
      );
    await runInDurableObject(stub, async (instance) => {
      expect((await instance.getSnapshot())?.waitingCount).toBe(3);
      await instance.cancelTicket({
        gatewayPrincipal: principal,
        ticketId: first.id,
      });
      expect(await instance.getNextAlarm()).toBeLessThan(expiresAt);
      await instance.alarm();
      expect((await instance.getSnapshot())?.activeCount).toBe(0);
      expect(await instance.getNextAlarm()).toBeNull();
    });
  });

  it("旧版の探索上限1は保存値を変更せず2として読み込む", async () => {
    const { stub } = await createInitializedPool();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE flarelobby_matchmaking_pools SET search_policy_json=json_set(search_policy_json,'$.maxTicketsPerSearch',1)",
      );
      expect((await instance.getSearchPolicy())?.maxTicketsPerSearch).toBe(2);
      expect(
        state.storage.sql
          .exec(
            "SELECT json_extract(search_policy_json,'$.maxTicketsPerSearch') AS n FROM flarelobby_matchmaking_pools",
          )
          .one()["n"],
      ).toBe(1);
    });
  });

  it("v5 の待機・イベント・冪等性を v8 に移行し、他プレイヤーの同じ要求 ID と区別する", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(crypto.randomUUID());
    const options = createTicketOptions(principal);
    const ticket = await stub.createTicket(options);
    const query = { gatewayPrincipal: principal, ticketId: ticket.id };
    const events = await stub.getTicketEvents(query);
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec(`
        ALTER TABLE flarelobby_matchmaking_events DROP COLUMN search_width;
        ALTER TABLE flarelobby_matchmaking_pools DROP COLUMN continue_search_at;
        DROP INDEX idx_flarelobby_matchmaking_waiting_order;
        ALTER TABLE flarelobby_matchmaking_processed_commands RENAME TO newer;
        CREATE TABLE flarelobby_matchmaking_processed_commands (request_id TEXT PRIMARY KEY, command TEXT, player_id TEXT, payload_json TEXT, result_json TEXT, created_at INTEGER);
        INSERT INTO flarelobby_matchmaking_processed_commands SELECT * FROM newer;
        DROP TABLE newer;
        DELETE FROM flarelobby_matchmaking_schema_migrations WHERE version >= 6;
      `);
    });
    await evictDurableObject(stub);
    expect(await stub.getTicketEvents(query)).toEqual(events);
    expect((await stub.getSnapshot())?.waitingCount).toBe(1);
    await runInDurableObject(stub, (_, state) => {
      expect(
        state.storage.sql
          .exec(
            "SELECT name FROM sqlite_master WHERE name = 'idx_flarelobby_matchmaking_waiting_order'",
          )
          .toArray(),
      ).toHaveLength(1);
    });
    await evictDurableObject(stub);
    expect(await stub.getTicketEvents(query)).toEqual(events);
    const other = await createGatewayPrincipal(crypto.randomUUID());
    const second = await stub.createTicket({
      ...options,
      gatewayPrincipal: other,
      rating: 3000,
    });
    expect(second.id).not.toBe(ticket.id);
    expect((await stub.createTicket(options)).id).toBe(ticket.id);
    for (const [gatewayPrincipal, ticketId] of [
      [principal, ticket.id],
      [other, second.id],
    ] as const) {
      expect(
        (
          await stub.cancelTicket({
            gatewayPrincipal,
            ticketId,
            requestId: "cancel-1",
          })
        ).id,
      ).toBe(ticketId);
    }
  });

  it("検索設定を変更しても過去イベントの検索幅を維持し、旧行も読める", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(crypto.randomUUID());
    const ticket = await stub.createTicket(createTicketOptions(principal));
    const query = { gatewayPrincipal: principal, ticketId: ticket.id };
    const events = await stub.getTicketEvents(query);
    await stub.configureSearchPolicy({
      stages: [{ afterMs: 0, maxRatingDifference: 200 }],
    });
    await evictDurableObject(stub);
    expect(await stub.getTicketEvents(query)).toEqual(events);
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec(
        "UPDATE flarelobby_matchmaking_events SET search_width = NULL WHERE type = 'creating'",
      );
    });
    expect(
      (await stub.getTicketEvents(query)).map((event) => event.searchWidth),
    ).toEqual([200, 75]);
  });

  it("プール設定を永続化し、設定変更時に検索を再実行する", async () => {
    const pool = createPool();
    const policy: MatchmakingSearchPolicy = {
      stages: [{ afterMs: 0, maxRatingDifference: 20 }],
      maxRatingDifference: 20,
      maxTicketsPerSearch: 16,
      maxCandidatesPerSearch: 64,
      maxMatchesPerSearch: 4,
    };
    const { stub } = await createInitializedPool(pool);
    await stub.configureSearchPolicy(policy);

    const firstPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const secondPrincipal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const first = await stub.createTicket(
      createTicketOptions(firstPrincipal, { rating: 1_500 }),
    );
    const second = await stub.createTicket(
      createTicketOptions(secondPrincipal, { rating: 1_530 }),
    );

    expect(first.status).toBe("waiting");
    expect(second.status).toBe("waiting");
    await expect(stub.getSearchPolicy()).resolves.toMatchObject({
      maxRatingDifference: 20,
      stages: [{ afterMs: 0, maxRatingDifference: 20 }],
    });

    const expanded = await stub.configureSearchPolicy({
      ...policy,
      stages: [{ afterMs: 0, maxRatingDifference: 40 }],
      maxRatingDifference: 40,
    });
    expect(expanded.maxRatingDifference).toBe(40);
    await expect(stub.getTicket(first.id)).resolves.toMatchObject({
      status: "matched",
    });
    await expect(stub.getTicket(second.id)).resolves.toMatchObject({
      status: "matched",
    });
  });

  it("大量チケットを評価しても選択済みチケットを重複確保しない", async () => {
    const { pool, stub } = await createInitializedPool();
    const created: { readonly id: string }[] = [];

    for (let index = 0; index < 20; index += 1) {
      const principal = await createGatewayPrincipal(
        `principal-${crypto.randomUUID()}`,
      );
      created.push(
        await stub.createTicket(
          createTicketOptions(principal, {
            rating: 1_500 + (index % 4),
            pool,
          }),
        ),
      );
    }

    const current = await Promise.all(
      created.map((ticket) => stub.getTicket(ticket.id)),
    );
    const matched = current.filter((ticket) => ticket?.status === "matched");
    const matchedIds = current.flatMap((ticket) =>
      ticket?.status === "matched" ? ticket.result.candidate.ticketIds : [],
    );

    expect(matched.length).toBe(20);
    expect(new Set(matchedIds).size).toBe(20);
    expect(
      new Set(
        matched.flatMap((ticket) =>
          ticket.status === "matched" ? ticket.result.matchId : [],
        ),
      ).size,
    ).toBe(10);
    await expect(stub.getSnapshot()).resolves.toMatchObject({
      waitingCount: 0,
      activeCount: 0,
    });
    // Durable Object 経由で 20 件のチケットを逐次作成するため、
    // 実行環境によっては既定の 5 秒を超える。表明内容は変えず制限だけ延ばす。
  }, 30_000);
});
