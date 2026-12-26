import { FlareLobbyError } from "@flarelobby/core";
import type {
  AnyFlareLobbyApp,
  FlareLobbyApp,
  RoomSnapshot,
  JsonObject,
  JsonValue,
  RequestId,
} from "@flarelobby/core";
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function compactJsonObject(
  values: Readonly<Record<string, JsonValue | undefined>>,
): JsonObject {
  const result: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isRoomSnapshot<TApp extends AnyFlareLobbyApp = FlareLobbyApp>(
  value: unknown,
): value is RoomSnapshot<TApp> {
  if (!isRecord(value)) {
    return false;
  }

  const state = value["state"];
  const room = value["room"];
  return (
    Number.isSafeInteger(value["revision"]) &&
    (value["revision"] as number) >= 0 &&
    Array.isArray(value["participants"]) &&
    Array.isArray(value["teams"]) &&
    isRecord(state) &&
    isNonEmptyString(state["status"]) &&
    isRecord(room) &&
    isNonEmptyString(room["id"]) &&
    (room["kind"] === "custom" || room["kind"] === "match")
  );
}

export function deepFreeze<TValue>(
  value: TValue,
  seen = new WeakSet<object>(),
): TValue {
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return value;
  }

  seen.add(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child, seen);
  }
  return Object.freeze(value);
}

export function requestSignalOptions(signal: AbortSignal | undefined): {
  readonly signal?: AbortSignal;
} {
  return signal === undefined ? {} : { signal };
}

export function createRequestId(factory: () => RequestId): RequestId {
  try {
    const requestId = factory();
    if (!isNonEmptyString(requestId)) {
      throw new Error("invalid request id");
    }
    return requestId;
  } catch {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
}
