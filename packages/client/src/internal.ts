import { FlareLobbyError } from "@flarelobby/core";
import type { JsonObject, JsonValue, RequestId } from "@flarelobby/core";
export interface JoinTransport {
  requestIdFactory(): RequestId;
  postJoin(
    path: string,
    body: JsonValue,
    requestId: RequestId,
    signal?: AbortSignal,
  ): Promise<unknown>;
}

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

export function requestOptions(options: {
  readonly requestId?: RequestId;
  readonly signal?: AbortSignal;
}) {
  return {
    ...requestSignalOptions(options.signal),
    ...(options.requestId === undefined
      ? {}
      : { requestId: options.requestId }),
  };
}
