import { createFlareLobbyClient } from "@flarelobby/client";
import type {
  FlareLobbyClient,
  MatchmakingTicket,
  Room,
} from "@flarelobby/client";
import type { FlareLobbyApp } from "@flarelobby/core";

type TestApp = FlareLobbyApp<{ map: string }, { name: string }, {}>;
type TestClient = FlareLobbyClient<TestApp>;
type TestRoom = Room<TestApp>;
type TestTicket = MatchmakingTicket<TestApp>;

const SOLO_POOL = {
  id: "solo-1v1",
  gameId: "standalone",
  seasonId: "season-1",
  mode: "duel-1v1",
  region: "jp",
};

let client: TestClient | undefined;
let room: TestRoom | undefined;
let ticket: TestTicket | undefined;
let lastError = "";
const trackedSockets = new Set<WebSocket>();

function summary(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

function roomSummary(target: TestRoom | undefined) {
  if (!target) return null;
  return {
    id: target.id,
    kind: target.snapshot.room.kind,
    revision: target.snapshot.revision,
    participants: target.snapshot.participants.length,
    status: target.snapshot.state.status,
    connectionStatus: target.connectionStatus,
    closed: target.closed,
  };
}

const api = {
  init(token: string, endpoint: string): boolean {
    try {
      if (client) client.dispose();
      trackedSockets.clear();
      client = createFlareLobbyClient<TestApp>({
        endpoint,
        getAccessToken: () => token,
        webSocketFactory: (url, protocols) => {
          const socket = new WebSocket(url, protocols);
          trackedSockets.add(socket);
          socket.addEventListener("close", () => {
            trackedSockets.delete(socket);
          });
          return socket as unknown as WebSocket;
        },
      });
      room = undefined;
      ticket = undefined;
      lastError = "";
      return true;
    } catch (error) {
      lastError = summary(error instanceof Error ? error.message : error);
      return false;
    }
  },
  async createRoom(): Promise<string> {
    if (!client) throw new Error("client が初期化されていません。");
    room = await client.createCustomRoom({
      requestId: crypto.randomUUID(),
      maxPlayers: 2,
      settings: { map: "forest" },
    });
    return room.id;
  },
  async joinRoom(roomId: string): Promise<string> {
    if (!client) throw new Error("client が初期化されていません。");
    room = await client.joinCustomRoom({
      requestId: crypto.randomUUID(),
      roomId,
    });
    return room.id;
  },
  async setReady(ready: boolean): Promise<number> {
    if (!room) throw new Error("room がありません。");
    await room.setReady(ready, { requestId: crypto.randomUUID() });
    return room.snapshot.revision;
  },
  async startMatch(): Promise<string> {
    if (!room || room.role !== "host")
      throw new Error("host の room がありません。");
    const snapshot = await (
      room as never as {
        startMatch: (o: unknown) => Promise<{ state: { status: string } }>;
      }
    ).startMatch({
      requestId: crypto.randomUUID(),
    });
    return snapshot.state.status;
  },
  async leave(): Promise<boolean> {
    if (!room || room.closed) {
      room = undefined;
      return true;
    }
    await room.leave({ requestId: crypto.randomUUID() });
    room = undefined;
    return true;
  },
  async joinQueue(): Promise<string> {
    if (!client) throw new Error("client が初期化されていません。");
    ticket = await client.joinMatchmaking(SOLO_POOL, {
      requestId: crypto.randomUUID(),
      rating: 1500,
    });
    return ticket.id;
  },
  async waitForMatch(timeoutMs: number): Promise<string> {
    if (!ticket) throw new Error("ticket がありません。");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const matched = await ticket.waitForMatch({
        signal: controller.signal,
      });
      room = matched;
      ticket = undefined;
      return matched.snapshot.room.id;
    } finally {
      clearTimeout(timer);
    }
  },
  async findMatchAndWait(timeoutMs: number): Promise<string> {
    if (!client) throw new Error("client が初期化されていません。");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const matched = await client.findMatch(SOLO_POOL, {
        requestId: crypto.randomUUID(),
        rating: 1500,
        signal: controller.signal,
      });
      room = matched;
      return matched.snapshot.room.id;
    } finally {
      clearTimeout(timer);
    }
  },
  async cancelQueue(): Promise<string> {
    if (!ticket) return "no-ticket";
    await ticket.cancel({ requestId: crypto.randomUUID() });
    const status = ticket.status;
    ticket = undefined;
    return status;
  },
  getSnapshot(): unknown {
    return roomSummary(room);
  },
  getConnectionStatus(): string {
    return room?.connectionStatus ?? "no-room";
  },
  getTicketStatus(): string {
    return ticket?.status ?? "no-ticket";
  },
  isDisposed(): boolean {
    return client?.disposed ?? true;
  },
  dispose(): boolean {
    try {
      client?.dispose();
      return true;
    } finally {
      client = undefined;
      room = undefined;
      ticket = undefined;
      for (const socket of trackedSockets) {
        try {
          socket.close(1000, "harness disposed");
        } catch {
          // 既に閉じたソケットの例外は無視する。
        }
      }
      trackedSockets.clear();
    }
  },
  dropConnections(): number {
    let dropped = 0;
    for (const socket of trackedSockets) {
      if (
        socket.readyState === WebSocket.OPEN ||
        socket.readyState === WebSocket.CONNECTING
      ) {
        try {
          socket.close(1000, "consumer test network drop");
          dropped += 1;
        } catch {
          // 既に閉じたソケットの例外は無視する。
        }
      }
    }
    return dropped;
  },
  async fetchPath(path: string): Promise<{ status: number; acao: string }> {
    const endpoint =
      (window as unknown as { __consumerEndpoint?: string })
        .__consumerEndpoint ?? "";
    const response = await fetch(new URL(path, endpoint).href, {
      method: "GET",
    });
    return {
      status: response.status,
      acao: response.headers.get("access-control-allow-origin") ?? "",
    };
  },
  getLastError(): string {
    return lastError;
  },
};

(window as unknown as { __consumerHarness: typeof api }).__consumerHarness =
  api;
