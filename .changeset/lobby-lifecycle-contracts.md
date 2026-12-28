---
"@flarelobby/core": patch
"@flarelobby/cloudflare": patch
"@flarelobby/client": patch
---

マッチの再試行と待機列の再探索、SDK の終端イベントとチケット解放、観測のサンプリングを修正しました。Analytics Engine のメトリクス名・操作名・結果を `blobs[1..3]` に移しました。JSON 検証と公開ルーム一覧の型を共通化し、一覧で未対応の `gameId` と `seasonId` は非推奨とし送信しなくなります。`joinParty` では再送用の `requestId` を指定できます。
