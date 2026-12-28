# マッチングプール、候補探索、チケット

`MatchPoolDurableObject` は、1 つのマッチングプールを 1 個の Durable Object として管理します。プールの Durable Object 名は `gameId:seasonId:mode:region` から決定的に作られます。各要素は URI エンコードするため、異なるプールの状態が同じ名前へ混ざりません。

## チケット状態

```text
作成中 → 待機中 → 候補確保中 → 成立済み
              ├────────→ キャンセル済み
              └────────→ 期限切れ
```

候補を確保すると、Match Pool は候補ごとに 1 件の成立意図を永続化し、対戦
Room の初期化とチケットの `matched` 遷移を続けて処理します。通常はチケット
追加時、候補探索時、または Alarm で自動的に進みます。

重要な状態は SQLite を正本とし、次の情報をチケットごとに保存します。

- 認証済み主体から決定したプレイヤー
- レーティング、参加時刻、プールのリージョン
- 入力方式と候補探索用の検索属性
- 期限、候補、成立結果、終端状態へ遷移した時刻

`creating`、`waiting`、`reserved` のチケットだけが有効チケットです。同じプールで同じプレイヤーの有効チケットは部分一意 index で 1 件に制限します。キャンセル済みまたは期限切れになった後は、別の作成要求で新しいチケットを作れます。

## 候補探索

候補評価は `@flarelobby/core` の純粋関数として実装しています。既定の検索幅は、待機開始時のレート差 `75`、20 秒後の `150`、60 秒後の `400` です。2 チケットのレート差が、両方の待機時間に対応する検索幅以下で、同じ Pool・リージョンかつ別プレイヤーの場合だけ成立可能と判定します。入力方式の違いは成立不可条件ではなく品質説明へ含めます。

候補品質には次の情報を含めます。

- レート差と比較用の品質値
- チケットごとの待機時間と検索幅
- リージョン一致
- 入力方式一致

読み込んだ待機チケットを構成員の平均レートで並べ、隣同士から順に距離を広げて評価します。探索上限があるため全組の最適性は保証しません。同じ品質の候補は待機時間が長いチケットを優先し、待機時間も同じ場合は候補 ID（チケット ID の安定した組み合わせ）で順序を固定します。1 回の探索で読むチケット数、評価する候補組数、確保する候補数には設定上限があります。

Pool の初期化時または `configureSearchPolicy()` で設定を変更できます。

```ts
await pool.initialize({
  pool,
  searchPolicy: {
    stages: [
      { afterMs: 0, maxRatingDifference: 50 },
      { afterMs: 15_000, maxRatingDifference: 100 },
      { afterMs: 45_000, maxRatingDifference: 250 },
    ],
    maxRatingDifference: 250,
    maxTicketsPerSearch: 256, // 最小値は 2。旧版で保存済みの 1 は 2 として読み込む。
    maxCandidatesPerSearch: 8_192,
    maxMatchesPerSearch: 32,
  },
});
```

`searchCandidates()` は品質説明を返すだけで状態を変更せず、`searchAndReserveCandidates()` は選択した候補を同じ SQLite 整合性境界で `reserved` へ進めます。チケット追加時と検索幅の切替時には後者を自動的に起動し、続けて成立処理も起動します。`maxMatchesPerSearch` 件を確保しても 2 件以上の待機チケットが残った場合は、次の Alarm で探索を続けます。

## 成立処理と対戦 Room

成立意図の `matchId` は候補 ID から決定的に作られ、対戦 Room の ID も
`matchId` から決定的に作られます。そのため、同じ候補の成立処理を再実行しても
別の Room や別の成立結果は作成されません。

```ts
await pool.initialize({
  pool,
  matchRoom: {
    settings: { map: "forest" },
    metadata: { playlist: "ranked" },
    teamIds: ["blue", "red"],
    maxPlayers: 2,
    minimumPlayers: 2,
    requireAllPlayersReady: false,
  },
});
```

`MatchmakingMatchIntent` は `pending`、`initializing`、`matched`、`failed` の
状態を SQLite に保持します。`processPendingMatches()`、`settleMatches()`、
`processMatchmaking()` で未完了の成立処理を明示的に再開できます。成立意図を
取得するには `getMatchIntent(matchId)` または候補 ID を指定します。

処理順序は、(1) 成立意図の確保、(2) 対戦 Room の冪等な初期化、(3) Room の
スナップショットと `matchId` の検証、(4) 2 チケットの `matched` 遷移、(5)
永続イベントの追加です。Room の初期化が成功するまで `matched` 通知は生成
されません。WebSocket への送信に失敗しても永続イベントは残るため、再接続後に
`getTicketEvents()` で両チケットの成立結果を再取得できます。

一時的な Room RPC・ストレージ障害は指数バックオフで自動再試行し、Alarm も
次回試行時刻へ更新します。Durable Object のインスタンスが再生成されても、
`pending` または期限切れの `initializing` 成立意図を SQLite から読み直して
処理を再開します。古い試行の RPC 応答は新しい試行の状態を変更しません。最大試行回数を超えた成立意図は `failed` になり、まだ
`reserved` のチケットは `cancelled` へ解放されます。

## 冪等性と競合

`createTicket()` は `requestId`、認証済みプレイヤー、作成条件を SQLite に保存します。同じ要求を再送すると最初のチケットを返し、同じ `requestId` に異なる条件を指定すると `CONFLICT` です。

探索側は `reserveCandidate()` で 2 件の待機チケットを同一入力ゲート内に確保し、成立意図に従って Room 初期化後に `matchCandidate()` で成立結果を適用します。予約後のキャンセルは `CONFLICT` とし、キャンセルと候補確保が競合した場合は先に SQLite へ確定した遷移だけが成功します。自動探索も同じ確保処理を通るため、選択済みチケットを別候補へ重複確保しません。

## 期限と通知

チケット読み込み・候補評価・成立数の上限で探索を打ち切った場合、1 組以上成立して待機が 2 枚以上残っていれば次の Alarm で探索を続けます。成立がなければ同じ探索を直ちには繰り返しません。手動予約の候補 ID は組ごとに一意にし、他の組に再利用しないでください（`CONFLICT`）。

待機チケットの既定 TTL は 90 秒（`DEFAULT_MATCHMAKING_TICKET_TTL_MS`）です。キャンセルや期限切れで探索範囲が変わり、対象に 2 枚以上残っていれば、次の検索幅切替を待たずに再探索します。
Pool ごとに Alarm は 1 個だけ使い、チケット期限・検索幅切替・成立再試行・Party 凍結解除再試行の最も早い時刻へ設定します。処理が残っていなければ Alarm を削除します。期限処理は `waiting` または `creating` の行だけを `expired` へ遷移させるため、Alarm の再試行で同じイベントを重複生成しません。

`getTicketEvents()` はチケット状態、待機数・有効数、イベント発生時点の検索幅を含む永続イベントを返します。Durable Object の `fetch()` へ `/v1/matchmaking/tickets/{ticketId}/events` または `/ws` で WebSocket 接続すると、同じイベントを JSON プロトコル v1 の `matchmaking.ticket` イベントとして受信できます。イベントの `sequence` は Pool 全体で採番されるため、特定チケットの履歴には数値の飛びが含まれることがあります。接続には Gateway の署名済み主体トークンが必要です。

Match Pool の SQLite は起動時に自動更新されます。スキーマ v6 からはチケットイベントに発生時の検索幅を保存します。v5 以前のイベントには発生時の検索幅がないため、従来どおり読み取り時の検索ポリシーから計算します。

## 終端履歴の保持

結果登録と再送の受付期限はゲームごとに異なるため、自動削除はしません。運用 Worker の定期処理から各 Pool の `await stub.pruneHistory(Date.now() - 30 * 86_400_000)` のように保存期限を指定します（例は 30 日）。1 回につき最大 64 枚、返り値は削除枚数です。残りは次回に処理できます。有効チケットと凍結解除待ちのチケットは対象外です。

チケットと同時にイベント・処理済み要求・終了済み成立意図を削除します。削除後はその試合の Gateway 結果登録・再送、同じ requestId の重複排除ができなくなります。D1 の対戦履歴とレートは残ります。公開 HTTP には接続せず、十分な保管期間とバックアップを確保した後に実行してください。

## パーティー単位のチケット

ADR-0005 に基づき、Pool は `maxPartySize`（既定 1）と `teamSize`（既定 1）を持ちます。`1 ≤ teamSize ≤ maxPartySize ≤ 64` が必要です。たとえば 2 対 2 では両方に `2` を指定し、`matchRoom.maxPlayers` を指定する場合は `4` 以上にします。

リーダーは Gateway のチケット作成へ `partyId` を指定して、パーティー単位のチケットをキュー投入できます。Match Pool Durable Object は Party Durable Object へ凍結を要求し、現在の `revision` と構成員一覧（正本は Party 側）を受け取ります。参照レートは各構成員のレートの算術平均（0.5 はゼロから遠い方向へ丸め）、候補評価は core の N 人拡張に従います。`teamSize` と構成員数が一致しないチケットは成立しません。

待機中のパーティーは参加・退出・招待受諾・リーダー移譲を拒否します。解散は待機チケットのキャンセルを伴い、チケットが終端状態（matched / cancelled / expired / failed）になると凍結は解除されます。

## Party Durable Object

1 パーティー = 1 Durable Object で、状態の正本は DO 内 SQLite です。作成・招待・受諾・退出・移譲・解散はすべて `requestId` 再生セマンティクスを持ち、状態変更ごとに単調な `revision` とイベント `sequence` が進みます。招待は単一用途トークン付きで、期限内かつ未使用の再発行要求は既存トークンを返します。「主体は同時に 1 つのパーティーにしか所属できない」不変条件は、主体 ID を分割キーとする `PartyMembershipDurableObject` で原子的に検査します。リーダーの自発的退出では最古参メンバーへ権限が移り、メンバー数が 2 未満になった時点で自動解散します。無活動パーティーは Alarm + TTL で掃除します。
