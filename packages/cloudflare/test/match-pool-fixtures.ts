import { env, runInDurableObject } from "cloudflare:test";

import {
  MatchPoolDurableObject,
  authenticateGatewayRequest,
  createMatchmakingPoolKey,
} from "../src/index.js";
import type { MatchmakingPool } from "@flarelobby/core";
import type {
  GatewayPrincipalEnvelope,
  MatchmakingTicketCreationOptions,
} from "../src/index.js";

const TOKEN_SECRET = env.FLARE_LOBBY_TOKEN_SECRET;

export function createPool(suffix = crypto.randomUUID()): MatchmakingPool {
  return {
    id: `ranked-${suffix}`,
    gameId: `test-game-${suffix}`,
    seasonId: "season-1",
    mode: "ranked-1v1",
    region: "jp",
  };
}

export async function createGatewayPrincipal(
  principalId: string,
): Promise<GatewayPrincipalEnvelope> {
  const result = await authenticateGatewayRequest(
    new Request("https://example.test/matchmaking", { method: "POST" }),
    () => ({ id: principalId, playerId: `${principalId}-player` }),
    TOKEN_SECRET,
  );

  if (!result.ok) {
    throw result.error;
  }

  return result.value.gatewayPrincipal;
}

export async function createInitializedPool(pool = createPool()): Promise<{
  readonly pool: MatchmakingPool;
  readonly stub: DurableObjectStub<MatchPoolDurableObject>;
}> {
  const stub = env.FLARE_LOBBY_MATCH_POOLS.getByName(
    createMatchmakingPoolKey(pool),
  );
  await stub.initialize({ pool });
  return { pool, stub };
}

// 明示的な undefined 上書き（例: 既定 expiresAt の解除）を許す。
export type TicketOptionOverrides = {
  [K in keyof MatchmakingTicketCreationOptions]?:
    | MatchmakingTicketCreationOptions[K]
    | undefined;
};

export function createTicketOptions(
  gatewayPrincipal: GatewayPrincipalEnvelope,
  overrides: TicketOptionOverrides = {},
): MatchmakingTicketCreationOptions {
  const base: MatchmakingTicketCreationOptions = {
    gatewayPrincipal,
    requestId: `request-${crypto.randomUUID()}`,
    rating: 1_500,
    inputMethod: "keyboard_mouse",
    searchAttributes: { platform: "web", role: "duelist" },
    expiresAt: Date.now() + 60_000,
  };
  // overrides が明示的に undefined を指定した項目は既定値を解除する。
  return { ...base, ...overrides } as MatchmakingTicketCreationOptions;
}

export function getQueuedAt(ticket: {
  readonly status: string;
  readonly createdAt: string;
  readonly queuedAt?: string;
}): string {
  return ticket.status === "waiting" && ticket.queuedAt !== undefined
    ? ticket.queuedAt
    : ticket.createdAt;
}

export function extractErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code: unknown = error.code;
    if (typeof code === "string") {
      return code;
    }
  }
  return undefined;
}

export function errorCodeOf(procedure: () => unknown): string | undefined {
  try {
    procedure();
    return undefined;
  } catch (error) {
    return extractErrorCode(error);
  }
}

export async function captureErrorCode(
  stub: DurableObjectStub<MatchPoolDurableObject>,
  operation: (instance: MatchPoolDurableObject) => Promise<unknown>,
): Promise<string | undefined> {
  return runInDurableObject(stub, async (instance: MatchPoolDurableObject) => {
    try {
      await operation(instance);
    } catch (error) {
      return extractErrorCode(error);
    }
    return undefined;
  });
}
