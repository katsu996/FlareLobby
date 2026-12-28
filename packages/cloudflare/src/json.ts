import { isJsonValue, type JsonObject } from "@flarelobby/core";

export { isJsonValue };

export function isJsonObject(value: unknown): value is JsonObject {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    isJsonValue(value)
  );
}
