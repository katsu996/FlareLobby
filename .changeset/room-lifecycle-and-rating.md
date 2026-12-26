---
"@flarelobby/client": minor
"@flarelobby/cloudflare": minor
"@flarelobby/core": patch
---

レート下限と試合結果の重複判定を修正し、チーム戦の履歴を `getTeamMatchHistory()` で取得できるようにしました。Pool 識別子の重複、チーム人数の不一致、成立後のチーム変更を拒否します。

初回接続期限と無人 Room の回収、退出時の認証更新、再送と破棄、Party の招待失効と復旧後の取消を修正しました。`invite_expired` に対応した SDK を先に配布してください。詳細は `docs/upgrading.md` を参照してください。
