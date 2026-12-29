import { expect, it, vi } from "vitest";
import {
  normalizeRoomReconnectOptions,
  reconnectDelay,
} from "../src/connection/reconnect.js";

it.each([30_000, 2 ** 31 - 1])(
  "揺らぎ適用後も再接続の上限 %i ms を守る",
  (maxDelayMs) => {
    const options = normalizeRoomReconnectOptions({
      baseDelayMs: maxDelayMs,
      maxDelayMs,
    });
    const random = vi.spyOn(Math, "random");
    try {
      random.mockReturnValue(0.99);
      expect(reconnectDelay(options, 1)).toBe(maxDelayMs);
      random.mockReturnValue(0);
      expect(reconnectDelay(options, 1)).toBe(Math.round(maxDelayMs * 0.8));
    } finally {
      random.mockRestore();
    }
  },
);
