---
"@flarelobby/client": minor
"@flarelobby/cloudflare": minor
"@flarelobby/core": patch
---

パーティーの構成員が `getMatchmakingTicket()` で既存チケットを取得し、各自の参加者として対戦へ接続できるようにしました。退出後の配信、再接続、候補探索、所属解除、チーム結果の再送処理も修正しました。

Gateway はクライアント指定の `rating` を採用せず、既定の待機期限は 90 秒になります。待機中のリーダー移譲には事前のキャンセルが必要です。保存期間を過ぎた履歴は運用側が `pruneHistory()` で削除できます。
