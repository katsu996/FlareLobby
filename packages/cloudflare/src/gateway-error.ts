import { FlareLobbyError, isFlareLobbyErrorCode } from "@flarelobby/core";

/** RPC 境界でプロトタイプを失った場合も、既知の公開コードだけを復元する。 */
export function normalizeGatewayError(error: unknown): FlareLobbyError {
  if (error instanceof FlareLobbyError) return error;
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    isFlareLobbyErrorCode(error.code)
  ) {
    return new FlareLobbyError(error.code);
  }
  return new FlareLobbyError("CONNECTION_FAILED");
}
