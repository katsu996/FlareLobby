---
"@flarelobby/core": patch
"@flarelobby/cloudflare": patch
"@flarelobby/client": patch
"@flarelobby/testing": patch
---

Match Room の設定とイベント発生時の検索幅を復元し、探索上限到達後に残りのチケットを再探索します。Party 再送時のメンバー順、長い検索条件でのページ送り、不正なメッセージ受信時の WebSocket 切断を修正しました。Pool の人数設定は `1 ≤ teamSize ≤ maxPartySize ≤ 64` とし、両方とも省略時は 1 です。
