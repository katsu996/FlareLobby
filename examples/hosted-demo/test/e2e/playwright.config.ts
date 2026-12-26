import { fileURLToPath } from "node:url";
import { defineConfig } from "playwright/test";

const externalOrigin = process.env["HOSTED_DEMO_ORIGIN"];
const origin = externalOrigin ?? "http://127.0.0.1:8787";

export default defineConfig({
  testDir: ".",
  ...(externalOrigin
    ? {}
    : {
        webServer: {
          command: "pnpm exec wrangler dev --local --ip 127.0.0.1 --port 8787",
          cwd: fileURLToPath(new URL("../../", import.meta.url)),
          env: { FLARE_LOBBY_TOKEN_SECRET: "flarelobby-local-playwright-only" },
          url: origin,
        },
      }),
  testMatch: ["two-browsers.spec.ts"],
  timeout: 60_000,
  retries: 0,
  workers: 1,
  reporter: "line",
  use: {
    baseURL: origin,
    headless: true,
  },
});
