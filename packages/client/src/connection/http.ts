import {
  FlareLobbyError,
  isFlareLobbyErrorCode,
  type FlareLobbyErrorCode,
  type RequestId,
} from "@flarelobby/core";
import { isNonEmptyString, isRecord } from "../internal.js";

const statusCodes: Readonly<Partial<Record<number, FlareLobbyErrorCode>>> = {
  400: "INVALID_PAYLOAD",
  422: "INVALID_PAYLOAD",
  401: "UNAUTHENTICATED",
  403: "FORBIDDEN",
  409: "CONFLICT",
};

/** 応答本文の公開エラーを優先し、本文の読み取り失敗時も HTTP メタデータを残す。 */
export async function readHttpResponse(
  response: Response,
  requestId?: RequestId,
): Promise<unknown> {
  const context = requestId === undefined ? {} : { requestId };
  if (
    !response ||
    typeof response.ok !== "boolean" ||
    typeof response.status !== "number" ||
    typeof response.text !== "function"
  ) {
    throw new FlareLobbyError("CONNECTION_FAILED", context);
  }
  let body: unknown = null;
  let failure: FlareLobbyErrorCode | undefined;
  try {
    const text = await response.text();
    if (text.trim()) {
      try {
        body = JSON.parse(text);
      } catch {
        failure = "INVALID_MESSAGE";
      }
    }
  } catch {
    failure = "CONNECTION_FAILED";
  }
  if (response.ok) {
    if (failure) throw new FlareLobbyError(failure, context);
    return body;
  }
  const httpStatus = response.status;
  const retryAfterSeconds = readRetryAfter(response);
  const metadata = {
    ...context,
    httpStatus,
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  };
  const payload =
    isRecord(body) && isRecord(body["error"]) ? body["error"] : body;
  if (
    isRecord(payload) &&
    isFlareLobbyErrorCode(payload["code"]) &&
    isNonEmptyString(payload["message"])
  ) {
    throw new FlareLobbyError(payload["code"], {
      ...metadata,
      message: payload["message"],
    });
  }
  throw new FlareLobbyError(
    failure ?? statusCodes[httpStatus] ?? "CONNECTION_FAILED",
    metadata,
  );
}

function readRetryAfter(response: Response): number | undefined {
  let value: string | undefined;
  try {
    value = response.headers?.get("Retry-After")?.trim();
  } catch {
    return undefined;
  }
  if (!value) return undefined;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  // Date.parse が受け付ける任意の文字列ではなく IMF-fixdate、RFC 850、asctime に限定する。
  if (
    !(
      /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
        value,
      ) ||
      /^[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT$/.test(
        value,
      ) ||
      /^[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/.test(value)
    )
  )
    return undefined;
  const retryAt = Date.parse(value);
  return Number.isNaN(retryAt)
    ? undefined
    : Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
}
