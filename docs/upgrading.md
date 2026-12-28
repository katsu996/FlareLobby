# 更新手順

このページは、使用中の package 版から更新先を選んだ利用者が、
API・プロトコル・Durable Object Migration・D1 スキーマのどこが変わるか把握し、
データを失わずに更新するための手順です。
版の付け方の考え方は [バージョン方針](./versioning.md)、
現行の公開状態は [現行リリース情報](./releases/current.md) を参照してください。

## 開発版の更新時の注意

- Match Pool の SQLite は起動時に v7 へ移行し、待機順の部分インデックスを追加します。チケットと履歴の変換、D1 Migration や Binding の追加は不要です。旧コードへ戻す際もインデックスを残せます。
- 公開ルーム一覧は `gameId` と `seasonId` の絞り込みには対応していません。SDK はこの 2 項目を送信しないため、独自の Gateway が利用している場合は更新前に確認してください。
- Analytics Engine を集計する場合は、メトリクス名・操作名・結果に `blob2`・`blob3`・`blob4` を使用してください。[観測基盤](./observability.md)を参照してください。

## 標準の順序

1. バックアップと復元の方針を確認する
2. package を更新する
3. 新しい D1 Migration を適用する
4. Durable Object Migration を追加する（必要な場合）
5. staging で検証する
6. 本番へ反映する

この順序は目安です。実際の変更ごとに順序を検証し、
DB 先行が不可能な変更を無条件に当てはめません。
例えば、Worker コードが新しい列や新しい DO クラスを前提とする場合は、
コードの反映なしに Migration だけを先行させても動作しません。
[変更履歴](https://github.com/katsu996/FlareLobby/blob/main/CHANGELOG.md) の
`Unreleased` と対象リリースノートの Migration 欄を確認してください。

## 1. バックアップと復元の方針を確認する

- D1 のバックアップ方法と復元手順を、本番データで試す前に確認します。
- Durable Object の SQLite 状態はコードの戻しだけでは戻りません。
  重要なルーム・パーティー状態がある場合は、運用側の退避方法を決めてから進めます。
- backup の確認なしにテーブルや履歴の削除、データベースの作り直しを行いません。

## 2. package を更新する

4 package は独立 version です（[バージョン方針](./versioning.md)）。
一律に同じ版を強制しません。利用する package ごとに更新先を指定します。

```sh
pnpm add @flarelobby/cloudflare@<version> @flarelobby/core@<version> @flarelobby/client@<version>
```

上記の registry からの導入は公開後に行います。公開前は `pnpm add` が成功すると
断言しないため、本体リポジトリで `pnpm pack` した tarball を一時コピーへ導入する
経路を使ってください。詳細は [導入とローカルサンプル](./getting-started.md) の
npm 利用者向け手順を参照してください。

`minor` 更新では破壊的変更と移行手順の有無を確認します。
`protocolVersion` や観測 `schemaVersion` の変更がある場合は、
Client と Worker を組み合わせた検証が必要です。

## 3. 新しい D1 Migration を適用する

公開対象 package の Migration は `0001`、`0002`、`0004`、`0005` の 4 本です。
デモ専用 `0003_local_demo_rps.sql` は本体データベースに適用しません。
既存データベースに `0003` の履歴とテーブルがある場合は、削除せずそのまま保持します。

新規環境では、Worker の起動・デプロイ前に適用します。

```sh
pnpm wrangler d1 migrations apply <database-name> --local
```

既存環境（staging / production）では、リモート適用の前にスキーマと履歴の差を読み取ります。
実行時初期化済みデータベースでは Wrangler 履歴がない場合があります。
差の読み取りと履歴補正の手順は
[Cloudflare 設定](./cloudflare-configuration.md) の
「実行時初期化済みデータベースの引き継ぎ」を参照してください。

```sh
pnpm --filter @flarelobby/cloudflare exec wrangler d1 migrations apply <database-name> --remote --env staging
```

## 4. Durable Object Migration を追加する

現行タグは `v1`〜`v3` です。

- `v1`：`RoomDurableObject`、`MatchPoolDurableObject`
- `v2`：`RateLimitDurableObject`
- `v3`：`PartyDurableObject`、`PartyMembershipDurableObject`

既存の Migration タグは変更・再利用しません。
新しい Durable Object クラスや SQLite 移行が必要な場合は、新しいタグを追加します。
テンプレートと本体の `wrangler.jsonc` が正例です。

## 5. staging で検証する

```sh
pnpm generate:worker-types
pnpm typecheck
pnpm --filter @flarelobby/cloudflare exec wrangler deploy --env staging --dry-run
pnpm --filter @flarelobby/cloudflare exec wrangler deploy --env staging
```

公開 URL の `GET /` が `{ "status": "ready" }` を返すこと、
認証 Hook が実際の主体を返すことを確認します。
`ready` は必須設定検証の結果であり、
DB 疎通・Migration 適用済み・外部認証サービスの正常性の保証ではありません。

room 一覧と rating データの保持は、配布 tarball の検証で確認しています。
代表的な確認は次のとおりです。

```sh
node scripts/verify-package-migrations.mjs
node scripts/verify-rating-schema.mjs
```

## 6. 本番へ反映する

staging の検証が成功した後に、同じ順序で本番へ反映します。

```sh
pnpm --filter @flarelobby/cloudflare exec wrangler d1 migrations apply <production-database> --remote --env production
pnpm --filter @flarelobby/cloudflare exec wrangler deploy --env production
```

実 Cloudflare 環境の D1 作成・Migration・Secret・upload は、
所有者の承認後に行います。npm publish と GitHub Release 作成も同様です。

## ロールバック

Worker コードの戻しとデータベースの戻しは分けて考えます。

- Worker コードは前の版へ戻せます（デプロイのやり直し）。
- データベースは自動では戻りません。破壊的スキーマ変更に対する
  自動 down migration は提供しません。
- backup 未確認の削除や作り直しは提案しません。
- 検証済みのデータ保持手順だけを使います。履歴補正が必要な場合は
  [Cloudflare 設定](./cloudflare-configuration.md) の手順を使い、
  実在しない履歴名の追加や既存行の削除を行いません。

Secret のローテーション後は既存の再開トークンが無効になります。
ロールバック時に Secret を変更した場合は、その影響を確認してください。

## 版ごとの差分

設定追加の有無を追える場所として、版ごとの主な差分と移行影響をまとめます。
詳細は [変更履歴](https://github.com/katsu996/FlareLobby/blob/main/CHANGELOG.md) を参照してください。

### Unreleased（次版、公開前）

- 更新前に Pool の `gameId / seasonId / mode / region` の組が重複していないことを確認してください。別 ID でも同じ DO を共有する構成は起動時に拒否します。キュー投入は `teamSize` 人ちょうどのチケットに限定され、旧版の人数不一致チケットは検索対象外のまま取消・期限切れを待ちます。対戦成立後のチーム変更はできません。
- 新しく登録された参加者は初回接続にも期限が付きます（30 秒と `disconnectGracePeriodMs` の長い方）。全員退出した対戦 Room と終了後の招待索引は保持期限で削除されます。旧版の未接続者や孤立した招待索引は自動削除しません。D1 をバックアップし、`flarelobby_custom_room_invitations` の `room_id` ごとに Room DO の `getSnapshot()` が `null` であることを確認してから該当行だけを整理してください。公開一覧には非公開 Room がないため照合には使えません。
- 新 SDK は `invite_expired` イベントを認識します。SDK を先に配布し、旧クライアントの Party 購読が終了してから Worker を更新してください。Party DO は初回起動時にイベント表の制約をトランザクション内で拡張し、履歴と連番を維持します。戻す際も拡張済みテーブルと新イベント対応 SDK は残してください。接続中の退出時トークン更新と Party 再取得後の取消は両側の更新後に有効です。
- 1 対 1 とチーム戦で `matchId`、`resultId` をそれぞれ共有するため、登録方式をまたいだ使い回しは `CONFLICT` になります。切替中は旧 Worker からの結果登録を止めてください。既存の二重登録や誤った初期値は一律に巻き戻さず、試合履歴と照合してください。旧版の負レートは読み取り時に 0 とし、次回の正常な更新で保存します。

- Gateway 更新後はクライアント指定の `rating` が検索に反映されません。独自初期値は Pool の `rating.initialRating` に設定してください。新規チケットの既定 TTL は 60 秒から 90 秒に変わります。既存の期限は変更しません。
- Party は更新後の初回起動から既存イベントを直近 128 件に絞り、作成以外の処理済み操作を 24 時間で削除します。旧版に戻しても削除済みの履歴は復元されません。必要な履歴は事前に保存し、再接続時には [最新 Snapshot で再同期](./party-guide.md#イベント) してください。
- Party 新規作成 ID とチケットの再送照合形式が変わります。旧版への作成要求を完了させ、未確定分は既存の Party / チケット ID で状態を確認してから切り替えてください。既存 Party の ID は変更しません。待機中のリーダー移譲はキャンセル後に行います。
- 今回の修正自体は追加の D1 SQL・DO タグを必要としません。DO 初回起動時に Match Pool の内部 SQLite を v5 へ更新し、終了した待機登録を掃除します。Party にも所属解除の再試行用テーブルを追加します。旧版へ戻す場合は解除待ちが空であることを確認し、追加テーブルは残してください。旧版で既に孤立した所属は自動修復されません。
- [終端履歴の削除](./match-pool.md#終端履歴の保持) は明示的な運用 RPC です。保持期間内であることを前提に、Room 削除後も成立時のチーム割当を使って結果登録を再送できます。

| 変更                                               | 移行影響                                                                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| パーティーとチーム編成（新規 DO・D1 `0004`）       | 新しい DO タグと D1 Migration の適用が必要                                                        |
| レーティング Strategy 化と Glicko-2（D1 `0005`）   | D1 Migration の適用が必要。既存行は ELO として扱われ互換あり。`rating.algorithm` 省略時は `"elo"` |
| CORS 許可 Origin 設定（任意）                      | 非破壊的追加。未設定時は従来どおり同一オリジン向け挙動                                            |
| `customRooms.joinTokenTtlMs`（任意、既定 10 分）   | 非破壊的追加。未設定時は従来どおり                                                                |
| `onUnhandledRequest` 共存フォールバック（任意）    | 非破壊的追加。未設定時は従来どおり未知経路は `404`                                                |
| `FLARE_LOBBY_RATE_LIMITS` の必須化                 | 要注意。不足時は `GET /` を含む全要求が `500` になるため Binding の追加が必要                     |
| Client SDK のタイムアウト（`requestTimeoutMs` 等） | 非破壊的追加。期限切れは `TIMEOUT`（自動再送なし）                                                |

### 0.1.0

初版です。カスタムルーム、1 対 1 マッチング、ELO、公開ルーム一覧を含みます。
この版からの更新では、上表の Unreleased 欄を上から順に確認してください。
