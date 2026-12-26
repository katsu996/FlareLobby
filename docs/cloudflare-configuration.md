# Cloudflare 設定

FlareLobby の Gateway Worker を Cloudflare へデプロイするための Binding、
D1 Migration、Secret、環境構成の手順をまとめます。npm 利用者の導入全体は
[導入とローカルサンプル](./getting-started.md) の npm 利用者向け手順を起点にし、
公式の導入例は [Standalone テンプレート](https://github.com/katsu996/FlareLobby/blob/main/templates/standalone/README.md) です。
本体リポジトリを clone せずに導入できます。ローカル起動の最小手順（本体開発者向け）は
[README](https://github.com/katsu996/FlareLobby#readme) を参照してください。

## 必要な Binding

Worker が要求する Binding 契約は
[`packages/cloudflare/src/config.ts`](https://github.com/katsu996/FlareLobby/blob/main/packages/cloudflare/src/config.ts)
の `FlareLobbyBindings` に定義されています。

| Binding                         | 種別                     | 必須 | 役割                                   |
| ------------------------------- | ------------------------ | ---- | -------------------------------------- |
| `FLARE_LOBBY_ROOMS`             | Durable Object Namespace | 必須 | Room の正本状態（SQLite）              |
| `FLARE_LOBBY_MATCH_POOLS`       | Durable Object Namespace | 必須 | 1 対 1 マッチングの待ちキュー          |
| `FLARE_LOBBY_PARTIES`           | Durable Object Namespace | 必須 | パーティーの正本状態（SQLite）         |
| `FLARE_LOBBY_PARTY_MEMBERSHIPS` | Durable Object Namespace | 必須 | 主体ごとの所属不変条件の検査           |
| `FLARE_LOBBY_RATE_LIMITS`       | Durable Object Namespace | 必須 | 主体ごとの分散レート制限               |
| `FLARE_LOBBY_DB`                | D1 Database              | 必須 | 公開ルーム一覧・レーティング・試合履歴 |
| `FLARE_LOBBY_ANALYTICS`         | Analytics Engine Dataset | 任意 | 構造化ログと品質メトリックの出力先     |
| `FLARE_LOBBY_TOKEN_SECRET`      | Secret（文字列）         | 必須 | join / resume トークンの署名鍵         |

Binding 名を変更すると実装と一致しなくなるため、`wrangler.jsonc` 側も
同じ名前を保ってください。

## wrangler.jsonc

共有設定は [`packages/cloudflare/wrangler.jsonc`](https://github.com/katsu996/FlareLobby/blob/main/packages/cloudflare/wrangler.jsonc)
にあります。ローカル用の最上位設定に加え、`staging` と `production` の
2 つの env を定義しています。

- `main`: Worker のエントリポイント（ローカル検証用の `src/dev-worker.ts`）
- `compatibility_date`: 動作確認済みの日付に固定
- `durable_objects.bindings`: 5 つの Durable Object Namespace
- `migrations`: Durable Object の SQLite 移行タグ（`v1`、`v2`、`v3`）
- `d1_databases`: `FLARE_LOBBY_DB` と `migrations_dir: "migrations"`
- `env.production.analytics_engine_datasets`: 任意の `FLARE_LOBBY_ANALYTICS`

各 env ごとに `database_name` を切り替えます
（`flarelobby-local` / `flarelobby-staging` / `flarelobby-production`）。

## D1 Migration

D1 スキーマは [`packages/cloudflare/migrations`](https://github.com/katsu996/FlareLobby/tree/main/packages/cloudflare/migrations)
配下の SQL ファイルで管理します。

| ファイル                     | 内容                                             |
| ---------------------------- | ------------------------------------------------ |
| `0001_custom_room_index.sql` | 公開カスタムルーム一覧の検索用テーブルと索引     |
| `0002_rating.sql`            | シーズン、レーティング、試合履歴のテーブルと索引 |
| `0003_local_demo_rps.sql`    | ローカルデモ用のじゃんけん対戦記録テーブル       |
| `0004_team_rating.sql`       | チーム対応の試合結果テーブルと索引               |
| `0005_rating_algorithm.sql`  | レーティング方式と RD・ボラティリティの列追加    |

`0003_local_demo_rps.sql` はモノレポのローカルデモ用にリポジトリへ残しますが、
`@flarelobby/cloudflare` の公開 package には含めません。公開 package の Migration は
`0001`、`0002`、`0004`、`0005` の4本です。既存データベースの
`d1_migrations` に `0003_local_demo_rps.sql` がある場合は、履歴とテーブルを削除せず
そのまま保持します。

### 公開 package を利用するプロジェクト

公開 package をモノレポ外で利用する場合は、Migration を手作業でコピーせず、利用者側の
Wrangler 設定からインストール済み package のディレクトリを直接指定します。`migrations_dir`
は Wrangler 設定ファイルからの相対パスです。

```jsonc
{
  "d1_databases": [
    {
      "binding": "FLARE_LOBBY_DB",
      "database_name": "my-flarelobby",
      "migrations_dir": "node_modules/@flarelobby/cloudflare/migrations",
    },
  ],
}
```

新規環境では、Worker を起動・デプロイする前に Migration を適用します。

```sh
pnpm add @flarelobby/cloudflare @flarelobby/core
pnpm add -D wrangler
pnpm wrangler d1 migrations apply my-flarelobby --local
pnpm wrangler dev
```

2026-09-08 時点では `@flarelobby/*` は npm registry で未公開（`404 Not Found`）
のため、上記 `pnpm add` が成功すると断言しません。公開後は上記で導入し、
公開前の検証は本体リポジトリで `pnpm pack` した tarball を一時コピーへ導入する
経路を使ってください。配布テンプレートへローカル絶対パスや `workspace:` を
残しません。詳細な検証手順は [導入とローカルサンプル](./getting-started.md) の
npm 利用者向け手順と [Standalone テンプレート](https://github.com/katsu996/FlareLobby/blob/main/templates/standalone/README.md)
を参照してください。

モノレポ内のローカルデモは `../../packages/cloudflare/migrations` を参照するため、
デモ用の `0003_local_demo_rps.sql` も引き続き適用されます。

適用は Wrangler の migration コマンドを使います。

```sh
# ローカル（Miniflare の D1 へ適用）
pnpm --filter @flarelobby/cloudflare exec wrangler d1 migrations apply flarelobby-local --local

# リモート（staging / production）
pnpm --filter @flarelobby/cloudflare exec wrangler d1 migrations apply flarelobby-staging --env staging --remote
pnpm --filter @flarelobby/cloudflare exec wrangler d1 migrations apply flarelobby-production --env production --remote
```

`migrations/0002_rating.sql` は `src/rating-schema.ts` の `RATING_SCHEMA_STATEMENTS`
と同じスキーマを宣言しています。両者は
`pnpm check:rating-schema`（`scripts/verify-rating-schema.mjs`）で整合性を
検証するため、片方だけを変更すると検証が失敗します。

### 実行時初期化済みデータベースの引き継ぎ

過去のバージョンでは、Worker の `ensureRatingSchema` が D1 のテーブル・列を先に
作成していても、Wrangler の `d1_migrations` に履歴がない場合があります。この状態で
`0005_rating_algorithm.sql` を無条件に実行すると、既存列への重複 `ALTER TABLE` になります。
既存環境では、Migration 適用前にスキーマと履歴の差を読み取ってください。
`d1_migrations` テーブル自体がない場合は、Wrangler の履歴がない状態として扱います。

```sql
SELECT type, name, tbl_name
FROM sqlite_master
WHERE type IN ('table', 'index')
  AND name NOT LIKE 'sqlite_%'
ORDER BY type, name;

PRAGMA table_info(flarelobby_rating_seasons);
PRAGMA table_info(flarelobby_ratings);
```

`d1_migrations` テーブルが存在する場合だけ、次の履歴確認用の `SELECT` を実行します。
テーブルが存在しない場合はこの `SELECT` を実行せず、そのまま次の履歴補正の手順へ進んでください。

```sql
SELECT id, name, applied_at
FROM d1_migrations
ORDER BY id;
```

次の対応関係を確認し、テーブル・索引・列がすべて実在する Migration だけを「適用済み」
として履歴へ補正します。既存の行、履歴、`0003` のデモテーブルを削除したり、DBを
作り直したりしないでください。

| 実行時に確認する内容                                    | 対応する履歴                 |
| ------------------------------------------------------- | ---------------------------- |
| カスタムルーム一覧テーブルと2つの索引                   | `0001_custom_room_index.sql` |
| 単体レーティングの4テーブルと索引                       | `0002_rating.sql`            |
| チームレーティングの2テーブルと索引                     | `0004_team_rating.sql`       |
| `algorithm`、`rating_deviation`、`rating_volatility` 列 | `0005_rating_algorithm.sql`  |

例えば、実行時初期化で `0002`、`0004`、`0005` の内容がすべて揃っていると確認できた
場合の補正例は次のとおりです。実際の状態にない名前は追加しません。

```sql
CREATE TABLE IF NOT EXISTS d1_migrations (
  id INTEGER PRIMARY KEY,
  name TEXT,
  applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO d1_migrations (name)
SELECT '0002_rating.sql'
WHERE NOT EXISTS (
  SELECT 1 FROM d1_migrations WHERE name = '0002_rating.sql'
);
INSERT INTO d1_migrations (name)
SELECT '0004_team_rating.sql'
WHERE NOT EXISTS (
  SELECT 1 FROM d1_migrations WHERE name = '0004_team_rating.sql'
);
INSERT INTO d1_migrations (name)
SELECT '0005_rating_algorithm.sql'
WHERE NOT EXISTS (
  SELECT 1 FROM d1_migrations WHERE name = '0005_rating_algorithm.sql'
);
```

履歴を補正した後に、通常の `d1 migrations apply` を実行します。新たに存在しない
`0001` だけが適用され、既存列へ `0005` の `ALTER` が重ねて実行されることはありません。
履歴補正後も Worker 起動時の `ensureRatingSchema` は列を再確認するため、冪等に動作します。

公開ルーム一覧と招待コード解決の派生テーブルは、Room Durable Object からの
初回同期時に Worker が冪等に作成します。D1 Migration の適用後に自動で揃うため、
手動で SQL を実行する必要はありません。

## Secret

トークン署名用の秘密値 `FLARE_LOBBY_TOKEN_SECRET` は必須です。
`wrangler.jsonc` の `secrets.required` が未設定のデプロイを検出します。

```sh
pnpm --filter @flarelobby/cloudflare exec wrangler secret put FLARE_LOBBY_TOKEN_SECRET --env staging
pnpm --filter @flarelobby/cloudflare exec wrangler secret put FLARE_LOBBY_TOKEN_SECRET --env production
```

ローカル開発では `.dev.vars`（gitignore 済み）に記載します。

```sh
FLARE_LOBBY_TOKEN_SECRET=local-only-secret
```

値は推測困難な十分に長いランダム文字列を使い、環境ごとに別の値を発行して
ください。ローテーションすると既存の再開トークンが無効になります。

Binding と Secret の不備は処理開始前に検証されます。必須 Binding は `undefined`/`null`
を不備とし、`FLARE_LOBBY_TOKEN_SECRET` は `undefined`/`null`・非文字列・空文字・
空白だけを不備として安定した設定エラーコード
`TOKEN_SECRET_MISSING`（`FlareLobbyConfigurationError`）で報告されます。
値の強制変換や `trim` した値の署名利用はしません。`FLARE_LOBBY_ANALYTICS` は
引き続き任意です。エラー本文とログには Secret や Binding 実体を出力しません。
その他の設定エラーコードは
[`packages/cloudflare/src/config.ts`](https://github.com/katsu996/FlareLobby/blob/main/packages/cloudflare/src/config.ts)
の `FLARE_LOBBY_CONFIGURATION_ERROR_CODES` を参照してください。

認証不要の `GET /` が返す `{ status: "ready" }` は必須設定検証の結果であり、
DB 疎通・Migration 適用済み・外部認証サービスの正常性の保証ではありません。
必須設定の不備がある場合は `GET /` を含む全要求を処理開始前に `500` で拒否します。
`GET /health` はローカルデモ独自のエンドポイントであり、標準 Gateway には
追加しません。今回新たな health API は作りません。

## CORS（ブラウザからの利用）

別オリジンのブラウザから Gateway の HTTP API を利用する場合は、`defineFlareLobby()`
に許可 Origin を指定します。指定なしは現状の同一オリジン向け挙動を維持します。

```ts
const lobby = defineFlareLobby({
  // ...customRooms, matchmakingPools, authenticate, inputLimits...
  cors: {
    allowedOrigins: ["https://game.example"],
  },
});
```

- `allowedOrigins` は正規の http/https Origin 文字列（scheme/host/任意 port）に限定します。
  パス・query・fragment・userinfo・wildcard・文字列 `null` は
  `INVALID_CORS_CONFIGURATION` で拒否します。配列は複製して freeze します。
- 許可 Origin は完全一致で照合します。任意 Origin の反射やサブドメイン部分一致はしません。
- 有効な CORS プリフライト（`OPTIONS` + `Origin` + `Access-Control-Request-Method`）は
  通常の認証と DO/D1 アクセスより先に処理し、許可されたものに `204` を返します。
  対象 method は既存 HTTP API の `GET`/`POST`、対象ヘッダーは `Authorization`、
  `Content-Type`、`Idempotency-Key`、`Accept`（大文字小文字を区別せず検証）です。
  未対応 method/header、許可されない Origin のプリフライトは `403` で許可ヘッダーなしです。
- 許可 Origin の通常 HTTP 応答には、成功だけでなく `401`/`403`/`429`/`500` にも
  `Access-Control-Allow-Origin` を付けます。既存の `Vary` へ `Origin` を重複なく追加し、
  `Access-Control-Expose-Headers` に `Retry-After` を含めるためブラウザ JS から読めます。
  `Access-Control-Allow-Credentials` は付けません。Cookie 認証は対象外です。
- `Origin` なしの要求、非プリフライト `OPTIONS`、既存 WebSocket Upgrade の意味は
  変更しません。通常 HTTP の不許可 Origin は CORS ヘッダーを付けず既存処理を維持します。
- CORS はサーバー側認可の代替ではありません。操作の可否は `authorization` Hook で判定します。

## 既存 Worker との共存（フォールバック委譲）

既存 API（例: `/api/v2/*`）と同一 Worker で共存する場合は、
`createGatewayWorker()` に `onUnhandledRequest` を渡します。

```ts
export default lobby.createGatewayWorker<Env>({
  onUnhandledRequest: (request, env) => existingApp.fetch(request, env),
});
```

- `/` と `/v1/*` 以外の要求は、必須 Binding の検証より前に `Request` と `Env` のまま
  委譲されます。FlareLobby の Binding 不備時も既存 `/api/v2/*` は動作します
  （既存対戦の可用性を FlareLobby 設定不備で壊しません）。
- FlareLobby 経路で `404` になった要求も同ハンドラへ委譲します。
- 委譲範囲は `fetch` のみです（`scheduled`/`queue` なし。triggers.crons は空のままです）。
- CORS は各側に任せます。FlareLobby 側の CORS 処理は委譲応答へ適用しません。

## 既存 Worker との共存移行手順（Binding・DO Migration・D1）

既存 Worker（`/api/v2/*`、MatchRoom / RoomRegistry DO、`RESULTS_DB`）と
FlareLobby Gateway（`/v1/*`、5 種 DO、`FLARE_LOBBY_DB`）を同一 Worker で
共存させる手順です。既存 DO データを壊さず統合でき、分離・統合のどちらを
選んでも手順どおりで壊れません。

### Binding・DO Migration

既存と FlareLobby の DO binding・migrations タグは衝突しません。
binding の別名対応のためのコード変更は行わず、別名運用とします。

| 既存                                                                                            | FlareLobby                                               | 衝突         |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------ |
| binding `RAPIER_SPIKE` → `RapierSpike`、`MATCH` → `MatchRoom`、`ROOM_REGISTRY` → `RoomRegistry` | 5 種（`FLARE_LOBBY_ROOMS` ほか「必要な Binding」表参照） | 名称衝突なし |
| migrations タグ `v1: RapierSpike` / `v2: MatchRoom` / `v3: RoomRegistry`                        | **v4 以降付番**                                          | タグ重複なし |
| 必須 7 = DO×5 + D1 + Secret                                                                     | 同左                                                     | 相違なし     |

統合例（`wrangler.jsonc` の `migrations` は既存タグを不変のまま追記します。
新規 DO のタグは `v4` 以降にします）：

```jsonc
{
  "durable_objects": {
    "bindings": [
      // 既存（変更なし）
      { "name": "RAPIER_SPIKE", "class_name": "RapierSpike" },
      { "name": "MATCH", "class_name": "MatchRoom" },
      { "name": "ROOM_REGISTRY", "class_name": "RoomRegistry" },
      // FlareLobby（追加）
      { "name": "FLARE_LOBBY_ROOMS", "class_name": "RoomDurableObject" },
      // ... 残り 4 種も同様に追加
    ],
  },
  "migrations": [
    // 既存タグは不変
    { "tag": "v1", "new_sqlite_classes": ["RapierSpike"] },
    { "tag": "v2", "new_sqlite_classes": ["MatchRoom"] },
    { "tag": "v3", "new_sqlite_classes": ["RoomRegistry"] },
    // FlareLobby は v4 以降
    { "tag": "v4", "new_sqlite_classes": ["RoomDurableObject"] },
    // ... 残りも v4 以降へ
  ],
}
```

### D1

**D1 分離で確定**です（コスト・JOIN の理由なし）。統合は必須ではありません。

- 既存番号体系: `apps/server/migrations/` に `0001_match_results.sql`・
  `0002_match_stats.sql`・`0003_anonymous_metrics.sql`（最新 0003、連番 + スネークケース）。
- 既存テーブルは `match_results` / `match_participants` / `metric_event_dedup` /
  `metric_daily` のみで、`flarelobby_*` との衝突はありません。
- 推奨は D1 分離（`RESULTS_DB` と `FLARE_LOBBY_DB` を別データベースのまま運用）です。
  統合する場合の番号重複回避（例: FlareLobby 側を 0004 以降へ振り直し）は参考情報です。

## デプロイ

```sh
# ドライラン（アップロードは行わない）
pnpm build
pnpm --filter @flarelobby/cloudflare exec wrangler deploy --env staging --dry-run

# staging / production へ反映
pnpm --filter @flarelobby/cloudflare exec wrangler deploy --env staging
pnpm --filter @flarelobby/cloudflare exec wrangler deploy --env production
```

事前に `d1 migrations apply --remote` でスキーマを適用し、Secret を登録して
おいてください。デプロイ前の一括検証は `pnpm release:check` が
Workers 型、パッケージ公開内容、ドライランを含めて確認します。
Node.js と pnpm のバージョンは [mise.toml](https://github.com/katsu996/FlareLobby/blob/main/mise.toml) に固定されています。

公開 package の tarball、外部プロジェクトからの `migrations_dir` 解決、空DBへの初回適用、
同じ Migration の再適用、旧スキーマのデータ保持、実行時初期化済みDBの履歴補正は
`pnpm check:packages` でローカル D1 を使って検証します。

## アプリケーション設定との関係

`defineFlareLobby()` に渡す設定（カスタムルームの定員、マッチングプール、
入力上限など）はコード側で検証されます。Binding の不備や設定エラーは
`FlareLobbyConfigurationError` として報告されます。設定項目の詳細は
[`packages/cloudflare/src/config.ts`](https://github.com/katsu996/FlareLobby/blob/main/packages/cloudflare/src/config.ts)
の doc コメントを参照してください。

認証サービスは固定しません。`authenticate` が `null` を返す要求は未認証として
扱い、`authorization` を省略した場合や `false`・例外を返す場合は保護対象の操作を
既定で拒否します。利用者が検証済みの主体 ID を返す `authenticate` と明示的な
`authorization` Hook を接続する責任を持ちます。ローカルデモの `x-demo-player`
認証はローカル確認専用であり、本番例にしません。型検査対象の接続例は
[`docs/examples/cloudflare-config.ts`](https://github.com/katsu996/FlareLobby/blob/main/docs/examples/cloudflare-config.ts) と
[`docs/examples/npm-standalone-worker.ts`](https://github.com/katsu996/FlareLobby/blob/main/docs/examples/npm-standalone-worker.ts)、
公式の導入例は [Standalone テンプレート](https://github.com/katsu996/FlareLobby/blob/main/templates/standalone/README.md) の
`src/index.ts` を参照してください。
