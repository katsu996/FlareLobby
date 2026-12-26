import { FlareLobbyError } from "@flarelobby/core";
import type {
  PartyCreationOptions,
  PartyInviteOptions,
  PartyInviteAcceptanceOptions,
  PartyOperationOptions,
  PartyLeadershipTransferOptions,
} from "../party.js";
/** パーティーの既定定員です。リーダーを含めます。 */
export const DEFAULT_PARTY_MAX_SIZE = 5;

export function normalizeCreation(options: PartyCreationOptions): {
  readonly requestId: string;
  readonly maxPartySize: number;
  readonly payloadJson: string;
} {
  const requestId = normalizeRequestId(options?.requestId);
  const rawMaxPartySize = options.maxPartySize;
  const maxPartySize =
    rawMaxPartySize === undefined
      ? DEFAULT_PARTY_MAX_SIZE
      : normalizePositiveSafeInteger(rawMaxPartySize, "maxPartySize");
  if (maxPartySize < 2 || maxPartySize > 64) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "maxPartySize は 2 以上 64 以下で指定してください。",
    });
  }
  return {
    requestId,
    maxPartySize,
    payloadJson: JSON.stringify({ maxPartySize }),
  };
}

export function normalizeInvite(options: PartyInviteOptions): {
  readonly requestId: string;
  readonly invitedPlayerId: string;
  readonly ttlMs: number | undefined;
  readonly payloadJson: string;
} {
  const requestId = normalizeRequestId(options?.requestId);
  const invitedPlayerId = normalizeIdentifier(options?.playerId, "playerId");
  const ttlMs =
    options.ttlMs === undefined
      ? undefined
      : normalizePositiveSafeInteger(options.ttlMs, "ttlMs");
  return {
    requestId,
    invitedPlayerId,
    ttlMs,
    payloadJson: JSON.stringify({
      playerId: invitedPlayerId,
      ttlMs: ttlMs ?? null,
    }),
  };
}

export function normalizeInviteAcceptance(
  options: PartyInviteAcceptanceOptions,
): {
  readonly requestId: string;
  readonly token: string;
  readonly payloadJson: string;
} {
  const requestId = normalizeRequestId(options?.requestId);
  const token = normalizeIdentifier(options?.token, "token", 128);
  return {
    requestId,
    token,
    payloadJson: JSON.stringify({ token }),
  };
}

export function normalizeOptionalRequestIdOperation(
  options: PartyOperationOptions,
): {
  readonly requestId: string | null;
  readonly payloadJson: string;
} {
  return {
    requestId:
      options?.requestId === undefined
        ? null
        : normalizeRequestId(options.requestId),
    payloadJson: "{}",
  };
}

export function normalizeLeadershipTransfer(
  options: PartyLeadershipTransferOptions,
): {
  readonly requestId: string;
  readonly targetPlayerId: string;
  readonly payloadJson: string;
} {
  const requestId = normalizeRequestId(options?.requestId);
  const targetPlayerId = normalizeIdentifier(options?.playerId, "playerId");
  return {
    requestId,
    targetPlayerId,
    payloadJson: JSON.stringify({ playerId: targetPlayerId }),
  };
}

export function parseAfterQueryValue(value: string | null): number | null {
  if (value === null || value === "") {
    return 0;
  }
  if (!/^\d+$/u.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function normalizePositiveSafeInteger(
  value: unknown,
  fieldName: string,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `${fieldName} は 1 以上の安全な整数で指定してください。`,
    });
  }
  return value;
}

function normalizeRequestId(value: unknown): string {
  return normalizeIdentifier(value, "requestId", 512);
}

function normalizeIdentifier(
  value: unknown,
  fieldName: string,
  maxLength = 512,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxLength
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `${fieldName} は 1 文字以上 ${maxLength} 文字以下の文字列で指定してください。`,
    });
  }
  return value;
}

export function normalizeNonNegativeSafeInteger(
  value: number,
  fieldName: string,
): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `${fieldName} は 0 以上の安全な整数で指定してください。`,
    });
  }
  return value;
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
