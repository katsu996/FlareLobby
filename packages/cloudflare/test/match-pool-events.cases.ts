import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { MatchPoolDurableObject } from "../src/index.js";

import type { MatchmakingTicketEventQueryOptions } from "../src/index.js";

import {
  createGatewayPrincipal,
  createInitializedPool,
  createTicketOptions,
  captureErrorCode,
} from "./match-pool-fixtures.js";
describe("Match Pool Durable Object のイベント配信", () => {
  it("チケットイベントは所有者だけが参照でき、afterSequence で続きを読める", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const ticket = await stub.createTicket(createTicketOptions(principal));

    const events = await stub.getTicketEvents({
      gatewayPrincipal: principal,
      ticketId: ticket.id,
    });
    expect(events.map((event) => event.type)).toEqual(["creating", "waiting"]);

    const restEvents = await stub.listTicketEvents({
      gatewayPrincipal: principal,
      ticketId: ticket.id,
      afterSequence: events[0]?.sequence ?? 0,
    });
    expect(restEvents.map((event) => event.type)).toEqual(["waiting"]);

    const stranger = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.getTicketEvents({
          gatewayPrincipal: stranger,
          ticketId: ticket.id,
        }),
      ),
    ).resolves.toBe("FORBIDDEN");

    await expect(
      captureErrorCode(stub, (instance) =>
        instance.getTicketEvents({
          gatewayPrincipal: principal,
          ticketId: "ticket_missing",
        }),
      ),
    ).resolves.toBe("CONFLICT");

    // 意図的に ticketId を欠いた照会
    const queryWithoutTicketId = {
      gatewayPrincipal: principal,
    } as unknown as MatchmakingTicketEventQueryOptions;
    await expect(
      captureErrorCode(stub, (instance) =>
        instance.getTicketEvents(queryWithoutTicketId),
      ),
    ).resolves.toBe("INVALID_PAYLOAD");
  });

  it("チケットイベントの HTTP 端点は認証と経路を検証する", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const base = "https://match-pool.test";
    const authHeaders = { "x-flarelobby-gateway-token": principal.token };
    interface TicketEventsResponse {
      readonly ticket: { readonly id: string };
      readonly events: readonly {
        readonly sequence: number;
        readonly type: string;
      }[];
    }

    expect((await stub.fetch(new Request(`${base}/unrelated`))).status).toBe(
      404,
    );
    expect((await stub.fetch(new Request(`${base}/events`))).status).toBe(404);
    expect(
      (await stub.fetch(new Request(`${base}/tickets/ticket_missing/events`)))
        .status,
    ).toBe(401);
    expect(
      (
        await stub.fetch(
          new Request(`${base}/tickets/ticket_missing/events`, {
            headers: { "x-flarelobby-gateway-token": "broken-token" },
          }),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await stub.fetch(
          new Request(`${base}/tickets/ticket_missing/events`, {
            headers: authHeaders,
          }),
        )
      ).status,
    ).toBe(400);

    const ticket = await stub.createTicket(createTicketOptions(principal));

    const stranger = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    expect(
      (
        await stub.fetch(
          new Request(`${base}/tickets/${ticket.id}/events`, {
            headers: { "x-flarelobby-gateway-token": stranger.token },
          }),
        )
      ).status,
    ).toBe(403);
    // 不正な after クエリは INVALID_PAYLOAD の 400 応答へ正規化される
    const badAfter = await stub.fetch(
      new Request(`${base}/tickets/${ticket.id}/events?after=abc`, {
        headers: authHeaders,
      }),
    );
    expect(badAfter.status).toBe(400);
    expect(((await badAfter.json()) as { readonly code: string }).code).toBe(
      "INVALID_PAYLOAD",
    );

    const response = await stub.fetch(
      new Request(`${base}/tickets/${ticket.id}/events`, {
        headers: authHeaders,
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as TicketEventsResponse;
    expect(body.ticket.id).toBe(ticket.id);
    expect(body.events.map((event) => event.type)).toEqual([
      "creating",
      "waiting",
    ]);

    const resumedResponse = await stub.fetch(
      new Request(
        `${base}/tickets/${ticket.id}/events?after=${body.events[0]?.sequence ?? 0}`,
        { headers: authHeaders },
      ),
    );
    const resumedBody = (await resumedResponse.json()) as TicketEventsResponse;
    expect(resumedBody.events.map((event) => event.type)).toEqual(["waiting"]);
  });

  it("チケットイベントの WebSocket 接続は以降の状態遷移を通知する", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const ticket = await stub.createTicket(createTicketOptions(principal));

    const upgraded = await stub.fetch(
      new Request(`https://match-pool.test/tickets/${ticket.id}/events`, {
        headers: {
          "x-flarelobby-gateway-token": principal.token,
          upgrade: "websocket",
          "Sec-WebSocket-Protocol": "flarelobby.v1",
        },
      }),
    );
    expect(upgraded.status).toBe(101);

    const socket = upgraded.webSocket;
    if (socket === undefined || socket === null) {
      throw new Error("WebSocket ハンドシェイクに失敗しました");
    }
    socket.accept();

    type TicketEventMessage = {
      kind: string;
      payload: { ticket: { id: string; status: string }; sequence: number };
    };
    const buffered: TicketEventMessage[] = [];
    const waiters: ((message: TicketEventMessage) => void)[] = [];
    socket.addEventListener("message", (event) => {
      const parsed = JSON.parse(
        String((event as MessageEvent).data),
      ) as TicketEventMessage;
      const resolver = waiters.shift();
      if (resolver !== undefined) {
        resolver(parsed);
      } else {
        buffered.push(parsed);
      }
    });
    const receiveEvent = () =>
      new Promise<TicketEventMessage>((resolve) => {
        const queued = buffered.shift();
        if (queued !== undefined) {
          resolve(queued);
        } else {
          waiters.push(resolve);
        }
      });

    // 接続時にバックログの creating / waiting が再生される
    expect((await receiveEvent()).payload.ticket.status).toBe("creating");
    expect((await receiveEvent()).payload.ticket.status).toBe("waiting");

    // 予約後のコマンド保存で失敗しても未確定の reserved は配信しない。
    const request = createTicketOptions(
      await createGatewayPrincipal("rollback-peer"),
    );
    await runInDurableObject(
      stub,
      async (instance: MatchPoolDurableObject, state) => {
        state.storage.sql.exec(
          `CREATE TRIGGER fail_command BEFORE INSERT ON flarelobby_matchmaking_processed_commands BEGIN SELECT RAISE(ABORT, 'command failed'); END;`,
        );
        await expect(instance.createTicket(request)).rejects.toThrow();
        state.storage.sql.exec("DROP TRIGGER fail_command");
      },
    );
    const cancelled = await stub.cancelTicket({
      gatewayPrincipal: principal,
      ticketId: ticket.id,
    });
    const notification = await receiveEvent();
    expect(notification.kind).toBe("event");
    expect(notification.payload.ticket).toMatchObject({
      id: ticket.id,
      status: "cancelled",
    });
    expect(cancelled.status).toBe("cancelled");
  });

  it("チケットイベントの WebSocket 接続は subprotocol なしでは拒否される", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const ticket = await stub.createTicket(createTicketOptions(principal));

    const rejected = await stub.fetch(
      new Request(`https://match-pool.test/tickets/${ticket.id}/events`, {
        headers: {
          "x-flarelobby-gateway-token": principal.token,
          upgrade: "websocket",
        },
      }),
    );
    expect(rejected.status).toBe(400);
    expect(((await rejected.json()) as { readonly code: string }).code).toBe(
      "INVALID_MESSAGE",
    );
  });

  it("WebSocket の再同期メッセージは afterSequence を解釈し、不正入力は failure を返す", async () => {
    const { stub } = await createInitializedPool();
    const principal = await createGatewayPrincipal(
      `principal-${crypto.randomUUID()}`,
    );
    const ticket = await stub.createTicket(createTicketOptions(principal));

    const upgraded = await stub.fetch(
      new Request(`https://match-pool.test/tickets/${ticket.id}/events`, {
        headers: {
          "x-flarelobby-gateway-token": principal.token,
          upgrade: "websocket",
          "Sec-WebSocket-Protocol": "flarelobby.v1",
        },
      }),
    );
    expect(upgraded.status).toBe(101);
    const socket = upgraded.webSocket;
    if (socket === undefined || socket === null) {
      throw new Error("WebSocket ハンドシェイクに失敗しました");
    }
    socket.accept();

    type TicketEventMessage = {
      kind: string;
      payload?: { ticket: { id: string; status: string }; sequence: number };
    };
    const buffered: TicketEventMessage[] = [];
    const waiters: ((message: TicketEventMessage) => void)[] = [];
    socket.addEventListener("message", (event) => {
      const parsed = JSON.parse(
        String((event as MessageEvent).data),
      ) as TicketEventMessage;
      const resolver = waiters.shift();
      if (resolver !== undefined) {
        resolver(parsed);
      } else {
        buffered.push(parsed);
      }
    });
    const receiveEvent = () =>
      new Promise<TicketEventMessage>((resolve) => {
        const queued = buffered.shift();
        if (queued !== undefined) {
          resolve(queued);
        } else {
          waiters.push(resolve);
        }
      });

    // 接続時のバックログ再生
    expect((await receiveEvent()).payload?.ticket.status).toBe("creating");
    expect((await receiveEvent()).payload?.ticket.status).toBe("waiting");

    // JSON として解釈できないメッセージは failure 応答になる
    socket.send("not-json");
    const failure = await receiveEvent();
    expect(failure.kind).toBe("failure");

    // オブジェクト形式の afterSequence で全件再生
    socket.send(JSON.stringify({ afterSequence: 0 }));
    expect((await receiveEvent()).payload?.ticket.status).toBe("creating");
    expect((await receiveEvent()).payload?.ticket.status).toBe("waiting");

    // 文字列の afterSequence でも続きから再生できる
    socket.send(JSON.stringify({ afterSequence: "1" }));
    expect((await receiveEvent()).payload?.ticket.status).toBe("waiting");

    // バイナリメッセージも解釈する
    socket.send(new TextEncoder().encode(JSON.stringify({ afterSequence: 2 })));

    // 非オブジェクトの JSON 値はそのまま afterSequence として扱われる
    socket.send("0");
    expect((await receiveEvent()).payload?.ticket.status).toBe("creating");
    expect((await receiveEvent()).payload?.ticket.status).toBe("waiting");
    // バイナリの after=2 はイベント 2 件より後のため空再生だった
    expect(buffered).toHaveLength(0);
  });

  it("チケットイベント経路の不正なパーセントエンコーディングは 404 になる", async () => {
    const { stub } = await createInitializedPool();
    const response = await stub.fetch(
      new Request("https://match-pool.test/tickets/%/events"),
    );
    expect(response.status).toBe(404);
  });
});
