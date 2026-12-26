# 決定論的シミュレーターとテスト補助

`@flarelobby/testing` は、Cloudflare Binding、実時間、外部乱数へ依存せずに
FlareLobby のマッチング方針を再現するためのパッケージです。候補の成立可否と
品質比較は `@flarelobby/core` の `selectMatchCandidates()` へ委譲するため、
本番の候補評価とシミュレーションの評価規則が分かれません。

## 実行

```sh
pnpm --filter @flarelobby/testing run test:unit
pnpm --filter @flarelobby/testing run typecheck
```

## 固定時計と固定乱数

```ts
import {
  SeededRandom,
  VirtualClock,
  generateSimulationPlayers,
} from "@flarelobby/testing";

const clock = new VirtualClock("2026-08-11T00:00:00.000Z");
clock.advanceBy(20_000);

const players = generateSimulationPlayers(
  {
    count: 100,
    rating: {
      kind: "normal",
      mean: 1_500,
      standardDeviation: 120,
      min: 800,
      max: 2_200,
    },
    joinedAt: {
      kind: "uniform",
      from: "2026-08-11T00:00:00.000Z",
      to: "2026-08-11T00:05:00.000Z",
    },
  },
  new SeededRandom("example-seed"),
);
```

固定乱数は `mulberry32-v1` として版を固定しています。乱数実装を変更して
過去の結果を意図的に更新する場合は `SEEDED_RANDOM_ALGORITHM` の値も更新し、
結果の `randomAlgorithm` とリプレイ情報から差異を識別します。

数値分布は固定値、一様分布、正規分布に対応します。正規分布では Box-Muller
法の結果を `min` と `max` で切り詰められます。参加時刻の一様分布はミリ秒単位
の整数として生成します。

## シミュレーション

```ts
import {
  formatSimulationOutput,
  simulateMatchmaking,
} from "@flarelobby/testing";

const result = simulateMatchmaking({
  seed: "nightly-2026-08-11",
  playerGeneration: {
    count: 1_000,
    rating: { kind: "uniform", min: 1_200, max: 1_800 },
    joinedAt: {
      kind: "uniform",
      from: "2026-08-11T00:00:00.000Z",
      to: "2026-08-11T00:10:00.000Z",
    },
  },
  startAt: "2026-08-11T00:00:00.000Z",
  durationMs: 10 * 60_000,
  tickMs: 1_000,
  cancellation: {
    probability: 0.1,
    afterMs: { kind: "uniform", min: 5_000, max: 120_000 },
  },
});

const output = formatSimulationOutput(result);
console.log(output.summary);
console.log(output.json);
```

固定シナリオを検証する場合は `playerGeneration` の代わりに `players` を指定
します。両方は同時に指定できません。シミュレーションは参加、キャンセル、
期限切れ、検索幅の切り替え、成立をイベント時刻順に処理します。同じ時刻では
参加、キャンセルまたは期限切れ、成立の順です。キャンセルと期限切れが同時に
発生した場合はキャンセルを先に適用します。同時刻の順序・取消優先・検索幅境界・
乱数 golden 系列は回帰テストで固定しています（`packages/core/test/`、`packages/testing/test/`）。

## 統計と丸め

`result.statistics` には、次の値が含まれます。

- `waitTimeMs`：成立チケットの待機時間の平均、p50、p95、p99、最小、最大
- `ratingDifference`：成立候補のレート差の平均、p50、p95、p99、最小、最大
- `unmatchedRate`：参加済みチケットのうち成立しなかった割合
- 待機、キャンセル、期限切れ、未参加の件数

百分位は昇順値列に対する線形補間で計算します。時間とレート差は小数点以下
3 桁、未成立率は小数点以下 6 桁へ四捨五入します。統計の値が存在しない場合
（例：成立が 0 件）の平均と百分位は `null` です。未成立率の分母は実際に参加
したチケットで、シミュレーション期間終了後に参加予定のプレイヤーは
`notJoinedPlayerCount` として別集計します。

## 検索幅の比較と失敗ケースの再現

```ts
import { compareSearchPolicies, replaySimulation } from "@flarelobby/testing";

const comparison = compareSearchPolicies(config, narrow, wide);
// comparison.delta は wide - narrow の差分
const rerun = replaySimulation(result.replay);
```

`result.replay` には乱数種、乱数アルゴリズム、正規化済み設定が含まれます。
失敗したシナリオの JSON を保存して `replaySimulation()` へ渡すことで、同じ
プレイヤー生成、時刻、キャンセル、候補選択を再実行できます。

## Workers 横断統合テスト

`packages/cloudflare` の統合テストは `@cloudflare/vitest-pool-workers` で
Workers Runtime、Durable Objects、D1 を同じテスト環境へ接続します。D1 は
`migrations/` の SQL をテストファイル開始時に `applyD1Migrations()` で適用し、
Durable Objects は `wrangler.jsonc` の SQLite migration と同じ Binding を使います。

Client SDK からの実行経路は `test/client-integration.test.ts` に集約しています。
テスト名と完了条件の対応は次のとおりです。

| テスト名                                                                 | 検証内容                                   |
| ------------------------------------------------------------------------ | ------------------------------------------ |
| `Client SDKからカスタムルームの作成、参加、準備、開始、退出を完了できる` | 2クライアントの主要導線と状態同期          |
| `満員直前の同時参加で定員を超えず、同じチケット作成要求を重複処理しない` | 同時参加の定員競合とチケット冪等性         |
| `WebSocket切断後に再接続し、切断中のSnapshotを復元できる`                | 再開トークン、revision、切断猶予、復元     |
| `2クライアントのランクキューを成立させ、対戦ルームへ接続できる`          | Client SDKのキュー参加、成立、対戦Room接続 |
| `同じ試合結果を同時登録してもELO更新を一度だけ適用する`                  | 結果識別子、D1、ELO、二重登録防止          |
| `Alarm実行後とDurable Object再生成後も状態変更を継続できる`              | 単一Alarm、SQLite復元、DO再生成            |

各テストはテストファイル間で状態を共有せず、ルーム・プール・主体へ一意な
識別子を使います。`pnpm test:integration` を複数回実行し、競合テストを含めて
同じ結果が得られることを確認してください。意図的な不具合の検出確認では、
定員判定、再接続のrevision適用、結果登録の重複排除のいずれかを一時的に壊し、
対応テストが失敗することを確認します。

## 文書コード例と公開契約の検証

README、利用ガイド、API リファレンスのコード例は、動作説明だけの貼り付けに
せず、次のファイルへ実行可能な TypeScript 例として集約しています。

| 例                                   | 検証内容                                      |
| ------------------------------------ | --------------------------------------------- |
| `docs/examples/core-api.ts`          | 公開型、ELO、検索幅、Protocol の引数と戻り値  |
| `docs/examples/client-api.ts`        | Client、Room、購読、型付きゲームメッセージ    |
| `docs/examples/cloudflare-config.ts` | Gateway 設定、認証 Hook、Binding 契約         |
| `examples/local-demo/src/index.ts`   | ローカル Worker、Room/Pool/Rate Limit Binding |

`pnpm check:docs` は `scripts/verify-docs.mjs` で次を確認した後、
`docs/tsconfig.json` を TypeScript で検査します。

- Issue #26 の必須文書、ADR、テンプレート、ローカルサンプルが存在する
- 各パッケージの `src/index.ts` が公開する Export が API リファレンスへ掲載されている
- core と Cloudflare のエラーコード、Room/Ticket の状態名が API リファレンスへ掲載されている
- 文書内の相対リンクが存在する
- standalone テンプレートと導入手順の対応（engines、手順コマンド、Binding/Migration、認証・CORS 記載、tarball 経路）が一致する
- コード例とローカルサンプルの型が現行ソースの型と一致する

## Issue #26 完了条件と検証先

| 完了条件                                 | 検証先                                                        |
| ---------------------------------------- | ------------------------------------------------------------- |
| 文書だけでサンプルを起動できる           | `docs/getting-started.md`、`examples/local-demo/`             |
| 設計の正本の公開 API を説明する          | `docs/api-reference.md`、`scripts/verify-docs.mjs`            |
| 全エラーコードと対処を説明する           | `docs/api-reference.md#エラーコード`                          |
| 状態遷移と再接続を図または表で理解できる | `docs/architecture.md`、`docs/custom-room-guide.md`           |
| コード例を型検査する                     | `docs/examples/`、`pnpm check:docs`                           |
| Issue/PR Template が日本語である         | `.github/ISSUE_TEMPLATE/`、`.github/pull_request_template.md` |
| 未実装機能を利用可能と誤認させない       | `README.md` の対象範囲、各ガイドの対象外記載                  |

## 配布 tarball の独立プロジェクト導入 E2E

`pnpm check:consumer`（`scripts/verify-consumer.mjs`）は、npm 未公開の状態でも
4 package の tarball だけで別プロジェクトが成立することを検証します。
`templates/standalone` を OS 一時ディレクトリへコピーし、同一検証で生成した
4 tarball へ `pnpm-workspace.yaml` の overrides で固定して install します。
workspace 参照、`src` への symlink、tsconfig paths、元 repo の `node_modules`
参照が残っていた場合は失敗します。

検証内容は次のとおりです。

- client/core/testing の Node ESM import と全公開 Entry Point・型宣言の確認
  （cloudflare の runtime entry は `cloudflare:workers` 専用のため Workers 側で検証）
- `wrangler types` と `skipLibCheck:false` の型検査
  （型宣言の配布不備を `skipLibCheck:true` で隠さない）
- 配布 Migration だけでのローカル D1 初期化（空 DB と旧スキーマ fixture の
  データ保持を含む）
- 配布テンプレートの拒否設定を維持したまま、独立したテスト entry から認証を注入し、
  `wrangler dev` をローカル起動
- Playwright Chromium の 2 context で、別オリジンの Vite/browser から
  HTTP と WebSocket を利用した作成・参加・準備・状態通知・1v1 マッチング・
  切断復帰（snapshot/revision 確認）・cancel/dispose
- 不許可 Origin からの CORS アクセスをブラウザが拒否することの確認

切断は Playwright の offline 制御と harness の接続切断で再現し、任意の sleep
ではなく状態到達を待って判定します。Cloudflare account、本番 DB、
実デプロイ用 credential は必要ありません。

### 準備と実行

```sh
pnpm exec playwright install --with-deps chromium
pnpm check:consumer
pnpm release:check
```

ローカルで依存だけ用意する場合は `pnpm exec playwright install chromium` でも
実行できます。`release:check` は `check:rating-schema` の後に `check:consumer`
を実行します。CI（Continuous Verification）もブラウザの準備後に同じ
`pnpm check:consumer` を実行します。

### 所要時間とタイムアウト

ローカル実行の目安は約 1〜2 分です。スクリプト内の上限は次のとおりです。
build・install 各 5 分、型検査 3 分、D1 各 2 分、wrangler dev 起動待ち 90 秒、
Vite 起動待ち 30 秒、ブラウザ各段階 20 秒・全体 5 分です。
CI ジョブの `timeout-minutes: 20` と合わせて管理します。

### 失敗ログの場所

失敗時は OS 一時ディレクトリの `/tmp/flarelobby-consumer-failure-<timestamp>/`
へ `state.json`（段階・所要・タイムアウト設定・エラー）、`wrangler.log`、
`vite.log`、`browser.json` を保存し、成功時は一時ファイルを削除します。
token/secret（`Authorization` の Bearer 値とテスト秘密値）はマスク済みです。
CI では失敗時に同ディレクトリを artifact `consumer-failure-<run number>`
として 14 日間保存します。

`pnpm test` と `pnpm test:coverage` は主要 4 パッケージ、local-demo、hosted-demo、Supabase テンプレートの認証テストを実行します。ブラウザ検証は別途 `pnpm build` 後に `pnpm test:e2e` を実行します。CI と `release:check` も Chromium で招待リンクを検証します。`HOSTED_DEMO_ORIGIN` を省略するとローカル専用の Wrangler が起動します。実 Supabase を使う認証確認だけは staging 用の URL と `HOSTED_DEMO_E2E_AUTH=1` が必要です。

## CI のツールバージョン

Continuous Verification と Documentation Pages は Node.js 24 系と pnpm 12 系を検証します。
共通の setup で開発用の完全固定を検査してから、ランナー上のルートと独立 E2E 用の
standalone の `engines` だけをメジャー指定に切り替えます。pnpm によるツールの自動切り替えは
CI だけで無効にし、依存関係には引き続き `--frozen-lockfile` を使います。
ローカルの開発・公開前チェックは [導入手順](./getting-started.md) の固定版で行います。

## v0.1.0 公開前チェック

Issue #28 の公開前確認は、クリーンな checkout で次の 1 コマンドとして再実行できます。

```sh
pnpm install --frozen-lockfile
pnpm release:check
```

`release:check` は次を順番に実行し、どれか 1 つでも失敗した場合は終了コード 1 を
返します。

1. 全 package とブラウザサンプルの build・型検査
2. 純粋ロジックの単体テストと Workers・Durable Objects・D1 の統合テスト
3. 公開 Export、API リファレンス、コード例、ES Modules、Workers 型の整合確認
4. `scripts/verify-packages.mjs` による metadata、Entry Point、型定義、依存関係、
   MIT License、tarball 許可リストと 4 package の npm publish dry-run
5. `scripts/verify-cloudflare-deploy.mjs` による一時ディレクトリでのサンプル build と
   `wrangler deploy --dry-run`
6. `scripts/verify-rating-schema.mjs` によるレーティングスキーマの整合確認
7. `scripts/verify-consumer.mjs` による配布 tarball の独立プロジェクト導入 E2E
   （Playwright Chromium、別オリジン、ローカル `wrangler dev` のみ）

npm dry-run には `--no-git-checks` を使いますが、version、public access、公開ファイル、
秘密・内部ファイルの不在を別途検証します。Cloudflare dry-run は upload 前に終了し、
一時的な bundle を検証後に削除します。CI も同じ個別コマンドを新規 checkout 上で
実行するため、ローカルの未追跡成果物へ依存しません。

| Issue #28 完了条件                                | 検証先                                                      |
| ------------------------------------------------- | ----------------------------------------------------------- |
| Milestone 内の必須 Issue                          | GitHub Milestone と `docs/releases/v0.1.0.md`               |
| 型検査、単体・統合テスト、build                   | `pnpm release:check`、Continuous Verification               |
| 公開 API と文書                                   | `scripts/verify-docs.mjs`、`docs/api-reference.md`          |
| npm package に必要なファイルだけを含む            | `scripts/verify-packages.mjs` の許可リスト                  |
| 既知の制限と対象外                                | `docs/releases/v0.1.0.md`                                   |
| クリーンな Cloudflare 環境で deploy bundle を生成 | `scripts/verify-cloudflare-deploy.mjs`、CI                  |
| 承認前に公開しない                                | npm/Cloudflare は dry-run のみ。GitHub Release は作成しない |
