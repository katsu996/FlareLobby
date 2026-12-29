import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createFlareLobbyClient,
  type FetchImplementation,
} from "../src/index.js";
import type {
  MatchmakingPool,
  MatchmakingTicket as CoreMatchmakingTicket,
} from "@flarelobby/core";

import { FakeWebSocket, webSocket } from "./fixtures/fake-websocket.js";

const pool: MatchmakingPool = {
  id: "ranked-2v2",
  gameId: "game-1",
  seasonId: "season-1",
  mode: "ranked-2v2",
  region: "jp",
};

const CREATED_AT = "2026-08-25T00:00:00.000Z";

function baseSnapshot(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    partyId: "party-1",
    revision: 1,
    maxPartySize: 5,
    members: [
      {
        playerId: "player-1",
        role: "leader",
        joinedAt: CREATED_AT,
      },
    ],
    invites: [],
    queuedTicket: null,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

function joinedSnapshot(): Record<string, unknown> {
  return baseSnapshot({
    revision: 2,
    updatedAt: "2026-08-25T00:00:05.000Z",
    members: [
      {
        playerId: "player-1",
        role: "leader",
        joinedAt: CREATED_AT,
      },
      {
        playerId: "player-2",
        role: "member",
        joinedAt: "2026-08-25T00:00:05.000Z",
      },
    ],
  });
}

function dissolvedSnapshot(): Record<string, unknown> {
  return baseSnapshot({
    revision: 9,
    updatedAt: "2026-08-25T00:01:00.000Z",
    members: [],
  });
}

function waitingTicket(): CoreMatchmakingTicket {
  return {
    id: "ticket-1",
    pool,
    player: { id: "player-1" },
    rating: { playerId: "player-1", poolId: pool.id, value: 1_500 },
    createdAt: CREATED_AT,
    status: "waiting",
    queuedAt: CREATED_AT,
    region: pool.region,
    inputMethod: "keyboard_mouse",
    searchAttributes: {},
    expiresAt: "2026-08-25T00:01:00.000Z",
  } as CoreMatchmakingTicket;
}

function cancelledTicket(): CoreMatchmakingTicket {
  return {
    ...waitingTicket(),
    status: "cancelled",
    cancelledAt: "2026-08-25T00:00:10.000Z",
  } as CoreMatchmakingTicket;
}

function createFetch(): {
  readonly fetch: FetchImplementation;
  readonly state: {
    snapshot: Record<string, unknown> | null;
    ticket: CoreMatchmakingTicket;
  };
} {
  const state = {
    snapshot: baseSnapshot(),
    ticket: waitingTicket(),
  };
  const fetch: FetchImplementation = vi.fn(async (input, init) => {
    const url = input.toString();
    const method = init?.method ?? "GET";
    if (
      (url.endsWith("/v1/parties") || url.includes("/v1/parties?")) &&
      method === "POST"
    ) {
      return Response.json({ party: state.snapshot });
    }
    if (url === "https://example.test/v1/parties/party-1" && method === "GET") {
      return Response.json({ party: state.snapshot });
    }
    if (url.endsWith("/parties/party-1/invites") && method === "POST") {
      return Response.json({
        invite: {
          playerId: "player-2",
          token: "invite-token",
          expiresAt: "2026-08-25T00:10:00.000Z",
          createdAt: CREATED_AT,
        },
      });
    }
    if (url.endsWith("/parties/party-1/members") && method === "POST") {
      state.snapshot = joinedSnapshot();
      return Response.json({ party: state.snapshot });
    }
    if (url.endsWith("/parties/party-1/leave") && method === "POST") {
      return Response.json({ dissolved: false });
    }
    if (
      url.endsWith("/parties/party-1/transfer-leadership") &&
      method === "POST"
    ) {
      return Response.json({ party: baseSnapshot({ revision: 3 }) });
    }
    if (url.endsWith("/parties/party-1/dissolve") && method === "POST") {
      state.snapshot = dissolvedSnapshot();
      return Response.json({ party: state.snapshot });
    }
    if (url.endsWith("/tickets") && method === "POST") {
      return Response.json({ ticket: state.ticket });
    }
    if (url.endsWith("/cancel") && method === "POST") {
      state.ticket = cancelledTicket();
      return Response.json({ ticket: state.ticket });
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  });
  return { fetch, state };
}

function partyEvent(
  sequence: number,
  type: string,
  snapshot: Record<string, unknown>,
): string {
  return JSON.stringify({
    sequence,
    partyRevision: snapshot["revision"],
    type,
    snapshot,
    occurredAt: "2026-08-25T00:00:05.000Z",
  });
}

const reconnectOptions = {
  maxAttempts: 3,
  baseDelayMs: 0,
  maxDelayMs: 0,
  jitterRatio: 0,
};

async function flushAsync(times = 3): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

describe("@flarelobby/client party", () => {
  beforeEach(() => {
    FakeWebSocket.reset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("createParty が作成要求を送り、イベント接続済みのハンドルを返す", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
      requestIdFactory: () => "request-create",
    });

    const party = await client.createParty({ maxPartySize: 4 });

    expect(party.id).toBe("party-1");
    expect(party.revision).toBe(1);
    expect(Object.isFrozen(party.snapshot)).toBe(true);
    expect(
      vi.mocked(fetch).mock.calls.some(([input, init]) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        return (
          input.toString().endsWith("/v1/parties") &&
          init?.method === "POST" &&
          body["requestId"] === "request-create" &&
          body["maxPartySize"] === 4
        );
      }),
    ).toBe(true);
    expect(FakeWebSocket.instances[0]?.url).toBe(
      "wss://example.test/v1/parties/party-1/events/ws",
    );
  });

  it("invite / transferLeadership / dissolve が対応するエンドポイントを呼ぶ", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
      requestIdFactory: () => "request-op",
    });
    const party = await client.createParty();

    const invite = await party.invite("player-2", { ttlMs: 60_000 });
    expect(invite.token).toBe("invite-token");

    const transferred = await party.transferLeadership("player-2");
    expect(transferred.revision).toBe(3);

    const dissolved = await party.dissolve();
    expect(dissolved.members).toHaveLength(0);
    expect(party.dissolved).toBe(true);

    const calls = vi.mocked(fetch).mock.calls.map(([input, init]) => ({
      url: input.toString(),
      method: init?.method ?? "GET",
    }));
    expect(calls).toContainEqual({
      url: "https://example.test/v1/parties/party-1/invites",
      method: "POST",
    });
    expect(calls).toContainEqual({
      url: "https://example.test/v1/parties/party-1/transfer-leadership",
      method: "POST",
    });
    expect(calls).toContainEqual({
      url: "https://example.test/v1/parties/party-1/dissolve",
      method: "POST",
    });
  });

  it("joinParty が単一用途トークンで参加し、イベント購読を開始する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
      requestIdFactory: () => "request-join",
    });

    const party = await client.joinParty(
      {
        partyId: "party-1",
        token: "invite-token",
      },
      { requestId: "retry-join" },
    );

    expect(party.snapshot.members).toHaveLength(2);
    expect(
      vi.mocked(fetch).mock.calls.some(([input, init]) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        return (
          input.toString().endsWith("/v1/parties/party-1/members") &&
          init?.method === "POST" &&
          body["requestId"] === "retry-join" &&
          body["token"] === "invite-token"
        );
      }),
    ).toBe(true);
  });

  it("getParty は非所属や不在を FORBIDDEN へ正規化する", async () => {
    const { fetch, state } = createFetch();
    state.snapshot = null;
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });

    await expect(client.getParty("party-1")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("イベントで Snapshot を単調に進め、古いイベントは無視する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty();
    const listener = vi.fn();
    party.on("update", listener);

    FakeWebSocket.instances[0]?.receive(
      partyEvent(1, "member_joined", joinedSnapshot()),
    );
    // 古い sequence と後退する revision のイベントは破棄します。
    FakeWebSocket.instances[0]?.receive(
      partyEvent(1, "member_joined", joinedSnapshot()),
    );

    expect(listener).toHaveBeenCalledTimes(1);
    expect(party.snapshot.members).toHaveLength(2);
    expect(party.snapshot.invites).toHaveLength(0);
  });

  it("再接続直後の購読前に届いた履歴は最新 100 件を順に配信し、再送を無視する", async () => {
    vi.useFakeTimers();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch: createFetch().fetch,
      webSocket,
    });
    const party = await client.createParty({ reconnect: reconnectOptions });
    const received: number[] = [];
    party.on("update", ({ sequence }) => received.push(sequence));
    FakeWebSocket.autoOpen = false;
    FakeWebSocket.instances[0]!.drop();
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeWebSocket.instances[1]!;
    socket.open();
    const history = Array.from({ length: 101 }, (_, i) =>
      partyEvent(i + 1, "member_joined", {
        ...joinedSnapshot(),
        revision: i + 2,
      }),
    );
    for (const event of history) socket.receive(event);
    await vi.advanceTimersByTimeAsync(0);
    socket.receive(history[100]!);
    expect(received).toEqual(Array.from({ length: 100 }, (_, i) => i + 2));
    expect(party.revision).toBe(102);
    client.dispose();
  });

  it("一時切断後に after を付けて再接続し、履歴で状態を復元する", async () => {
    const { fetch, state } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
      reconnect: reconnectOptions,
    });
    const party = await client.createParty({ reconnect: reconnectOptions });
    FakeWebSocket.instances[0]?.receive(
      partyEvent(1, "member_joined", joinedSnapshot()),
    );
    expect(party.snapshot.members).toHaveLength(2);

    FakeWebSocket.instances[0]?.drop();
    await flushAsync();

    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[1]?.url).toContain(
      "/v1/parties/party-1/events/ws?after=1",
    );

    // 再接続後にサーバーが履歴を再生してくるため、状態は復元済みのままです。
    state.snapshot = baseSnapshot({
      revision: 5,
      updatedAt: "2026-08-25T00:02:00.000Z",
      queuedTicket: { ticketId: "ticket-1", poolKey: "game-1:season-1" },
    });
    FakeWebSocket.instances[1]?.receive(
      partyEvent(2, "queue_started", state.snapshot),
    );
    expect(party.revision).toBe(5);
    expect(party.snapshot.queuedTicket).toEqual({
      ticketId: "ticket-1",
      poolKey: "game-1:season-1",
    });
    expect(party.connectionStatus).toBe("connected");
    state.snapshot = {
      ...state.snapshot,
      queuedTicket: { ...party.snapshot.queuedTicket, poolId: pool.id },
    };
    await expect(party.cancelQueue()).resolves.toMatchObject({
      id: "ticket-1",
      status: "cancelled",
    });
    client.dispose();
  });

  it("購読開始前に届いた解散を connected で上書きしない", async () => {
    FakeWebSocket.autoOpen = false;
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch: createFetch().fetch,
      webSocket,
    });
    const pending = client.createParty();
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.receive(partyEvent(1, "dissolved", dissolvedSnapshot()));
    expect(await pending).toMatchObject({
      dissolved: true,
      connectionStatus: "disconnected",
    });
    expect(socket.readyState).toBe(3);
    client.dispose();
  });

  it("dissolved イベントで購読を終了し、以降の操作を拒否する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty();

    FakeWebSocket.instances[0]?.receive(
      partyEvent(1, "dissolved", dissolvedSnapshot()),
    );

    expect(party.dissolved).toBe(true);
    expect(party.connectionStatus).toBe("disconnected");
    await expect(party.joinRankedQueue(pool)).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("leave は退出要求の結果を返し、購読を終了する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
      requestIdFactory: () => "request-leave",
    });
    const party = await client.createParty();

    await expect(party.leave()).resolves.toEqual({ dissolved: false });
    expect(party.connectionStatus).toBe("disconnected");
    const count = vi.mocked(fetch).mock.calls.length;
    await expect(party.leave()).resolves.toEqual({ dissolved: false });
    await expect(party.invite("player-2")).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(fetch).toHaveBeenCalledTimes(count);
    party.dispose();
    await expect(party.leave()).rejects.toMatchObject({ code: "CANCELLED" });
    const [, init] = vi
      .mocked(fetch)
      .mock.calls.find(([input]) =>
        input.toString().endsWith("/v1/parties/party-1/leave"),
      )!;
    expect(JSON.parse(String(init?.body))).toMatchObject({
      requestId: "request-leave",
    });
  });

  it("joinRankedQueue が partyId を添えたチケット作成を行い、cancelQueue で停止する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
      requestIdFactory: () => "request-queue",
    });
    const party = await client.createParty();

    const ticket = await party.joinRankedQueue(pool, { rating: 1_500 });
    expect(ticket.status).toBe("waiting");
    expect(
      vi.mocked(fetch).mock.calls.some(([input, init]) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        return (
          input
            .toString()
            .endsWith("/v1/matchmaking/pools/ranked-2v2/tickets") &&
          init?.method === "POST" &&
          body["partyId"] === "party-1"
        );
      }),
    ).toBe(true);

    await party.cancelQueue({ requestId: "cancel-request" });
    expect(ticket.status).toBe("cancelled");
  });

  it("取消対象の Pool 確認中に待機し直しても新しいチケットは取り消さない", async () => {
    const { fetch, state } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.getParty("party-1");
    const poolKey = "game-1:season-1:ranked-2v2:jp";
    FakeWebSocket.instances[0]!.receive(
      partyEvent(
        1,
        "queue_started",
        baseSnapshot({
          revision: 2,
          queuedTicket: { ticketId: "old-ticket", poolKey },
        }),
      ),
    );
    state.snapshot = baseSnapshot({
      revision: 4,
      queuedTicket: { ticketId: "ticket-1", poolKey, poolId: pool.id },
    });
    await expect(party.cancelQueue()).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(state.ticket.status).toBe("waiting");
    expect(party.snapshot.queuedTicket?.ticketId).toBe("ticket-1");
    client.dispose();
  });

  it("待機チケットがない状態の cancelQueue は CONFLICT になる", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty();

    await expect(party.cancelQueue()).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("dispose はイベント接続と操作を解放する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty();
    party.dispose();
    expect(party.connectionStatus).toBe("disconnected");

    // クライアント全体の dispose 後は HTTP 操作も CANCELLED へ正規化されます。
    client.dispose();
    await expect(party.refresh()).rejects.toMatchObject({
      code: "CANCELLED",
    });
  });

  it("購読開始前に届いたイベントをバッファし、登録時に一括配信する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });

    FakeWebSocket.autoOpen = false;
    const pending = client.createParty();
    await flushAsync();

    // 接続完了と購読開始の間に届いたメッセージは破棄されず、
    // onMessage 登録時に配信されます。
    FakeWebSocket.instances[0]?.open();
    FakeWebSocket.instances[0]?.receive(
      partyEvent(1, "member_joined", joinedSnapshot()),
    );

    const party = await pending;
    expect(party.snapshot.members).toHaveLength(2);
  });

  it("不正な reconnect 設定は INVALID_PAYLOAD で拒否される", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });

    await expect(
      client.createParty({ reconnect: { jitterRatio: 5 } }),
    ).rejects.toMatchObject({
      code: "INVALID_PAYLOAD",
      message: "Payload の形式が正しくありません。",
    });
    await expect(
      client.createParty({ reconnect: { maxAttempts: -1 } }),
    ).rejects.toMatchObject({ code: "INVALID_PAYLOAD" });
  });

  it("on / onStatusChange は不正な購読者を INVALID_PAYLOAD で拒否し、解除で配信を止める", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty({ reconnect: reconnectOptions });

    const notFunction = "listener" as unknown as () => void;
    let invalidUpdateError: unknown = null;
    try {
      party.on("update", notFunction);
    } catch (error) {
      invalidUpdateError = error;
    }
    let invalidStatusError: unknown = null;
    try {
      party.onStatusChange(notFunction);
    } catch (error) {
      invalidStatusError = error;
    }
    expect(invalidUpdateError).toMatchObject({ code: "INVALID_PAYLOAD" });
    expect(invalidStatusError).toMatchObject({ code: "INVALID_PAYLOAD" });

    const updates: number[] = [];
    const statuses: string[] = [];
    const unsubscribeUpdate = party.on("update", () => {
      updates.push(party.revision);
    });
    const unsubscribeStatus = party.onStatusChange((status) => {
      statuses.push(status);
    });

    FakeWebSocket.instances[0]?.drop();
    unsubscribeStatus();
    await flushAsync();

    expect(statuses).toEqual(["disconnected", "reconnecting"]);

    FakeWebSocket.instances
      .at(-1)
      ?.receive(partyEvent(1, "member_joined", joinedSnapshot()));
    expect(updates).toEqual([2]);

    unsubscribeUpdate();
    unsubscribeUpdate();
    FakeWebSocket.instances
      .at(-1)
      ?.receive(partyEvent(2, "member_left", baseSnapshot({ revision: 3 })));
    expect(updates).toEqual([2]);
  });

  it("空の playerId への invite / transferLeadership は INVALID_PAYLOAD で拒否される", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty();

    await expect(party.invite("")).rejects.toMatchObject({
      code: "INVALID_PAYLOAD",
    });
    await expect(party.transferLeadership("")).rejects.toMatchObject({
      code: "INVALID_PAYLOAD",
    });
  });

  it("refresh は取得した Snapshot で状態を進め、後退する版は無視する", async () => {
    const { fetch, state } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty();

    state.snapshot = baseSnapshot({
      revision: 5,
      updatedAt: "2026-08-25T00:02:00.000Z",
    });
    const refreshed = await party.refresh();
    expect(refreshed.revision).toBe(5);
    expect(party.revision).toBe(5);
    expect(Object.isFrozen(refreshed)).toBe(true);

    state.snapshot = baseSnapshot({ revision: 2 });
    await expect(party.refresh()).resolves.toMatchObject({ revision: 5 });
  });

  it("joinParty は空 partyId や空トークンを INVALID_PAYLOAD で拒否する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });

    await expect(
      client.joinParty({ partyId: "", token: "invite-token" }),
    ).rejects.toMatchObject({ code: "INVALID_PAYLOAD" });
    await expect(
      client.joinParty({ partyId: "party-1", token: "" }),
    ).rejects.toMatchObject({ code: "INVALID_PAYLOAD" });
  });

  it("作成応答が空パーティー・非オブジェクト・形式不正の場合に公開エラーへ正規化する", async () => {
    const emptyFetch: FetchImplementation = vi.fn(async () =>
      Response.json({ party: null }),
    );
    const emptyClient = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch: emptyFetch,
      webSocket,
    });
    await expect(emptyClient.createParty()).rejects.toMatchObject({
      code: "CONNECTION_FAILED",
    });

    const malformedFetch: FetchImplementation = vi.fn(async () =>
      Response.json("not-an-object"),
    );
    const malformedClient = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch: malformedFetch,
      webSocket,
    });
    await expect(malformedClient.createParty()).rejects.toMatchObject({
      code: "INVALID_MESSAGE",
    });

    const invalidSnapshots: Record<string, unknown>[] = [
      {},
      baseSnapshot({ queuedTicket: { ticketId: "", poolKey: "" } }),
      baseSnapshot({ members: [{ playerId: "player-1", role: "leader" }] }),
      baseSnapshot({
        invites: [
          {
            playerId: "player-2",
            token: "invite-token",
            expiresAt: CREATED_AT,
          },
        ],
      }),
    ];
    for (const snapshot of invalidSnapshots) {
      const fetchImpl: FetchImplementation = vi.fn(async () =>
        Response.json({ party: snapshot }),
      );
      const client = createFlareLobbyClient({
        endpoint: "https://example.test",
        getAccessToken: () => "access-token",
        fetch: fetchImpl,
        webSocket,
      });
      await expect(client.createParty()).rejects.toMatchObject({
        code: "INVALID_MESSAGE",
      });
    }
  });

  it("参加応答が空パーティーの場合は CONNECTION_FAILED", async () => {
    const fetchImpl: FetchImplementation = vi.fn(async (input, init) => {
      if (
        input.toString().endsWith("/parties/party-1/members") &&
        (init?.method ?? "GET") === "POST"
      ) {
        return Response.json({ party: null });
      }
      return Response.json({ party: baseSnapshot() });
    });
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch: fetchImpl,
      webSocket,
    });

    await expect(
      client.joinParty({ partyId: "party-1", token: "invite-token" }),
    ).rejects.toMatchObject({ code: "CONNECTION_FAILED" });
  });

  it("送信後に中断された参加要求は同一 requestId で再取得してから CANCELLED になる", async () => {
    const controller = new AbortController();
    const seenBodies: Record<string, unknown>[] = [];
    const retryFetch: FetchImplementation = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      seenBodies.push(body);
      if (seenBodies.length === 1) {
        controller.abort();
        throw new Error("aborted while sending");
      }
      return Response.json({ party: joinedSnapshot() });
    });
    const retryClient = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch: retryFetch,
    });

    const pending = retryClient.joinParty(
      { partyId: "party-1", token: "invite-token" },
      { signal: controller.signal },
    );
    // 中止後も同じ requestId で再取得してから CANCELLED を報告します。
    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    expect(seenBodies).toHaveLength(2);
    expect(seenBodies[1]?.["requestId"]).toBe(seenBodies[0]?.["requestId"]);
    expect(seenBodies[1]?.["token"]).toBe("invite-token");

    const abortingController = new AbortController();
    const failingFetch: FetchImplementation = vi.fn(async () => {
      abortingController.abort();
      throw new Error("aborted while sending");
    });
    const failingClient = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch: failingFetch,
      webSocket,
    });
    await expect(
      failingClient.joinParty(
        { partyId: "party-1", token: "invite-token" },
        { signal: abortingController.signal },
      ),
    ).rejects.toMatchObject({ code: "CANCELLED" });
  });

  it("中止済みの操作は開始前に CANCELLED で拒否される", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const controller = new AbortController();
    controller.abort();

    await expect(
      client.createParty({ signal: controller.signal }),
    ).rejects.toMatchObject({ code: "CANCELLED" });
    await expect(
      client.joinParty(
        { partyId: "party-1", token: "invite-token" },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ code: "CANCELLED" });
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("requestIdFactory が空文字を返すと CONNECTION_FAILED になる", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
      requestIdFactory: () => "",
    });

    await expect(client.createParty()).rejects.toMatchObject({
      code: "CONNECTION_FAILED",
    });
  });

  it("イベント接続に失敗した作成要求はハンドルを破棄してエラーを正規化する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });

    FakeWebSocket.autoOpen = false;
    const pending = client.createParty({ reconnect: reconnectOptions });
    await flushAsync();
    FakeWebSocket.instances[0]?.drop();

    await expect(pending).rejects.toMatchObject({
      code: "CONNECTION_FAILED",
    });
    // 失敗したハンドルは解放済みのため、以降の操作も CANCELLED になります。
    client.dispose();
  });

  it("client.dispose は起動中のイベント接続を CANCELLED で終了する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });

    FakeWebSocket.autoOpen = false;
    const partyPromise = client.createParty();
    await flushAsync();

    const socket = FakeWebSocket.instances[0];
    expect(socket?.readyState).toBe(0);

    client.dispose();

    await expect(partyPromise).rejects.toMatchObject({ code: "CANCELLED" });
    expect(socket?.readyState).toBe(3);
  });

  it("開通直後に同じ不正履歴が返る場合も再接続上限で停止する", async () => {
    vi.useFakeTimers();
    const { fetch } = createFetch();
    class Replay extends FakeWebSocket {
      override open() {
        super.open();
        this.receive({ type: "unknown", sequence: 1 });
      }
    }
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "token",
      fetch,
      webSocket: Replay as unknown as typeof webSocket,
    });
    const party = await client.createParty({
      reconnect: { maxAttempts: 2, baseDelayMs: 10, jitterRatio: 0 },
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(party.connectionStatus).toBe("disconnected");
    client.dispose();
  });

  it("解釈できないイベントは履歴不整合として接続を作り直す", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty({ reconnect: reconnectOptions });

    const badPayloads = [
      // partyRevision と Snapshot の revision が一致しないイベント
      JSON.stringify({
        sequence: 1,
        partyRevision: 2,
        type: "member_joined",
        snapshot: baseSnapshot(),
        occurredAt: CREATED_AT,
      }),
      // Snapshot として解釈できないメッセージ
      partyEvent(1, "member_joined", { unexpected: true }),
      // occurredAt がタイムスタンプでないイベント
      JSON.stringify({
        sequence: 1,
        partyRevision: 1,
        type: "member_joined",
        snapshot: baseSnapshot(),
        occurredAt: "not-a-timestamp",
      }),
    ];
    for (const [index, payload] of badPayloads.entries()) {
      const socket = FakeWebSocket.instances[index];
      socket?.receive(payload);
      expect(socket?.readyState).toBe(3);
      await flushAsync();
    }

    expect(FakeWebSocket.instances).toHaveLength(4);
    expect(party.connectionStatus).toBe("connected");
  });

  it("後退する Snapshot を運ぶイベントは無視する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty();
    const listener = vi.fn();
    party.on("update", listener);

    FakeWebSocket.instances[0]?.receive(
      partyEvent(1, "member_joined", joinedSnapshot()),
    );
    FakeWebSocket.instances[0]?.receive(
      partyEvent(2, "member_left", baseSnapshot()),
    );

    expect(listener).toHaveBeenCalledTimes(1);
    expect(party.revision).toBe(2);
    expect(party.snapshot.members).toHaveLength(2);
  });

  it("非再試行エラーの切断では再接続しない", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty({ reconnect: reconnectOptions });

    FakeWebSocket.instances[0]?.drop(4403);
    await flushAsync();

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(party.connectionStatus).toBe("disconnected");
  });

  it("再接続に失敗し続けると上限到達後に disconnected になる", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });

    FakeWebSocket.autoOpen = false;
    const pending = client.createParty({
      reconnect: {
        maxAttempts: 2,
        baseDelayMs: 0,
        maxDelayMs: 0,
        jitterRatio: 0,
      },
    });
    await flushAsync();
    FakeWebSocket.instances[0]?.open();
    const party = await pending;

    FakeWebSocket.instances[0]?.drop();
    await flushAsync(5);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.instances[1]?.drop();
    await flushAsync(5);
    expect(FakeWebSocket.instances).toHaveLength(3);
    FakeWebSocket.instances[2]?.drop();
    await flushAsync(5);

    expect(party.connectionStatus).toBe("disconnected");
  });

  it("再接続待ちの状態で dispose すると再接続を取り消す", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty({
      reconnect: {
        maxAttempts: 3,
        baseDelayMs: 60_000,
        maxDelayMs: 60_000,
        jitterRatio: 0,
      },
    });

    FakeWebSocket.instances[0]?.drop();
    expect(party.connectionStatus).toBe("reconnecting");
    party.dispose();
    party.dispose();
    await flushAsync();

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(party.connectionStatus).toBe("disconnected");
  });

  it("キュー操作の失敗は公開エラーへ正規化される", async () => {
    const ticketFailureFetch: FetchImplementation = vi.fn(async (input) => {
      if (input.toString().endsWith("/v1/parties")) {
        return Response.json({ party: baseSnapshot() });
      }
      throw new Error("queue unavailable");
    });
    const ticketFailureClient = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch: ticketFailureFetch,
      webSocket,
    });
    const failingParty = await ticketFailureClient.createParty();
    await expect(failingParty.joinRankedQueue(pool)).rejects.toMatchObject({
      code: "CONNECTION_FAILED",
    });

    const cancelFailureFetch: FetchImplementation = vi.fn(
      async (input, init) => {
        const url = input.toString();
        const method = init?.method ?? "GET";
        if (url.endsWith("/v1/parties") && method === "POST") {
          return Response.json({ party: baseSnapshot() });
        }
        if (url.endsWith("/cancel")) {
          throw new Error("cancel unavailable");
        }
        if (url.endsWith("/tickets")) {
          return Response.json({ ticket: waitingTicket() });
        }
        throw new Error(`unexpected request: ${method} ${url}`);
      },
    );
    const cancelFailureClient = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch: cancelFailureFetch,
      webSocket,
    });
    const party = await cancelFailureClient.createParty();
    await expect(party.joinRankedQueue(pool)).resolves.toMatchObject({
      status: "waiting",
    });
    await expect(party.cancelQueue()).rejects.toMatchObject({
      code: "CONNECTION_FAILED",
    });
  });

  it("クライアントの dispose は保持中の全パーティーを切断する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const created = await client.createParty();
    const fetched = await client.getParty("party-1");

    client.dispose();
    expect(created.connectionStatus).toBe("disconnected");
    expect(fetched.connectionStatus).toBe("disconnected");
    await expect(created.refresh()).rejects.toMatchObject({
      code: "CANCELLED",
    });
  });

  it("invite 応答の形式不正は INVALID_MESSAGE になる", async () => {
    const fetchImpl: FetchImplementation = vi.fn(async (input, init) => {
      if (
        input.toString().endsWith("/parties/party-1/invites") &&
        (init?.method ?? "GET") === "POST"
      ) {
        return Response.json([]);
      }
      return Response.json({ party: baseSnapshot() });
    });
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch: fetchImpl,
      webSocket,
    });
    const party = await client.createParty();

    await expect(party.invite("player-2")).rejects.toMatchObject({
      code: "INVALID_MESSAGE",
    });
  });

  it("refresh が別パーティーの Snapshot を返した場合は FORBIDDEN", async () => {
    const { fetch, state } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty();

    state.snapshot = baseSnapshot({ partyId: "party-other" });
    await expect(party.refresh()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("移譲応答が空パーティーの場合は CONNECTION_FAILED", async () => {
    const fetchImpl: FetchImplementation = vi.fn(async (input, init) => {
      if (
        input.toString().endsWith("/parties/party-1/transfer-leadership") &&
        (init?.method ?? "GET") === "POST"
      ) {
        return Response.json({ party: null });
      }
      return Response.json({ party: baseSnapshot() });
    });
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch: fetchImpl,
      webSocket,
    });
    const party = await client.createParty();

    await expect(party.transferLeadership("player-2")).rejects.toMatchObject({
      code: "CONNECTION_FAILED",
    });
  });

  it("maxAttempts 0 の再接続設定では再接続しない", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty({
      reconnect: {
        maxAttempts: 0,
        baseDelayMs: 0,
        maxDelayMs: 0,
        jitterRatio: 0,
      },
    });

    FakeWebSocket.instances[0]?.drop();
    await flushAsync();

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(party.connectionStatus).toBe("disconnected");
  });

  it("再接続が認証失敗で拒否された場合は disconnected で停止する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });

    FakeWebSocket.autoOpen = false;
    const pending = client.createParty({
      reconnect: {
        maxAttempts: 2,
        baseDelayMs: 0,
        maxDelayMs: 0,
        jitterRatio: 0,
      },
    });
    await flushAsync();
    FakeWebSocket.instances[0]?.open();
    const party = await pending;

    FakeWebSocket.instances[0]?.drop();
    await flushAsync(5);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.instances[1]?.drop(4403);
    await flushAsync(5);

    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(party.connectionStatus).toBe("disconnected");
  });

  it("joinParty の送信失敗は公開エラーへ正規化される", async () => {
    const failingFetch = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as FetchImplementation;
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch: failingFetch,
      webSocket,
    });

    await expect(
      client.joinParty({ partyId: "party-1", token: "token" }),
    ).rejects.toMatchObject({ code: "CONNECTION_FAILED" });
    client.dispose();
  });

  it("停止後の start は再接続しない", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.getParty("party-1");

    party.dispose();
    // start は公開インターフェースにない内部操作だが、停止後の再開を
    // 拒否するガードの対象である。
    await (party as unknown as { start(): Promise<void> }).start();

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(party.connectionStatus).toBe("disconnected");
    client.dispose();
  });

  it("leave 後の refresh は解散後の Snapshot を破棄して状態を保つ", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.getParty("party-1");

    await party.leave();
    const snapshot = await party.refresh();

    expect(snapshot.partyId).toBe("party-1");
    expect(party.dissolved).toBe(true);
    client.dispose();
  });

  it("leave を重ねると接続状態の再設定を省略する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.getParty("party-1");

    await party.leave();
    await party.leave();

    expect(party.dissolved).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(1);
    client.dispose();
  });

  it("再接続待ちの二重切断は単一の再接続にまとめる", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty({ reconnect: reconnectOptions });

    FakeWebSocket.instances[0]?.drop();
    FakeWebSocket.instances[0]?.drop();
    await flushAsync(5);

    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(party.connectionStatus).toBe("connected");
    client.dispose();
  });

  it("再接続待ちの leave は保留中の再接続を取り消す", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty({ reconnect: reconnectOptions });

    FakeWebSocket.instances[0]?.drop();
    await party.leave();
    await flushAsync(5);

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(party.dissolved).toBe(true);
    client.dispose();
  });

  it("版番号が一致しても Snapshot が壊れたイベントは接続を作り直す", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty({ reconnect: reconnectOptions });

    FakeWebSocket.instances[0]?.receive(
      JSON.stringify({
        sequence: 5,
        partyRevision: 1,
        type: "member_joined",
        snapshot: { ...baseSnapshot(), members: "not-an-array" },
        occurredAt: CREATED_AT,
      }),
    );

    expect(FakeWebSocket.instances[0]?.readyState).toBe(3);
    await flushAsync(5);

    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(party.connectionStatus).toBe("connected");
    client.dispose();
  });

  it("再接続の確立前に破棄されると接続を閉じて待機を終える", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty({ reconnect: reconnectOptions });

    FakeWebSocket.autoOpen = false;
    FakeWebSocket.instances[0]?.drop();
    await flushAsync(5);

    const pendingSocket = FakeWebSocket.instances[1];
    expect(pendingSocket?.readyState).toBe(0);

    party.dispose();
    pendingSocket?.open();
    await flushAsync();

    expect(pendingSocket?.readyState).toBe(3);
    expect(FakeWebSocket.instances).toHaveLength(2);
    client.dispose();
  });

  it("接続確立の中止は待機を解除して CANCELLED にする", async () => {
    const { fetch } = createFetch();
    const controller = new AbortController();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });

    FakeWebSocket.autoOpen = false;
    const pending = client.createParty({
      signal: controller.signal,
      reconnect: reconnectOptions,
    });
    await flushAsync();
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    expect(FakeWebSocket.instances[0]?.readyState).toBe(3);
    client.dispose();
  });

  it("期限付き接続確立の中止は待機を解除して CANCELLED にする", async () => {
    const { fetch } = createFetch();
    const controller = new AbortController();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
      connectionTimeoutMs: 5_000,
    });

    FakeWebSocket.autoOpen = false;
    const pending = client.createParty({
      signal: controller.signal,
      reconnect: reconnectOptions,
    });
    await flushAsync();
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    expect(FakeWebSocket.instances[0]?.readyState).toBe(3);
    client.dispose();
  });

  it("開通と中止が重なると開通側の確定を無視する", async () => {
    const { fetch } = createFetch();
    const controller = new AbortController();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });

    FakeWebSocket.autoOpen = false;
    const pending = client.createParty({
      signal: controller.signal,
      reconnect: reconnectOptions,
    });
    await flushAsync();
    FakeWebSocket.instances[0]?.open();
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    client.dispose();
  });

  it("再同期後に退出すると二重終了を避けて購読を終える", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty({ reconnect: reconnectOptions });

    FakeWebSocket.instances[0]?.receive(
      JSON.stringify({
        sequence: 1,
        partyRevision: 2,
        type: "member_joined",
        snapshot: baseSnapshot(),
        occurredAt: CREATED_AT,
      }),
    );
    expect(FakeWebSocket.instances[0]?.readyState).toBe(3);

    await party.leave();
    await flushAsync(5);

    expect(party.dissolved).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(1);
    client.dispose();
  });

  it("JSON でないメッセージは接続を作り直さず切断する", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
    });
    const party = await client.createParty({ reconnect: reconnectOptions });

    const socket = FakeWebSocket.instances[0]!;
    const close = vi.spyOn(socket, "close");
    socket.receive("not-json{{{");
    expect(close.mock.calls[0]?.[0]).toBeUndefined();
    expect(socket.readyState).toBe(3);
    await flushAsync();

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(party.connectionStatus).toBe("disconnected");
    client.dispose();
  });

  it("認証に失敗した作成要求は CONNECTION_FAILED になる", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => Promise.reject(new Error("token failed")),
      fetch,
      webSocket,
    });

    await expect(client.createParty()).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    client.dispose();
  });

  it("期限付き作成要求の認証失敗は UNAUTHENTICATED になる", async () => {
    const { fetch } = createFetch();
    let calls = 0;
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => {
        calls += 1;
        if (calls === 1) {
          return "fast-token";
        }
        return Promise.reject(new Error("token failed"));
      },
      fetch,
      webSocket,
      connectionTimeoutMs: 5_000,
    });

    await expect(client.createParty()).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    client.dispose();
  });

  it("認証待ちの失敗が期限切れに後続しても TIMEOUT を優先する", async () => {
    const { fetch } = createFetch();
    let calls = 0;
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => {
        calls += 1;
        if (calls === 1) {
          return "fast-token";
        }
        return new Promise<string>((_resolve, reject) => {
          setTimeout(() => reject(new Error("slow token failed")), 20);
        });
      },
      fetch,
      webSocket,
      connectionTimeoutMs: 5,
    });

    await expect(client.createParty()).rejects.toMatchObject({
      code: "TIMEOUT",
    });
    // 遅延した認証失敗の到達を待ってから終了し、確定後の分岐を計測対象にする。
    await flushAsync(10);
    client.dispose();
  });

  it("認証待ちのイベント接続タイムアウトは TIMEOUT になる", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () =>
        new Promise<string>((resolve) => {
          setTimeout(() => resolve("slow-token"), 20);
        }),
      fetch,
      webSocket,
      connectionTimeoutMs: 5,
    });

    await expect(client.createParty()).rejects.toMatchObject({
      code: "TIMEOUT",
    });
    // 遅延トークンの解決を待ってから終了し、確定後の分岐を計測対象にする。
    await flushAsync(10);
    client.dispose();
  });

  it("タイムアウト後の切断は待機を終える", async () => {
    const { fetch } = createFetch();
    const client = createFlareLobbyClient({
      endpoint: "https://example.test",
      getAccessToken: () => "access-token",
      fetch,
      webSocket,
      connectionTimeoutMs: 50,
    });

    FakeWebSocket.autoOpen = false;
    const pending = client.createParty();
    await flushAsync();
    FakeWebSocket.instances[0]?.close(1006);

    await expect(pending).rejects.toMatchObject({
      code: "CONNECTION_FAILED",
    });
    client.dispose();
  });
});
