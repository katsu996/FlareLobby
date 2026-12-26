import { describe, expect, it } from "vitest";

import { createRpsResultId } from "@flarelobby/example-rps/game";

describe("ローカルサンプルのじゃんけん判定", () => {
  it("同じ Match から安定した結果識別子を作る", () => {
    expect(createRpsResultId("demo", "match_123")).toBe(
      "demo-rps-result:match_123",
    );
    expect(createRpsResultId("demo", "match_123")).toBe(
      createRpsResultId("demo", "match_123"),
    );
  });
});
