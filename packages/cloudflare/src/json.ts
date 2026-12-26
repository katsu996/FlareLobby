import type { JsonObject, JsonValue } from "@flarelobby/core";

export function isJsonObject(value: unknown): value is JsonObject {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    isJsonValue(value)
  );
}

export function isJsonValue(
  value: unknown,
  ancestors = new Set<object>(),
): value is JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || ancestors.has(value)) return false;
  ancestors.add(value);
  try {
    const items = Array.isArray(value) ? value : Object.values(value);
    return items.every((item) => isJsonValue(item, ancestors));
  } finally {
    ancestors.delete(value);
  }
}
