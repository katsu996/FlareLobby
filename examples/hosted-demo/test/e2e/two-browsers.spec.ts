/**
 * 公開デモの2ブラウザ E2E です。
 *
 * 前提: `pnpm build:browser` 済みの `wrangler dev` が HOSTED_DEMO_ORIGIN で
 * 起動していること。「招待リンクの引継ぎ」は認証情報なしで実行できます。
 * Supabase 実環境での招待→準備→対戦→rating の完全な導線は staging で
 * `HOSTED_DEMO_E2E_AUTH=1` を付けて実行し、結果を `docs/hosted-demo.md` の
 * 検証記録へ記載します。
 */
import { expect, test, type Page } from "playwright/test";

const withAuth = process.env["HOSTED_DEMO_E2E_AUTH"] === "1";

test("2つのブラウザcontextで招待リンクの引継ぎを確認する", async ({
  browser,
}) => {
  const first = await browser.newContext();
  const second = await browser.newContext();
  try {
    const pageA = await first.newPage();
    const pageB = await second.newPage();

    await pageA.goto("/");
    await expect(
      pageA.getByRole("button", { name: "ゲストとして開始" }),
    ).toBeVisible();

    // 招待リンクを開くとコードが引き継がれて参加入力へ入る。
    await pageB.goto("/#invite=ABC123");
    await expect(pageB.locator("#invite-banner")).toBeVisible();
    await expect(pageB.locator("#invite-banner-code")).toHaveText("ABC123");
    await expect(pageB.locator("#custom-code-input")).toHaveValue("ABC123");

    // 形式異常の招待リンクはエラー通知になる（ハッシュのみの遷移では
    // 再読み込みが起きないため reload して初期表示を確認する）。
    await pageB.goto("/#invite=bad!!");
    await pageB.reload();
    await expect(pageB.locator("#notice")).toContainText(
      "招待リンクの形式が正しくありません",
    );
  } finally {
    await first.close();
    await second.close();
  }
});

async function startGuest(page: Page, url = "/"): Promise<void> {
  await page.goto(url);
  await page.locator("#guest-start").click();
  await expect(page.locator("#app-screen")).toBeVisible({ timeout: 15000 });
}

test.describe("Supabase staging", () => {
  test.skip(
    !withAuth,
    "専用の staging で HOSTED_DEMO_E2E_AUTH=1 を指定します。",
  );

  test("招待リンクから同じ Room に入り、双方の準備後に対戦する", async ({
    page: host,
    browser,
  }) => {
    const guest = await browser.newPage();
    try {
      await startGuest(host);
      await host.locator("#show-custom").click();
      await host.locator("#custom-create-form button").click();
      const link = host.locator("#custom-invite-link");
      await expect(link).toHaveText(/^招待リンク: https?:.*#invite=/);
      const url = new URL((await link.innerText()).replace("招待リンク: ", ""));
      expect(url.origin).toBe(new URL(host.url()).origin);
      await startGuest(guest, url.href);
      await guest.locator("#custom-join-form button").click();
      await expect(host.locator("#custom-participants li")).toHaveCount(2);
      await expect(guest.locator("#custom-room-id")).toHaveText(
        await host.locator("#custom-room-id").innerText(),
      );
      await host.locator("#custom-ready").click();
      await expect(guest.locator("#custom-participants")).toContainText(
        "準備完了",
      );
      await expect(host.locator("#custom-start")).toBeDisabled();
      await guest.locator("#custom-ready").click();
      await host.locator("#custom-start").click();
      await host.locator('[data-custom-move="rock"]').click();
      await guest.locator('[data-custom-move="scissors"]').click();
      await expect(host.locator("#custom-result")).toContainText(
        "あなたの勝ち",
      );
      await expect(guest.locator("#custom-result")).toContainText(
        "あなたの負け",
      );
    } finally {
      await guest.close();
    }
  });

  test("ランク戦の勝敗と ELO 更新を確認し、結果再送後も二重加算しない", async ({
    page: a,
    browser,
  }) => {
    const b = await browser.newPage();
    try {
      for (const page of [a, b]) {
        await startGuest(page);
        await page.locator("#show-ranked").click();
        await expect(page.locator("#ranked-rating")).toHaveText("1500");
        await page.locator("#ranked-join").click();
      }
      await expect(a.locator("#ranked-room-id")).toHaveText(/^Match ID: .+/);
      await expect(b.locator("#ranked-room-id")).toHaveText(
        await a.locator("#ranked-room-id").innerText(),
      );
      await a.locator('[data-ranked-move="rock"]').click();
      await expect(a.locator("#ranked-result")).toContainText("送信しました");
      await b.locator('[data-ranked-move="scissors"]').click();
      await expect(a.locator("#ranked-result")).toContainText("あなたの勝ち");
      await expect(b.locator("#ranked-result")).toContainText("あなたの負け");
      await expect(a.locator("#ranked-rating")).toHaveText("1512");
      await expect(b.locator("#ranked-rating")).toHaveText("1488");
      await a.locator("#ranked-resend").click();
      await expect(a.locator("#ranked-result")).toContainText("再送。");
      for (const [page, rating] of [
        [a, "1512"],
        [b, "1488"],
      ] as const) {
        await page.reload();
        await page.locator("#show-ranked").click();
        await expect(page.locator("#ranked-rating")).toHaveText(rating);
      }
    } finally {
      await b.close();
    }
  });
});
