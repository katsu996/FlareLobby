---
"@flarelobby/core": minor
"@flarelobby/client": patch
"@flarelobby/cloudflare": minor
"@flarelobby/testing": patch
---

ホスト操作の認可、Room 参加の再送、Pool 設定更新、プレイヤー単位の要求 ID、パーティーのレートと所属判定を修正しました。SDK の接続中止・再同期とチケット検証を強化し、シミュレーターの再探索条件を本番と統一しました。

ホスト操作には接続時の `authorizeHostOperation` 許可が必要です。従来どおり Room のホスト本人確認だけを使う場合は `authorizeHostOperation: () => true` を指定し、既存の接続を張り直してください。Match Pool の SQLite は初回起動時に既存の処理済み要求を保持して v8 へ移行します。
