# APIリファレンス

このページは、各パッケージの `src/index.ts` が公開する現行の API を、利用者
向けの引数・戻り値・イベント・エラーコードと一緒にまとめたものです。実装の型宣言
を正本とし、文書のコード例は `pnpm check:docs` で型検査します。v0.1.0 時点の
範囲と制限は歴史記録として [v0.1.0 Release Note](./releases/v0.1.0.md) を参照し、
現行仕様に書き換えません。現行版はパーティー、チーム単位のマッチング、
Glicko-2 を含みます。

## 共通規約

- JSON 境界へ渡す設定、メタデータ、Payload は `JsonValue` として直列化可能にする。
- ネットワーク操作は `Promise` を返し、Client SDK では失敗を `FlareLobbyError` として通知する。
- 低レベルの core/cloudflare 関数は、例外を投げる API と `ProtocolResult<T>` を返す API を型宣言どおりに使い分ける。
- `code` は機械判定、`message` は安全な表示用とし、文言で分岐しない。
- Room の `snapshot`、参加者、設定、メタデータは読み取り専用である。
- `requestId` または `Idempotency-Key` を再送する場合、コマンドと Payload を変更しない。

## `@flarelobby/core`

### ドメイン型

| 型                                                                                                                   | 内容                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `JsonPrimitive` / `JsonObject` / `JsonValue`                                                                         | JSON のプリミティブ、オブジェクト、再帰的な値                                                                                               |
| `ReadonlyDeep<T>`                                                                                                    | 設定・Snapshot・Payload を深く読み取り専用にする型                                                                                          |
| `Timestamp`                                                                                                          | ISO 8601 UTC 文字列                                                                                                                         |
| `Revision`                                                                                                           | Room 状態変更ごとに増加する数値                                                                                                             |
| `Player` / `Principal`                                                                                               | プレイヤー ID / サーバー認証主体（`id`、`playerId`）                                                                                        |
| `Team` / `PlayerParticipant` / `Spectator` / `Participant`                                                           | チーム、プレイヤー参加者、観戦者、判別可能な参加者 Union                                                                                    |
| `Host`                                                                                                               | `participantId` と `playerId` を持つホスト                                                                                                  |
| `FlareLobbyApp`                                                                                                      | `room.settings`、`room.metadata`、`room.messages` をゲーム型へ束縛する契約                                                                  |
| `AnyFlareLobbyApp` / `AppRoomSettings` / `AppRoomMetadata` / `AppGameMessages`                                       | アプリ型の既定形と各型引数の抽出                                                                                                            |
| `CustomRoom` / `MatchRoom` / `Room`                                                                                  | `kind: "custom"` または `kind: "match"` の Room 情報                                                                                        |
| `RoomStatus` / `WaitingRoomState` / `PreparingRoomState` / `InProgressRoomState` / `FinishedRoomState` / `RoomState` | Room の状態と状態別必須時刻                                                                                                                 |
| `RoomSnapshotBase` / `CustomRoomSnapshot` / `MatchRoomSnapshot` / `RoomSnapshot`                                     | `revision`、状態、参加者、チーム、Room 固有情報を持つ Snapshot                                                                              |
| `MatchmakingPool`                                                                                                    | `id`、`gameId`、`seasonId`、`mode`、`region` の Pool 識別情報。任意の `maxPartySize`（既定 1）と `teamSize`（既定 1）でパーティー人数を制限 |
| `Rating`                                                                                                             | `playerId`、`poolId`、`value` の現在値                                                                                                      |
| `MatchCandidate` / `MatchResult`                                                                                     | 2 チケットの候補と成立した対戦 Room                                                                                                         |
| `MatchmakingTicketStatus`                                                                                            | `creating`、`waiting`、`reserved`、`matched`、`cancelled`、`expired`                                                                        |
| `MatchmakingTicketBase` と状態別 Ticket 型                                                                           | 共通 ID/Pool/Player/Rating/時刻と状態固有フィールド。任意の `players`（ソート済み・重複なしの構成員 PlayerId 一覧、省略時は 1 人チケット）  |
| `GameMessageName<TApp>` / `GameMessagePayload<TApp, TName>` / `GameMessage<TApp>`                                    | ゲーム固有メッセージ名と Payload の型対応                                                                                                   |
| `InferFlareLobbyApp<TPublicType>`                                                                                    | 公開型へ束縛されたアプリ型を取り出す型                                                                                                      |

ID の別名は `PlayerId`、`PrincipalId`、`RoomId`、`InvitationCode`、`ParticipantId`、
`TeamId`、`MatchmakingPoolId`、`MatchmakingTicketId`、`MatchCandidateId`、`MatchId`、
`GameId`、`SeasonId`、`MatchMode`、`Region` です。実体は文字列ですが、識別子の意味を
取り違えないために API 型で使い分けます。

### マッチング候補探索

| API                                                                  | 引数                                             | 戻り値と動作                                                                                       |
| -------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `normalizeMatchmakingPool(value)`                                    | Pool 識別項目と任意の人数設定                    | 検証・凍結した `MatchmakingPool`。形式エラーは `TypeError`、人数エラーは `RangeError`              |
| `isSafeTimestamp(value)`                                             | 任意の値                                         | Unix epoch 以降の Date として有効なミリ秒整数か                                                    |
| `normalizeMatchmakingPoolSizes(pool)`                                | `teamSize`、`maxPartySize`                       | 省略時はそれぞれ 1。`1 ≤ teamSize ≤ maxPartySize ≤ 64` でなければ `RangeError`                     |
| `normalizeMatchmakingSearchPolicy(input?)`                           | `MatchmakingSearchPolicy` または未知値           | `NormalizedMatchmakingSearchPolicy`。別名項目と既定値を正規化し、不正値は `TypeError`/`RangeError` |
| `getMatchmakingSearchWidth(policy, waitingTimeMs)`                   | Policy、待機時間 ms                              | 現在のレート検索幅。段階境界は新しい段階を使う                                                     |
| `shouldContinueMatchmakingSearch(policy, scanned, matched, waiting)` | 正規化済み Policy、探索件数、成立数、残り待機数  | 探索上限到達後に即時再探索するか                                                                   |
| `averageMemberRating(players)`                                       | 1 人以上の探索チケット構成員                     | 丸め前の平均レーティング                                                                           |
| `getNextMatchmakingSearchAt(policy, queuedAt, now)`                  | Policy、開始時刻、現在 ms                        | 次の段階の epoch ms、最終段階後は `null`                                                           |
| `evaluateMatchCandidate(first, second, options)`                     | 2 `MatchmakingSearchTicket`、`now` と任意 Policy | 成立可能なら `MatchmakingCandidateEvaluation`、Pool/リージョン/幅外などは `null`                   |
| `selectMatchCandidates(tickets, options)`                            | Ticket 配列、`now`、任意上限                     | 待機順の先頭 `maxTicketsPerSearch` 件から品質順に選択。入力のチケット ID 重複は `TypeError`        |
| `findBestMatchCandidate(tickets, options)`                           | Ticket 配列、検索オプション                      | 最良の候補評価または `null`                                                                        |
| `compareMatchCandidateQuality(left, right)`                          | 2 `MatchmakingCandidateQuality`                  | 品質順の比較数値                                                                                   |
| `evaluateMatchmakingCandidate` / `findBestMatchmakingCandidate`      | 上記関数の別名                                   | 同じ引数・戻り値                                                                                   |

検索 Policy の既定は `DEFAULT_MATCHMAKING_SEARCH_WIDTH_STAGES`（`0 → 75`、
`20_000 → 150`、`60_000 → 400`）、`DEFAULT_MATCHMAKING_MAX_TICKETS_PER_SEARCH`
（256）、`DEFAULT_MATCHMAKING_MAX_CANDIDATES_PER_SEARCH`（8192）、
`DEFAULT_MATCHMAKING_MAX_MATCHES_PER_SEARCH`（32）です。

チケットは参加者集合を 1 単位として扱います（ADR-0005）。`MatchmakingSearchTicket`
の `players`（`MatchmakingSearchTicketPlayer` の配列。省略時は `player` と
`rating` からなる 1 人構成）を指定すると N 人チケットになり、レート参照値は
キュー投入時にスナップショットした構成員レートの算術平均です。検索幅の段階拡大は
この平均値へ適用され、成立には両チケットの構成人員が一致し、かつ Pool の
`teamSize` と一致することが求められます。同一構成員を含むチケット同士や
リージョン・Pool が異なるチケット同士は成立しません。品質比較は
平均レート差 → 入力方式の一致 → チケット内最大構成員偏差
（`maxMemberDeviation`）→ 待機時間 → 候補 ID の順です。1 人チケットでは
`players` を省略でき、既定の Pool 設定（`teamSize: 1`）のもとで v0.1.0 と同じ
挙動を保ちます。

### ELO

| API                          | 引数                                                 | 戻り値                                                                        |
| ---------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------- |
| `elo(options?)`              | `initialRating?`（既定 1500）、`kFactor?`（既定 24） | `EloEngine`。`initialRating`、`kFactor`、`calculate()` を持つ凍結オブジェクト |
| `EloEngine.calculate(input)` | `ratingA`、`ratingB`、A 側 `result`（`0`/`0.5`/`1`） | `EloCalculation`。期待勝率、未丸め差分、整数差分、更新前後値、両側スコア      |

`DEFAULT_ELO_INITIAL_RATING` と `DEFAULT_ELO_K_FACTOR` はそれぞれ `1500` と `24`
です。レーティング入力は 0 以上の有限数、K 係数は正の有限数でなければなりません。

### Glicko-2

| API                              | 引数                                                                                                                                                     | 戻り値                                                                                                                                 |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `glicko2(options?)`              | `initialRating?`（既定 1500）、`initialRatingDeviation?`（既定 350）、`tau?`（既定 0.5）、`volatility?`（既定 0.06）                                     | `Glicko2Engine`。`initialRating`、`initialRatingDeviation`、`tau`、`volatility`、`calculate()` を持つ凍結オブジェクト                  |
| `Glicko2Engine.calculate(input)` | `ratingA`、`ratingB`、A 側 `result`、省略可能な `deviationA` / `deviationB`（既定は初期 RD）と `volatilityA` / `volatilityB`（既定は初期ボラティリティ） | `Glicko2Calculation`。期待勝率、未丸め差分、整数差分、更新前後レート、試合前 RD・ボラティリティ、更新後 RD・ボラティリティ、両側スコア |

連戦では前回結果の `updatedRating*` / `updatedDeviation*` / `updatedVolatility*` を次の入力へ渡します。

`DEFAULT_GLICKO2_INITIAL_RATING`（1500）、`DEFAULT_GLICKO2_INITIAL_RATING_DEVIATION`（350）、`DEFAULT_GLICKO2_TAU`（0.5）、`DEFAULT_GLICKO2_VOLATILITY`（0.06）が既定値として公開されます。RD 入力は 0 以上の有限数、`tau`・`volatility`・初期 RD は正の有限数でなければなりません。ELO と異なり `deltaA + deltaB` は 0 になるとは限りません（ADR-0006）。

`RoomSummary` は公開ルーム一覧の共通型です。SDK は旧形式の一覧も読めるように追加項目を任意として扱います。`gameId` と `seasonId` は一覧の検索条件ではなく、SDK では非推奨です。`joinParty` は再送時に同一の `requestId` を指定できます。

### JSON 通信プロトコル

`isJsonValue(value)` は保存・送信可能な JSON 値を検証します。通常のデータとしての `toJSON` キーは保持し、関数やアクセサ、循環参照は拒否します。

`PROTOCOL_VERSION` は `1` です。`ClientCommandEnvelope` は
`protocolVersion`、`kind: "command"`、`requestId`、`command`、`payload`、成功応答は
`requestId` と `payload`、失敗応答は `requestId` と `error`、イベントは `event`、
`revision`、`payload` を持ちます。

| API                                                  | 引数                           | 戻り値                                        |
| ---------------------------------------------------- | ------------------------------ | --------------------------------------------- |
| `isDuplicateRequest(first, second)`                  | 2 コマンドの `requestId`       | 同じ ID なら `true`                           |
| `classifyEventRevision(lastRevision, eventRevision)` | 受信済み版とイベント版         | `next` / `duplicate` / `gap` / `out_of_order` |
| `validateProtocolMessage(input, options?)`           | 未知値、任意 `knownEventTypes` | `ProtocolResult<ProtocolMessage>`             |
| `decodeProtocolMessage(encoded, options?)`           | JSON 文字列、任意検証          | `ProtocolResult<ProtocolMessage>`             |
| `decodeClientCommand(encoded)`                       | JSON 文字列                    | `ProtocolResult<ClientCommandEnvelope>`       |
| `decodeServerMessage(encoded, options?)`             | JSON 文字列、任意検証          | `ProtocolResult<ServerMessage>`               |
| `encodeProtocolMessage(message, options?)`           | Protocol Message、任意検証     | `ProtocolResult<string>`                      |
| `isFlareLobbyErrorCode(value)`                       | 未知値                         | 安定エラーコードかどうか                      |

`ProtocolResult<T>` は `{ ok: true, value }` または `{ ok: false, error:
FlareLobbyError }` です。`FlareLobbyError` の constructor は
`(code, options?: { message?: string; requestId?: string; httpStatus?: number;
retryAfterSeconds?: number })`、公開プロパティは
`code`、`requestId`、`message`、`httpStatus?`、`retryAfterSeconds?`、
`toJSON()` は安全な `{ code, message }`、
`FlareLobbyError.fromPayload(payload, requestId?)` は通信エラーから公開例外を作ります。
`httpStatus` と `retryAfterSeconds` は HTTP 失敗時のみ設定され、`toJSON()` と
通信 Envelope の wire 形式には含まれません。WebSocket エラーには付けません。

## `@flarelobby/client`

### Client 本体

| API                                                   | 引数                                                                                                                                                       | 戻り値                                       |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `createFlareLobbyClient<TApp>(options)`               | `endpoint`、`getAccessToken`、任意 `fetch`/WebSocket 差し替え、`requestIdFactory`、再接続設定、`requestTimeoutMs`/`connectionTimeoutMs`/`commandTimeoutMs` | `FlareLobbyClient<TApp>`                     |
| `client.request<T>(path, options?)`                   | HTTP path、method、JSON `body`、headers、`signal`、`idempotent`、`requestId`、`timeoutMs`                                                                  | `Promise<T>`                                 |
| `client.connect(path, options?)` / `connectWebSocket` | WebSocket path、`signal`、protocols、`knownEventTypes`、`lastRevision`、`timeoutMs`                                                                        | `Promise<FlareLobbyWebSocketConnection>`     |
| `client.createCustomRoom(options?)`                   | `name/title`、visibility/listing、joinMethod/joinMode、人数、password、settings、signal、reconnect                                                         | `Promise<HostRoom<TApp>>`                    |
| `client.joinCustomRoom(code)`                         | 招待コードの文字列。公開ルームの ID は `{ roomId }` で渡す                                                                                                 | `Promise<PlayerRoom<TApp>>`                  |
| `client.joinCustomRoom(options)`                      | `roomId` または `invitationCode/code`、role、password、signal、reconnect                                                                                   | `Promise<PlayerRoom \| SpectatorRoom>`       |
| `client.listCustomRooms(query?)`                      | Pool/Room 条件、available、limit、cursor、signal                                                                                                           | `Promise<CustomRoomListPage>`                |
| `client.joinMatchmaking(pool, options?)`              | Pool ID/Pool、rating、region、inputMethod、検索属性、期限、signal、reconnect                                                                               | `Promise<MatchmakingTicket>`                 |
| `client.findMatch(pool, options?)`                    | `joinMatchmaking` と同じ                                                                                                                                   | `Promise<PlayerRoom<TApp>>`                  |
| `client.getRating(pool, options?)`                    | Pool ID/Pool、signal                                                                                                                                       | `Promise<Rating>`                            |
| `client.dispose()` / `destroy()`                      | なし                                                                                                                                                       | `void`。接続と購読を解放し以後は `CANCELLED` |

`client.dispose()` と `destroy()` はマッチング Ticket の待機・接続・購読・再接続タイマーも
ローカルで解放します。サーバー上の Ticket の取消要求は送信しません。
サーバー上の Ticket も取り消す場合は終了の前に既存の `ticket.cancel()` を呼び出し、
利用者へ渡された対戦 Room は変更しない契約に注意してください。

`ClientRequestOptions` は `method?`、`headers?`、JSON `body?`、`signal?`、
`idempotent?`、`requestId?`、`timeoutMs?`、`ClientWebSocketOptions` は `signal?`、protocols、
`knownEventTypes?`、`lastRevision?`、`timeoutMs?`、`ClientCommandOptions` は `signal?`、`requestId?`、
`timeoutMs?` です。操作の `timeoutMs` が `undefined` のときは Client の既定値
（`requestTimeoutMs`/`connectionTimeoutMs`/`commandTimeoutMs`）を継承し、`null` は
明示的な無期限です。正の有限数（上限 2,147,483,647）のみ有効で、それ以外は
`INVALID_PAYLOAD` です。期限切れは `TIMEOUT`（`requestId` がある場合は保持）で、
自動再送しません。処理結果が不明なら同じ `requestId` で確認します。
`FlareLobbyWebSocketConnection` は `closed`、`send(command, payload, options?)`
（`Promise<T>`）、`onEvent()`、`onClose()`、`close()` を提供します。
同じ接続で応答待ちの `requestId` を再度指定すると、後の `send()` だけが `CONFLICT` で失敗します。

HTTP の非成功応答は本文が JSON・非 JSON・空・不正のいずれでも
`FlareLobbyError` へ `httpStatus` を保持し、有効な `Retry-After` があれば
`retryAfterSeconds` も保持します（`429` に限らず `503` などでも保持）。
`code` の意味は変えず、レート制限の `CONFLICT` を新しいコードへ変更しません。
本文に有効な `code` と安全な `message` があればその `code` を保持し、本文に
有効なエラーがないときだけ `400`/`422` → `INVALID_PAYLOAD`、`401` →
`UNAUTHENTICATED`、`403` → `FORBIDDEN`、`409` → `CONFLICT`、その他 →
`CONNECTION_FAILED` へ変換します。
`Retry-After` は前後空白除去後に非負の整数秒または有効な HTTP 日時として解釈し、
日時は `max(0, ceil((retryAt - now) / 1000))` で秒数化します。負数・小数・
非数値・不正日時・極端に大きい値・欠落は `retryAfterSeconds` 未設定です。
ネットワーク失敗など HTTP 応答前の失敗には `httpStatus` を付けません。
`httpStatus` と `retryAfterSeconds` は `toJSON()` と通信 Envelope の wire 形式には
含まれず、WebSocket エラーには付けません。
自動リトライや認証更新は行いません。別オリジンでは CORS の
`Access-Control-Expose-Headers: Retry-After` によりブラウザから読み取れます。
401/403/満員/429/TIMEOUT の表示分け、pending 中の抑止、失敗後の戻し方は
[Client SDK](./client.md#エラー表示レシピ) のレシピに従い、
`code` で分岐します。`TIMEOUT` は `requestId` がある場合は保持し、新しい
`requestId` で勝手に再送せず同じ `requestId` で確認します。

### Room ハンドル

| 型/メソッド                                      | 引数                                            | 戻り値・権限                                                 |
| ------------------------------------------------ | ----------------------------------------------- | ------------------------------------------------------------ |
| `RoomSubscriptionApi.connectionStatus`           | なし                                            | `connecting` / `connected` / `reconnecting` / `disconnected` |
| `subscribe(listener)`                            | `(snapshot: RoomSnapshot) => void`              | 解除関数                                                     |
| `on(eventName, listener)`                        | Protocol event と listener                      | 解除関数                                                     |
| `onMessage(messageName, listener)`               | 型付きゲームメッセージと listener               | 解除関数                                                     |
| `onStatusChange(listener)`                       | 接続状態 listener                               | 解除関数                                                     |
| `PlayerRoom.setReady(ready, options?)`           | boolean、request/signal                         | `Promise<RoomSnapshot>`                                      |
| `PlayerRoom.selectTeam(teamId, options?)`        | Team ID または `null`                           | `Promise<RoomSnapshot>`                                      |
| `PlayerRoom.send(name, payload, options?)`       | 型付きメッセージ                                | `Promise<void>`                                              |
| `PlayerRoom.leave(options?)`                     | request/signal                                  | `Promise<RoomSnapshot>`                                      |
| `HostRoom.updateSettings(settings, options?)`    | App 設定、request/signal                        | `Promise<RoomSnapshot>`。ホストのみ                          |
| `HostRoom.transferHost(participantId, options?)` | 移譲先                                          | `Promise<RoomSnapshot>`。ホストのみ                          |
| `HostRoom.kick(target, options?)`                | participant/player ID または reason 付き target | `Promise<RoomSnapshot>`。ホストのみ                          |
| `HostRoom.startMatch(options?)`                  | 任意 `at`、request/signal                       | `Promise<RoomSnapshot>`。開始条件を検証                      |
| `HostRoom.close(options?)`                       | 任意 `at`、request/signal                       | `Promise<RoomSnapshot>`。`finished` へ遷移                   |
| `SpectatorRoom.leave(options?)`                  | request/signal                                  | `Promise<RoomSnapshot>`。プレイヤー操作は持たない            |

`startMatch` と `close` を同じ `requestId` で再送する場合、`at` は初回と同じ値を指定するか、初回・再送とも省略します。省略時は初回の実行時刻を含む結果が返ります。

`RoomReconnectOptions` は `maxAttempts?`、`baseDelayMs?`、`maxDelayMs?`、`jitterRatio?`
です。`RoomGameMessage` は `name`、型付き `payload`、任意 `sender`（participantId/role）、
`revision` を持ちます。Room のエイリアス `RoomOperationOptions`、
`RoomStateOperationOptions`、`RoomKickTarget` も同じ契約で利用できます。

### マッチング Ticket

`client.getMatchmakingTicket(poolId, ticketId, options?)` は作成時の構成員が既存の `MatchmakingTicket` を取得・購読する API です。キャンセルできるのは作成者だけです。

`MatchmakingJoinOptions` は `requestId?`、`partyId?`、`rating?`（非推奨。Gateway はサーバー値を採用）、
`region?`、`inputMethod?/inputMode?`、`searchAttributes?`、`expiresAt?`、`ttlMs?`、
`signal?`、`reconnect?` です。

| API                                                         | 引数                           | 戻り値                                                                         |
| ----------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------ |
| `ticket.snapshot` / `ticket.ticket`                         | なし                           | サーバーの `MatchmakingTicketSnapshot`                                         |
| `ticket.status` / `state` / `waitingTimeMs` / `searchWidth` | なし                           | Snapshot 由来の読み取り専用ショートカット                                      |
| `ticket.on("progress", listener)`                           | `MatchmakingProgress` listener | 解除関数                                                                       |
| `ticket.onStatusChange(listener)`                           | 接続状態 listener              | 解除関数                                                                       |
| `ticket.refresh(options?)`                                  | signal                         | `Promise<MatchmakingTicketSnapshot>`                                           |
| `ticket.cancel(options?)`                                   | `requestId?`、signal           | `Promise<MatchmakingTicketSnapshot>`                                           |
| `ticket.dispose()` / `ticket.disposed`                      | なし                           | ローカルの購読を破棄（`void`） / 破棄済みか（`boolean`）。サーバーの待機は継続 |
| `ticket.waitForMatch(options?)`                             | signal                         | `Promise<PlayerRoom<TApp>>`。成立まで待つ                                      |

`MatchmakingProgress` は `ticket`、`waitingCount`、`activeCount`、`waitingTimeMs`、
`searchWidth/searchRange`、`sequence`、`occurredAt` を持ちます。イベント名は現在
`progress`、接続状態は Room と同じ 4 値です。

## `@flarelobby/cloudflare`

### Gateway 設定

`defineFlareLobby<TApp>(configuration)` は入力を検証した `DefinedFlareLobby` を返し、
`createGatewayWorker<TEnv>()` で Wrangler 生成の `Env` に対応する Worker を作ります。
`createGatewayWorker(configuration)` は同じ Worker を直接作る関数です。

| 設定                                                                                    | 必須項目・既定値                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `customRooms`                                                                           | `maxPlayers`、`defaultSettings`。任意 `teams`（`readonly Team[]`、既定はチームなし）、`maxSpectators`（既定 0）、`finishedRoomRetentionMs`（既定 24 時間）、`joinTokenTtlMs`（既定 10 分・custom-room のみ）、`resumeTokenTtlMs`（既定 30 分）、`disconnectGracePeriodMs`（既定 30 秒）、`eventHistoryLimit`（既定 128 件）、`processedCommandRetentionMs`（既定 10 分） |
| `matchmakingPools`                                                                      | `id`、`gameId`、`seasonId`、`mode`、`region`。任意 `maxPartySize`（既定 1）、`teamSize`（既定 1）、`searchPolicy`（`stages`・`maxRatingDifference`・検索件数上限）、`matchRoom`（`settings`・`metadata`・`teamIds`・定員・開始条件・試行上限）、`rating`（`algorithm`・`initialRating`・`kFactor`・`initialRatingDeviation`・`tau`・`volatility`）                       |
| `authenticate`                                                                          | `Request → Principal/null/Promise`。失敗・不正値は未認証                                                                                                                                                                                                                                                                                                                 |
| `authorization`                                                                         | `authorizeHostOperation`、`authorizeJoin`、`authorizeSpectate`、`authorizeMatchResult`。未設定/false/例外は拒否                                                                                                                                                                                                                                                          |
| `inputLimits`                                                                           | `maxHttpRequestBytes`、`maxWebSocketMessageBytes`、`maxMessagesPerMinute`、`maxRoomCreationsPerMinute`（いずれも必須の正整数、既定値なし）                                                                                                                                                                                                                               |
| `cors`                                                                                  | 任意 `allowedOrigins`。正規の http/https Origin 文字列の配列。未設定時は同一オリジン向け挙動を維持                                                                                                                                                                                                                                                                       |
| `observability`                                                                         | 任意 `logSampleRate`、`analyticsSampleRate`。既定は 1                                                                                                                                                                                                                                                                                                                    |
| `gatewayOptions`                                                                        | `createGatewayWorker(configuration, options?)` の任意 `onUnhandledRequest`（`/`・`/v1/*` 以外と FlareLobby 経路の 404 を既存 Worker へ委譲。詳細は [Cloudflare 設定](./cloudflare-configuration.md)）                                                                                                                                                                    |
| 必須 Binding は `FLARE_LOBBY_ROOMS`、`FLARE_LOBBY_MATCH_POOLS`、                        |
| `FLARE_LOBBY_PARTIES`、`FLARE_LOBBY_PARTY_MEMBERSHIPS`、                                |
| `FLARE_LOBBY_RATE_LIMITS`、`FLARE_LOBBY_DB`、`FLARE_LOBBY_TOKEN_SECRET` です。          |
| `FLARE_LOBBY_ANALYTICS` は任意です。設定不備は `FlareLobbyConfigurationError` と        |
| `FLARE_LOBBY_CONFIGURATION_ERROR_CODES`（`D1_BINDING_MISSING`、                         |
| `ROOM_DURABLE_OBJECT_BINDING_MISSING`、`MATCH_POOL_DURABLE_OBJECT_BINDING_MISSING`、    |
| `PARTY_DURABLE_OBJECT_BINDING_MISSING`、                                                |
| `PARTY_MEMBERSHIP_DURABLE_OBJECT_BINDING_MISSING`、                                     |
| `RATE_LIMIT_DURABLE_OBJECT_BINDING_MISSING`、`TOKEN_SECRET_MISSING`、                   |
| `INVALID_CUSTOM_ROOM_CONFIGURATION`、`INVALID_MATCHMAKING_POOL`、                       |
| `INVALID_INPUT_LIMITS`、`INVALID_AUTHENTICATION_HOOK`、`INVALID_CORS_CONFIGURATION`、   |
| `INVALID_OBSERVABILITY_CONFIGURATION`）で判定します。必須 Binding は `undefined`/`null` |
| を不備とし、Secret は `undefined`/`null`・非文字列・空文字・空白だけを不備として        |
| `TOKEN_SECRET_MISSING` で報告します。値の強制変換や `trim` した値の署名利用はしません。 |
| エラー本文とログには Secret や Binding 実体を出力しません。                             |

別オリジンのブラウザから利用する場合は `cors: { allowedOrigins: ["https://game.example"] }`
を指定します。許可 Origin は完全一致で照合し、パス・query・fragment・userinfo・
wildcard・文字列 `null` は `INVALID_CORS_CONFIGURATION` で拒否します。有効な
CORS プリフライトは認証と DO/D1 アクセスより先に `204` で応答し、許可 Origin の
通常応答（成功・`401`/`403`/`429`/`500` を含む）には `Access-Control-Allow-Origin` と
`Vary: Origin`、`Access-Control-Expose-Headers: Retry-After` を付けます。
CORS はサーバー側認可の代替ではありません。認可は `authorization` Hook で行います。

### Gateway HTTP/WebSocket API

| Method / Path                                                                     | 認証                             | 入力                                                                                        | 成功結果                         |
| --------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------- |
| `GET /`                                                                           | 不要                             | なし                                                                                        | `{ status: "ready" }`            |
| `GET /v1/custom-rooms`                                                            | 不要                             | `mode`、`region`、`state/status`、`available`、`availableSlots`、`limit/pageSize`、`cursor` | `{ rooms, nextCursor }`          |
| `POST /v1/custom-rooms`                                                           | 必須                             | `CustomRoomCreationInput`                                                                   | `201 + CustomRoomCreationResult` |
| `POST /v1/custom-rooms/join` または `/{roomId-or-code}/join`                      | 必須                             | `roomId`/`invitationCode`、role、password、requestId                                        | `CustomRoomJoinResult`           |
| `POST /v1/custom-rooms/leave` または `/{roomId}/leave`                            | 必須                             | roomId、joinToken/token、participantId、role、requestId                                     | `CustomRoomLeaveResult`          |
| `GET /v1/custom-rooms/{roomId}/ws`                                                | WebSocket subprotocol            | `flarelobby.v1` と auth subprotocol                                                         | `room.snapshot` と後続イベント   |
| `POST /v1/matchmaking/pools/{poolId}/tickets`                                     | 必須（partyId 指定時はリーダー） | rating、region、inputMethod、検索属性、期限、`partyId?`、requestId                          | `201 + { ticket }`               |
| `GET /v1/matchmaking/pools/{poolId}/tickets/{ticketId}`                           | 所有者                           | なし                                                                                        | `{ ticket }`                     |
| `POST` または `DELETE /v1/.../tickets/{ticketId}/cancel`                          | 所有者                           | requestId（POST）                                                                           | `{ ticket }`                     |
| `GET /v1/.../tickets/{ticketId}/events`                                           | 所有者                           | `afterSequence?`                                                                            | `{ events }`                     |
| `GET /v1/.../tickets/{ticketId}/events/ws`                                        | Ticket 所有者                    | WebSocket                                                                                   | `matchmaking.ticket` イベント    |
| `GET /v1/.../tickets/{ticketId}/connection`                                       | 所有者、matched のみ             | なし                                                                                        | `{ ticket, connection }`         |
| `GET /v1/matchmaking/pools/{poolId}/rating`                                       | 必須                             | なし                                                                                        | `{ rating }`                     |
| `POST /v1/matchmaking/pools/{poolId}/matches/{matchId}/result`（別名 `/results`） | 認可 Hook                        | `resultId`、A 側 `result`。参加者はサーバー側で復元                                         | `{ match, applied }`             |
| `POST /v1/parties`                                                                | 必須                             | `requestId`、`maxPartySize?`                                                                | `201 + { party }`                |
| `GET /v1/parties/{partyId}`                                                       | メンバー                         | なし                                                                                        | `{ party }`                      |
| `POST /v1/parties/{partyId}/invites`                                              | リーダー                         | `requestId`、`playerId`、`ttlMs?`                                                           | `{ invite }`                     |
| `POST /v1/parties/{partyId}/members`                                              | 招待された主体                   | `requestId`、`token`                                                                        | `{ party }`                      |
| `POST /v1/parties/{partyId}/leave`                                                | メンバー                         | `requestId?`                                                                                | `{ dissolved }`                  |
| `POST /v1/parties/{partyId}/transfer-leadership`                                  | リーダー                         | `requestId`、`playerId`                                                                     | `{ party }`                      |
| `POST /v1/parties/{partyId}/dissolve`                                             | リーダー                         | `requestId?`                                                                                | `{ party }`                      |
| `GET /v1/parties/{partyId}/events` と `/events/ws`                                | メンバー                         | `after?`、WebSocket                                                                         | Party Event 配列                 |

エンドポイントの `poolId`、`roomId`、`ticketId`、`matchId` は URL エンコードします。
一覧は D1 の投影で一時的に古くなるため、参加の定員・状態は Room Durable Object が
再判定します。WebSocket の token は URL や Query へ入れません。
`GET /` の `{ status: "ready" }` は必須設定検証の結果であり、DB 疎通・Migration 適用済み・
外部認証サービスの正常性の保証ではありません。必須 Binding・Secret の不備がある場合は
認証不要の `GET /` を含む全要求の処理開始前に `500` と対応する設定エラーを返します。
`GET /health` はローカルデモ独自のエンドポイントであり、標準 Gateway には
追加しません。今回新たな health API は作りません。

### カスタムルーム関数・型

| API                                                                   | 引数                                         | 戻り値                                              |
| --------------------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------- |
| `createCustomRoom(request, env, configuration, authenticatedRequest)` | Gateway 内部の Request/Binding/設定/認証結果 | `Promise<ProtocolResult<CustomRoomCreationResult>>` |
| `joinCustomRoom(...)`                                                 | 同上                                         | `Promise<ProtocolResult<CustomRoomJoinResult>>`     |
| `leaveCustomRoom(...)`                                                | 同上                                         | `Promise<ProtocolResult<CustomRoomLeaveResult>>`    |
| `listCustomRooms(request, env, configuration)`                        | 公開一覧 Request/Binding/設定                | `Promise<ProtocolResult<CustomRoomListResult>>`     |

`CustomRoomCreationInput` は `requestId?`、`name/title?`、`visibility/listing?`、
`joinMethod/joinMode?`、`maxPlayers?`、`maxSpectators?`、`password?`、`settings?`。
作成結果は `roomId`、`participantId?`、`role?`、`joinMethod`、`invitationCode`、
`joinToken`、`websocketUrl`、`snapshot`。参加結果は `roomId`、`participantId`、
`role`、`joinToken`、`websocketUrl`、`snapshot`。退出結果は `roomId`、
`participantId`、`role`、`snapshot` です。

### Match Pool Durable Object

キー生成関数は `createMatchmakingPoolKey(pool)`（別名
`getMatchmakingPoolKey`、`createMatchPoolKey`、`getMatchPoolName`）、
`createMatchmakingMatchId(candidateId)`、`createMatchmakingRoomId(matchId)` です。
`MATCHMAKING_POOL_KEY_SEPARATOR` は `":"`、既定 TTL は 90 秒、成立再試行は初回 1 秒、
上限 60 秒、最大 8 回、チームは `["blue", "red"]` です。

| メソッド                                                         | 引数                                                 | 戻り値                                         |
| ---------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------- |
| `initialize` / `initializePool`                                  | Pool または `MatchPoolInitializationOptions`         | `Promise<MatchmakingPool>`                     |
| `getPool` / `getSearchPolicy` / `getSnapshot`                    | なし                                                 | Pool、正規化 Policy、または Snapshot/null      |
| `configureSearchPolicy` / `configureMatchmakingSearch`           | Search Policy                                        | 正規化 Policy                                  |
| `searchCandidates` / `findCandidates`                            | `now?`、観測情報                                     | 状態を変えない `MatchmakingSearchResult`       |
| `searchAndReserveCandidates` / `findAndReserveCandidates`        | 同上                                                 | 候補を `reserved` へ進めた Search Result       |
| `getMatchIntent`                                                 | matchId/candidateId または object                    | 成立意図/null                                  |
| `processPendingMatches` / `settleMatches` / `processMatchmaking` | `now?`、`maxMatches?`、観測                          | 成立意図配列                                   |
| `pruneHistory`                                                   | 終端時刻の上限（Unix ミリ秒、未満）                  | 削除枚数（最大 64、運用用 RPC）                |
| `createTicket` / `createMatchmakingTicket`                       | 主体、requestId、rating、任意 Pool/region/input/期限 | `MatchmakingTicketRecord`                      |
| `getTicket` / `getMatchmakingTicket`                             | ticketId または `{ ticketId }`                       | Record/null                                    |
| `getTicketForPrincipal` / `getActiveTicket`                      | Gateway Principal                                    | 構成員の有効 Ticket/null（取消はリーダーのみ） |
| `cancelTicket` / `cancelMatchmakingTicket`                       | 主体、ticketId、requestId/payload                    | Cancelled または既存終端 Record                |
| `reserveCandidate` / `reserveTickets` / `reserveTicket`          | Candidate                                            | 2 Record または先頭 1 Record                   |
| `matchCandidate` / `matchTickets`                                | 成立結果                                             | 2 つの matched Record                          |
| `expireTicket` / `expireDueTickets`                              | ticketId/任意 now、または now                        | 期限切れ Record/配列                           |
| `getNextAlarm`                                                   | なし                                                 | epoch ms/null                                  |
| `getTicketEvents` / `listTicketEvents`                           | 主体、ticketId、`afterSequence?`                     | Ticket Event 配列                              |

`MatchmakingTicketRecord` は core の状態別 Ticket に、`region`、`inputMethod`、
`searchAttributes`、`expiresAt`、`expiresAtMs` を加えた型です。パーティーチケットは
構成員ごとの `MatchmakingTicketMember` 配列と `party`（`partyId` と投入時
`revision`）を持ちます。`MatchmakingMatchIntent`
は `pending`、`initializing`、`matched`、`failed` と試行回数・結果・エラーコードを
持ちます。Durable Object の `fetch`、`webSocketMessage`、`alarm` は低レベルの
イベント入口です。
Gateway は Match Pool Durable Object へ `MatchPoolGatewayStub` 契約で転送し、
`createTicket` では `searchAttributes`、`expiresAt`、`ttlMs` も引き渡します。

### Party Durable Object

パーティーの正本は `PartyDurableObject`（1 パーティー = 1 DO）であり、所属の
不変条件は主体ごとの `PartyMembershipDurableObject` が検査します。既定定員は
`DEFAULT_PARTY_MAX_SIZE`（5 人）、招待 TTL は `DEFAULT_PARTY_INVITE_TTL_MS`（10 分）、
無活動掃除は `DEFAULT_PARTY_IDLE_TTL_MS`（24 時間）です。Gateway の入口は `handlePartyRequest`、
WebSocket 判定は `getPartyWebSocketRoute` と `upgradePartyEventsWebSocket` です。
イベントは直近 128 件を保持し、購読位置が古い場合は最新 Snapshot 付きの 1 件だけを返します。
作成以外の操作の再送保証は 24 時間です。詳細は [Party ガイド](./party-guide.md#イベント) を参照してください。

| メソッド                              | 引数                                        | 戻り値                                    |
| ------------------------------------- | ------------------------------------------- | ----------------------------------------- |
| `createParty`                         | 主体、`requestId`、`maxPartySize?`          | `PartySnapshot`。作成者がリーダー         |
| `inviteMember`                        | リーダー、`requestId`、`playerId`、`ttlMs?` | `PartyInvite`。期限内未使用は再利用       |
| `acceptInvite`                        | 招待された主体、`requestId`、`token`        | `PartySnapshot`                           |
| `leaveParty`                          | 主体、`requestId?`                          | Snapshot/null。2 未満で自動解散           |
| `transferLeadership`                  | リーダー、`requestId`、`playerId`           | `PartySnapshot`                           |
| `dissolveParty`                       | リーダー、`requestId?`                      | 解散後 Snapshot。待機チケットをキャンセル |
| `getSnapshot` / `getEvents`           | Gateway Principal、`afterSequence?`         | Snapshot/Event 配列                       |
| `beginQueueTicket` / `endQueueTicket` | Match Pool からの凍結要求                   | `PartyQueueStartResult` / void            |

型は `PartyMember`、`PartyMemberRole`、`PartyInvite`、`PartyEvent`、
`PartyCreationOptions`、`PartyInviteOptions`、`PartyInviteAcceptanceOptions`、
`PartyOperationOptions`、`PartyLeadershipTransferOptions`、
`PartyQueueStartOptions`、`PartyQueueStartResult`、`PartyGatewayStub`、
`PartyEventsWebSocketRoute` です。リーダーの自発的退出では解散せず最古参メンバーへ
権限が移り、待機中の構成変更は拒否されます。

### D1 レーティング

| API                                                                                                     | 引数                                                                 | 戻り値                                 |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------- |
| `ensureRatingSchema(database)`                                                                          | D1                                                                   | `Promise<void>`。Schema を冪等に作成   |
| `getRating(database, pool, playerId, configuration?)` / `getPlayerRating`                               | D1、Pool、Player、ELO 設定                                           | `Promise<Rating>`。初回は初期値を保存  |
| `registerMatchResult(database, pool, input, configuration?, maxRetries?)`                               | D1、Pool、`resultId`、`matchId`、A/B player、A 側 result             | `Promise<MatchResultRegistration>`     |
| `recordMatchResult` / `applyMatchResult`                                                                | 上記の別名                                                           | 同じ                                   |
| `registerTeamMatchResult(database, pool, input, configuration?, maxRetries?)` / `recordTeamMatchResult` | D1、Pool、`resultId`、`matchId`、両チームの ID と構成員、A 側 result | `Promise<TeamMatchResultRegistration>` |
| `listMatchHistory(database, query)` / `getMatchHistory`                                                 | 1 対 1。Pool、任意 player、cursor、limit/pageSize（最大 100）        | `Promise<MatchHistoryPage>`            |
| `getTeamMatchHistory(database, query)`                                                                  | チーム戦。同じ検索条件で全構成員の履歴を返す                         | `Promise<TeamMatchHistoryPage>`        |

`MatchResultRegistration` は `match` と `applied` を返します。`applied: false` は同じ
結果の再送です。Gateway の公開結果 API では A/B ID を本文から採用しません。
チーム対応の試合は `TeamMatchResultRegistrationInput` を受け付け、各構成員の更新は
相手チーム平均との ELO 差分です。戻り値の `TeamRatingMatchRecord` は `teamIds` と
`TeamRatingMatchParticipant` 配列を持ちます。

### Security / token

| API                                                                                    | 引数                                                   | 戻り値                                               |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------- |
| `normalizePrincipal(value)`                                                            | Hook 戻り値                                            | 正規化 `Principal` または null                       |
| `authenticateRequest(request, authenticate)`                                           | Request、認証 Hook                                     | `Promise<Principal                                   | null>` |
| `authenticateGatewayRequest(request, authenticate, tokenSecret, now?)`                 | Request/Hook/Secret/時刻                               | `ProtocolResult<AuthenticatedGatewayRequest>`        |
| `authorizeGatewayOperation(request, authorization, target)`                            | 認証結果、Hook、操作対象                               | `Promise<ProtocolResult<void>>`                      |
| `readValidatedJsonBody(request, maxBytes, validator)`                                  | Request、byte 上限、type guard                         | `Promise<ProtocolResult<T>>`                         |
| `validateQuery(request, validator)`                                                    | Request、type guard                                    | `ProtocolResult<T>`                                  |
| `validateWebSocketCommand(message, maxBytes, validator?)`                              | string/ArrayBuffer、上限、任意 validator               | `ProtocolResult<ClientCommandEnvelope>`              |
| `readWebSocketJoinToken(request)`                                                      | Upgrade Request                                        | token の `ProtocolResult<string>`                    |
| `issueJoinToken` / `issueResumeToken`                                                  | Secret、主体、roomId、role、participant、期限          | `Promise<ProtocolResult<string>>`                    |
| `verifyJoinToken` / `verifyResumeToken`                                                | Secret、token、主体、roomId、任意 role/participant/now | `Promise<ProtocolResult<FlareLobbyRoomTokenClaims>>` |
| `verifyWebSocketJoinToken` / `verifyWebSocketResumeToken` / `verifyWebSocketRoomToken` | Secret、token、Room/role 条件                          | 同上                                                 |
| `createGatewayPrincipalEnvelope`                                                       | Secret、Principal、now?                                | `Promise<ProtocolResult<GatewayPrincipalEnvelope>>`  |
| `verifyGatewayPrincipalEnvelope`                                                       | Secret、内部 envelope、now?                            | `Promise<Principal                                   | null>` |
| `createErrorResponse(error)`                                                           | `FlareLobbyError`                                      | 安全な HTTP Response                                 |

`FLARE_LOBBY_WEBSOCKET_PROTOCOL` は `flarelobby.v1`、認証 subprotocol の接頭辞は
`flarelobby.auth.`、Rate Limit の Scope は `websocket_message` と `room_creation`
です。認証 Hook の結果、token の claims、`GatewayPrincipalEnvelope`、認可 Hook の
型は Export 一覧に含まれます。

### Observability

`createObservabilityContext(request?, options?)` は相関 ID、要求 ID、ログ/Analytics
の sampled 状態を作ります。`withObservabilityRequestId`、`attachObservabilityHeaders`、
`readObservabilityContext`、`createObservabilitySink(analytics, configuration?, logger?)`、
`observeOperation`、`observeHttpOperation`、`recordQualityMetric`、
`getObservabilityOperationName`、`getObservabilityErrorCode` が公開関数です。

設定は `logSampleRate?` と `analyticsSampleRate?`（0〜1）です。安全なログレコードは
`schemaVersion`、`event`、時刻、level、correlation/request ID、operation、duration、
result、任意の errorCode/stage/低カーディナリティ attributes を持ちます。token、
主体/プレイヤー ID、Room ID、本文、ゲーム Payload、スタックトレースは渡しません。
メトリクス名は `match_wait_time_ms`、`match_rating_difference`、`match_search_width`、
`match_cancelled`、`match_succeeded`、`match_outcome` です。

### Durable Object の公開 RPC

`RoomDurableObject` は `initialize`、`getSnapshot/getRoomSnapshot`、`join/joinParticipant`、
`leave/leaveParticipant`、`disconnect`、`setReady`、`selectTeam`、`updateSettings`、
`transferHost`、`kick`、`startMatch`、`close/closeRoom`、`transition/transitionState`、
`scheduleOperation/scheduleDeadline`、`cancelScheduledOperation`、
`listScheduledOperations`、`getNextAlarm`、`recordProcessedCommand`、
`getProcessedCommand`、`resolveGatewayPrincipal` を提供します。各操作の入力型は
`RoomInitializationOptions`、`RoomParticipantJoinOptions`、`RoomParticipantLeaveOptions`、
`RoomParticipantDisconnectOptions`、`RoomSetReadyOptions`、`RoomSelectTeamOptions`、
`RoomUpdateSettingsOptions`、`RoomTransferHostOptions`、`RoomKickOptions`、
`RoomStartMatchOptions`、`RoomCloseOptions`、`RoomStateTransitionOptions`、
`RoomScheduledOperationOptions`、`RoomProcessedCommandOptions` です。

Room の既定値は `DEFAULT_DISCONNECT_GRACE_PERIOD_MS`、`DEFAULT_EVENT_HISTORY_LIMIT`、
`DEFAULT_FINISHED_ROOM_RETENTION_MS`、`DEFAULT_PROCESSED_COMMAND_RETENTION_MS`、
`DEFAULT_RESUME_TOKEN_TTL_MS` です。`getRoomWebSocketTag`、
`getParticipantWebSocketTag`、`getPrincipalWebSocketTag`、`getRoleWebSocketTag`、
`getResumeWebSocketTag` は Hibernation WebSocket の検索タグを作ります。

`MatchPoolDurableObject` の公開メソッド、`RateLimitDurableObject` の `consume`、
`RoomDurableObject` の `fetch`/`webSocketMessage`/`webSocketClose`/`webSocketError`/
`alarm` は上記の型と同じ永続境界で動作します。直接 RPC を使う場合もクライアント
申告 ID ではなく `GatewayPrincipalEnvelope` を渡してください。

## `@flarelobby/testing`

| API                                                                            | 引数                                                                              | 戻り値                                                         |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `VirtualClock` / `createVirtualClock(initialTime?)`                            | epoch ms または Timestamp                                                         | `now`、`nowTimestamp`、`advanceBy`、`advanceTo` を持つ仮想時計 |
| `toEpochMilliseconds(value)` / `addMilliseconds(left, right)`                  | 時刻/ミリ秒                                                                       | epoch ms または Timestamp                                      |
| `SeededRandom` / `createSeededRandom(seed)`                                    | string または安全な整数                                                           | `next`、`nextInt`、`chance`。アルゴリズム `mulberry32-v1`      |
| `normalizePlayerGenerationOptions`                                             | 生成数、ID prefix、rating/joinedAt 分布、region、inputMethod                      | 正規化設定                                                     |
| `generateSimulationPlayers`                                                    | 生成設定、RandomSource                                                            | SimulationPlayer 配列                                          |
| `normalizeSimulationPlayers`                                                   | 固定 Player 配列                                                                  | 検証・順序安定化済み配列                                       |
| `normalizeNumericDistribution` / `sampleNumericDistribution`                   | fixed/uniform/normal 分布、乱数                                                   | 正規化分布/数値                                                |
| `normalizeTimestampDistribution` / `sampleTimestampDistribution`               | fixed/uniform 時刻分布、乱数                                                      | 正規化分布/epoch ms                                            |
| `simulateMatchmaking`                                                          | seed、players または playerGeneration、partySize、期間、tick、TTL、Policy、cancel | `MatchmakingSimulationResult`                                  |
| `replaySimulation(replay)`                                                     | 結果の `replay`                                                                   | 同じ結果を再実行                                               |
| `compareSearchPolicies(config, first, second)`                                 | 同じ seed の設定と 2 Policy                                                       | `SimulationPolicyComparison`。差分は second - first            |
| `serializeSimulationResult` / `summarizeSimulation` / `formatSimulationOutput` | Simulation Result                                                                 | JSON、短い日本語要約、または両方                               |

シミュレーションの状態は `not_joined`、`waiting`、`matched`、`cancelled`、`expired`、
イベントは `joined`、`cancelled`、`expired`、`matched` です。結果には replay、全
チケット、全イベント、成立候補、待機時間・レート差の分布統計が含まれます。
`partySize` を指定するとプレイヤーが ID 順に固定人数のパーティーへグループ化され、
パーティーごとに 1 枚のチケットが作られます。チケット結果の `playerIds` には全構成員が
含まれ、Pool の `teamSize` を併せて指定することでパーティーキューを検証できます。
`teamSize` と人数が異なるチケットも統計には残りますが、探索枠は消費しません。
構成員数が `maxPartySize` を超える場合は `RangeError` になります。

## エラーコード

通信・操作エラーの一覧は `packages/core/src/protocol.ts` の
`FLARE_LOBBY_ERROR_CODES` と一致します。未実装のコードは予告しません。
ブラウザでの表示分け、pending 中の重複抑止、失敗後の再試行可能状態への戻し方、
`TIMEOUT` 時の `requestId` 再送禁止、`dispose()` がサーバー Ticket を取り消さない
契約は [Client SDK](./client.md#エラー表示レシピ) のレシピを
正とします。型検査済みの分岐例は
[`docs/examples/client-api.ts`](./examples/client-api.ts) の
`describeLobbyError()`、`createRoomOnce()`、`requestWithTimeoutConfirmation()`、
`disposeAfterCancel()` を参照してください。

### 通信・操作エラー

| コード                         | 意味                                                          | 対処                                                             |
| ------------------------------ | ------------------------------------------------------------- | ---------------------------------------------------------------- |
| `CONNECTION_FAILED`            | HTTP/WebSocket/DO/D1 との一時的な通信失敗                     | 有界な再試行。処理結果が不明なら同じ requestId で確認            |
| `UNAUTHENTICATED`              | 認証がない、期限切れ、署名不正                                | token を更新して再認証。ID を本文で補わない                      |
| `FORBIDDEN`                    | 認証済みだが Room/Pool/結果登録の権限がない                   | 認可設定と対象役割を確認                                         |
| `ROOM_FULL`                    | プレイヤーまたは観戦者の枠がない                              | 一覧を信頼せず、空きができてから再参加                           |
| `ROOM_FINISHED`                | 終了済み Room への操作                                        | 新しい Room または新しい成立結果を使う                           |
| `CONFLICT`                     | 現在状態、重複、requestId の Payload、rate limit などとの競合 | Snapshot/状態を再取得。Payload を変えた requestId は再利用しない |
| `CANCELLED`                    | AbortSignal、明示取消、dispose で中止                         | 必要なら新しい要求を作る                                         |
| `TIMEOUT`                      | Client の期限内に完了しなかった。自動再送しない               | 同じ requestId で結果を確認し必要なら新しい要求を作る            |
| `INVALID_MESSAGE`              | JSON/Envelope/必須項目/サイズ/メッセージ種別が不正            | 型と Protocol v1、入力上限を確認                                 |
| `INVALID_PAYLOAD`              | JSON は読めるが業務 Payload の型・値が不正                    | API の入力型、必須条件、値域を確認                               |
| `UNSUPPORTED_PROTOCOL_VERSION` | 対応していない Protocol version                               | `PROTOCOL_VERSION` に合わせる                                    |
| `UNKNOWN_EVENT`                | `knownEventTypes` にないイベント                              | イベント登録とサーバー版を合わせる                               |

### Gateway 設定エラー

`D1_BINDING_MISSING`、`ROOM_DURABLE_OBJECT_BINDING_MISSING`、
`MATCH_POOL_DURABLE_OBJECT_BINDING_MISSING`、
`PARTY_DURABLE_OBJECT_BINDING_MISSING`、
`PARTY_MEMBERSHIP_DURABLE_OBJECT_BINDING_MISSING`、
`RATE_LIMIT_DURABLE_OBJECT_BINDING_MISSING`、`TOKEN_SECRET_MISSING`、`INVALID_CUSTOM_ROOM_CONFIGURATION`、
`INVALID_MATCHMAKING_POOL`、`INVALID_INPUT_LIMITS`、`INVALID_AUTHENTICATION_HOOK`、
`INVALID_CORS_CONFIGURATION`、`INVALID_OBSERVABILITY_CONFIGURATION` は、Worker 起動または設定正規化時に
`FlareLobbyConfigurationError` として返ります。Binding 名、値域、Hook の関数型、
CORS の正規 Origin（scheme/host/任意 port）、観測 sampling（0〜1）を確認します。

## 公開 Export の検査対象

以下は各 `src/index.ts` から公開される識別子の一覧です。API の追加・削除時に
`scripts/verify-docs.mjs` がこのページ内の名称を確認します。

### core

`JsonPrimitive`, `JsonObject`, `JsonValue`, `ReadonlyDeep`, `Timestamp`, `Revision`, `PlayerId`, `PrincipalId`, `RoomId`, `InvitationCode`, `ParticipantId`, `TeamId`, `MatchmakingPoolId`, `MatchmakingTicketId`, `MatchCandidateId`, `MatchId`, `GameId`, `SeasonId`, `MatchMode`, `Region`, `Player`, `Principal`, `Team`, `PlayerParticipant`, `Spectator`, `Participant`, `Host`, `RoomSettings`, `RoomMetadata`, `GameMessageMap`, `FlareLobbyApp`, `AnyFlareLobbyApp`, `AppRoomSettings`, `AppRoomMetadata`, `AppGameMessages`, `CustomRoom`, `MatchRoom`, `Room`, `RoomStatus`, `WaitingRoomState`, `PreparingRoomState`, `InProgressRoomState`, `FinishedRoomState`, `RoomState`, `RoomSnapshotBase`, `CustomRoomSnapshot`, `MatchRoomSnapshot`, `RoomSnapshot`, `MatchmakingPool`, `Rating`, `MatchCandidate`, `MatchResult`, `MatchmakingTicketStatus`, `MatchmakingTicketBase`, `CreatingMatchmakingTicket`, `WaitingMatchmakingTicket`, `ReservedMatchmakingTicket`, `MatchedMatchmakingTicket`, `CancelledMatchmakingTicket`, `ExpiredMatchmakingTicket`, `MatchmakingTicket`, `GameMessageName`, `GameMessagePayload`, `GameMessage`, `InferFlareLobbyApp`, `RatingResult`, `RatingCalculationInput`, `RatingCalculation`, `RatingEngine`, `EloOptions`, `Glicko2Options`, `Glicko2CalculationInput`, `DEFAULT_ELO_INITIAL_RATING`, `DEFAULT_ELO_K_FACTOR`, `DEFAULT_GLICKO2_INITIAL_RATING`, `DEFAULT_GLICKO2_INITIAL_RATING_DEVIATION`, `DEFAULT_GLICKO2_TAU`, `DEFAULT_GLICKO2_VOLATILITY`, `EloCalculation`, `Glicko2Calculation`, `Glicko2Engine`, `EloEngine`, `Glicko2Engine`, `glicko2`, `elo`, `MatchmakingSearchWidthStage`, `MatchmakingSearchPolicy`, `NormalizedMatchmakingSearchPolicy`, `DEFAULT_MATCHMAKING_SEARCH_WIDTH_STAGES`, `DEFAULT_MATCHMAKING_MAX_TICKETS_PER_SEARCH`, `DEFAULT_MATCHMAKING_MAX_CANDIDATES_PER_SEARCH`, `DEFAULT_MATCHMAKING_MAX_MATCHES_PER_SEARCH`, `MatchmakingSearchTicket`, `MatchmakingSearchTicketPlayer`, `MatchmakingCandidateQuality`, `MatchmakingCandidateEvaluation`, `MatchmakingCandidateSearchOptions`, `MatchmakingCandidateEvaluationOptions`, `normalizeMatchmakingPool`, `isSafeTimestamp`, `normalizeMatchmakingSearchPolicy`, `getMatchmakingSearchWidth`, `getNextMatchmakingSearchAt`, `shouldContinueMatchmakingSearch`, `averageMemberRating`, `evaluateMatchCandidate`, `selectMatchCandidates`, `findBestMatchCandidate`, `compareMatchCandidateQuality`, `evaluateMatchmakingCandidate`, `findBestMatchmakingCandidate`, `PROTOCOL_VERSION`, `ProtocolVersion`, `RequestId`, `ProtocolCommandName`, `ProtocolEventType`, `ProtocolMessageKind`, `ProtocolEnvelope`, `ClientCommandEnvelope`, `ServerSuccessEnvelope`, `FLARE_LOBBY_ERROR_CODES`, `FlareLobbyErrorCode`, `FlareLobbyErrorPayload`, `FlareLobbyErrorOptions`, `FlareLobbyError`, `ServerFailureEnvelope`, `ServerEventEnvelope`, `ServerMessage`, `ProtocolMessage`, `ProtocolSuccess`, `ProtocolFailure`, `ProtocolResult`, `ProtocolValidationOptions`, `EventRevisionStatus`, `isDuplicateRequest`, `classifyEventRevision`, `validateProtocolMessage`, `decodeProtocolMessage`, `decodeClientCommand`, `decodeServerMessage`, `encodeProtocolMessage`, `isFlareLobbyErrorCode`

### client

`createFlareLobbyClient`, `CustomRoomClientApi`, `CustomRoomCreationOptions`, `CustomRoomJoinOptions`, `CustomRoomJoinMethod`, `CustomRoomListPage`, `CustomRoomListQuery`, `CustomRoomParticipantRole`, `CustomRoomSummary`, `HostRoom`, `PlayerRoom`, `Room`, `RoomConnectionStatus`, `RoomConnectionStatusListener`, `RoomEventListener`, `RoomGameMessage`, `RoomKickTarget`, `RoomLeaveOptions`, `RoomMessageListener`, `RoomMessageSender`, `RoomOperationOptions`, `RoomReconnectOptions`, `RoomRole`, `RoomSnapshotListener`, `RoomSubscriptionApi`, `RoomStateOperationOptions`, `SpectatorRoom`, `ClientCommandOptions`, `ClientEventListener`, `ClientRequestOptions`, `ClientWebSocketOptions`, `FetchImplementation`, `FlareLobbyClient`, `FlareLobbyClientOptions`, `FlareLobbyWebSocketConnection`, `WebSocketConstructor`, `WebSocketFactory`, `MatchmakingClientApi`, `MatchmakingJoinOptions`, `MatchmakingPoolReference`, `MatchmakingProgress`, `MatchmakingProgressListener`, `MatchmakingResult`, `MatchmakingTicket`, `MatchmakingTicketCancelOptions`, `MatchmakingTicketConnectionStatus`, `MatchmakingTicketConnectionStatusListener`, `MatchmakingTicketRequestOptions`, `MatchmakingTicketSnapshot`, `MatchmakingWaitForMatchOptions`, `Party`, `PartyClientApi`, `PartyConnectionStatus`, `PartyConnectionStatusListener`, `PartyCreationOptions`, `PartyEventType`, `PartyEvent`, `PartyInvite`, `PartyInviteRequestOptions`, `PartyJoinOptions`, `PartyMemberRole`, `PartyMemberSnapshot`, `PartyOperationOptions`, `PartyQueueJoinOptions`, `PartyRequestOptions`, `PartySnapshot`, `PartyUpdateListener`

### cloudflare

`FLARE_LOBBY_BINDINGS`, `FLARE_LOBBY_CONFIGURATION_ERROR_CODES`, `FlareLobbyConfigurationError`, `consumeRateLimit`, `consumeRoomCreationRateLimit`, `consumeWebSocketMessageRateLimit`, `createGatewayWorker`, `defineFlareLobby`, `CORS_SUPPORTED_METHODS`, `applyCorsHeaders`, `handleCorsPreflight`, `isAllowedCorsOrigin`, `isCorsPreflightRequest`, `isValidCorsOrigin`, `createCustomRoom`, `joinCustomRoom`, `leaveCustomRoom`, `listCustomRooms`, `getMatchmakingTicketWebSocketRoute`, `handleMatchmakingRequest`, `upgradeMatchmakingTicketWebSocket`, `DEFAULT_RATING_CONFLICT_RETRY_COUNT`, `applyMatchResult`, `ensureRatingSchema`, `getMatchHistory`, `getPlayerRating`, `getRating`, `listMatchHistory`, `recordMatchResult`, `registerMatchResult`, `MatchPoolDurableObject`, `RateLimitDurableObject`, `RoomDurableObject`, `IRoomDurableObject`, `DEFAULT_DISCONNECT_GRACE_PERIOD_MS`, `DEFAULT_EVENT_HISTORY_LIMIT`, `DEFAULT_FINISHED_ROOM_RETENTION_MS`, `DEFAULT_PROCESSED_COMMAND_RETENTION_MS`, `DEFAULT_JOIN_TOKEN_TTL_MS`, `DEFAULT_RESUME_TOKEN_TTL_MS`, `getParticipantWebSocketTag`, `getPrincipalWebSocketTag`, `getResumeWebSocketTag`, `getRoleWebSocketTag`, `getRoomWebSocketTag`, `DEFAULT_MATCHMAKING_MATCH_MAX_ATTEMPTS`, `DEFAULT_MATCHMAKING_MATCH_MAX_RETRY_DELAY_MS`, `DEFAULT_MATCHMAKING_MATCH_RETRY_DELAY_MS`, `DEFAULT_MATCHMAKING_MATCH_TEAM_IDS`, `DEFAULT_MATCHMAKING_TICKET_TTL_MS`, `MATCHMAKING_POOL_KEY_SEPARATOR`, `createMatchmakingMatchId`, `createMatchmakingPoolKey`, `createMatchmakingRoomId`, `createMatchPoolKey`, `getMatchmakingPoolKey`, `getMatchPoolName`, `FLARE_LOBBY_RATE_LIMIT_SCOPES`, `FLARE_LOBBY_WEBSOCKET_AUTH_PROTOCOL_PREFIX`, `FLARE_LOBBY_WEBSOCKET_PROTOCOL`, `authenticateGatewayRequest`, `authenticateRequest`, `authorizeGatewayOperation`, `createErrorResponse`, `createGatewayPrincipalEnvelope`, `issueJoinToken`, `issueResumeToken`, `normalizePrincipal`, `readValidatedJsonBody`, `readWebSocketJoinToken`, `validateQuery`, `validateWebSocketCommand`, `verifyGatewayPrincipalEnvelope`, `verifyJoinToken`, `verifyResumeToken`, `verifyWebSocketJoinToken`, `verifyWebSocketResumeToken`, `verifyWebSocketRoomToken`, `FLARE_LOBBY_CORRELATION_ID_HEADER`, `FLARE_LOBBY_OPERATION_HEADER`, `FLARE_LOBBY_OBSERVABILITY_SCHEMA_VERSION`, `FLARE_LOBBY_REQUEST_ID_HEADER`, `attachObservabilityHeaders`, `createObservabilityContext`, `createObservabilitySink`, `getObservabilityErrorCode`, `getObservabilityOperationName`, `observeHttpOperation`, `observeOperation`, `readObservabilityContext`, `recordQualityMetric`, `withObservabilityRequestId`, `FlareLobbyBindings`, `CustomRoomConfiguration`, `MatchmakingPoolConfiguration`, `FlareLobbyInputLimits`, `FlareLobbyConfiguration`, `FlareLobbyConfigurationErrorCode`, `FlareLobbyCorsConfiguration`, `FlareLobbyGatewayWorker`, `FlareLobbyGatewayOptions`, `FlareLobbyUnhandledRequestHandler`, `DefinedFlareLobby`, `RatingConfiguration`, `CustomRoomCreationInput`, `CustomRoomCreationOptions`, `CustomRoomCreationResponse`, `CustomRoomCreationResult`, `CustomRoomJoinMethod`, `CustomRoomJoinInput`, `CustomRoomJoinOptions`, `CustomRoomJoinResponse`, `CustomRoomJoinResult`, `CustomRoomLeaveInput`, `CustomRoomLeaveOptions`, `CustomRoomLeaveResult`, `CustomRoomParticipantRole`, `CustomRoomListQuery`, `CustomRoomListResult`, `RoomSummary`, `CustomRoomIndexJoinMethod`, `CustomRoomIndexRecord`, `MatchmakingPoolKeyInput`, `MatchPoolGatewayStub`, `MatchPoolInitializationOptions`, `MatchPoolSnapshot`, `MatchmakingAttributeObject`, `MatchmakingMatchIntent`, `MatchmakingMatchIntentStatus`, `MatchmakingMatchProcessingOptions`, `MatchmakingMatchRoomOptions`, `MatchmakingMatchRoomRecord`, `MatchmakingMatchResult`, `MatchmakingSearchOptions`, `MatchmakingSearchResult`, `MatchmakingTicketCancellationOptions`, `MatchmakingTicketCreationOptions`, `MatchmakingTicketEvent`, `MatchmakingTicketEventQueryOptions`, `MatchmakingTicketMatchOptions`, `MatchmakingTicketRecord`, `MatchmakingTicketReservationOptions`, `MatchmakingRoomConnection`, `MatchmakingTicketGatewayResponse`, `MatchmakingTicketWebSocketRoute`, `MatchHistoryPage`, `MatchHistoryQuery`, `MatchResultRegistration`, `MatchResultRegistrationInput`, `RatingMatchParticipant`, `RatingMatchRecord`, `RoomInitializationOptions`, `RoomStartConditions`, `RoomProcessedCommand`, `RoomProcessedCommandOptions`, `RoomScheduledOperation`, `RoomScheduledOperationKind`, `RoomScheduledOperationOptions`, `RoomStateTransitionOptions`, `RoomJoinMethod`, `RoomParticipantRole`, `RoomParticipantJoinOptions`, `RoomParticipantJoinResult`, `RoomParticipantLeaveOptions`, `RoomParticipantLeaveResult`, `RoomParticipantDisconnectOptions`, `RoomParticipantOperationOptions`, `RoomSetReadyOptions`, `RoomSelectTeamOptions`, `RoomHostOperationOptions`, `RoomUpdateSettingsOptions`, `RoomTransferHostOptions`, `RoomKickOptions`, `RoomStartMatchOptions`, `RoomCloseOptions`, `RoomOperationResult`, `RoomJoinOptions`, `RoomJoinResult`, `RoomLeaveOptions`, `RoomLeaveResult`, `RoomResumeHandshake`, `RoomWebSocketAttachment`, `AuthenticatedGatewayRequest`, `FlareLobbyAuthenticationHook`, `FlareLobbyAuthenticationResult`, `FlareLobbyAuthorizationContext`, `FlareLobbyAuthorizationHook`, `FlareLobbyAuthorizationHooks`, `FlareLobbyAuthorizationOperation`, `FlareLobbyAuthorizationRequest`, `FlareLobbyInputValidator`, `FlareLobbyRateLimitDecision`, `FlareLobbyRateLimitScope`, `FlareLobbyRoomTokenClaims`, `FlareLobbyRoomParticipantRole`, `FlareLobbyRoomTokenIssueOptions`, `FlareLobbyRoomTokenPurpose`, `FlareLobbyRoomTokenVerificationOptions`, `FlareLobbyWebSocketJoinTokenVerificationOptions`, `FlareLobbyWebSocketRoomTokenVerificationOptions`, `GatewayPrincipalEnvelope`, `FlareLobbyObservabilityAttributeValue`, `FlareLobbyObservabilityConfiguration`, `FlareLobbyObservabilityContext`, `FlareLobbyObservabilityContextOptions`, `FlareLobbyObservabilitySink`, `FlareLobbyObservationResult`, `FlareLobbyQualityMetric`, `FlareLobbyQualityMetricName`, `FlareLobbyStructuredLogRecord`, `FlareLobbyStructuredLogger`, `recordTeamMatchResult`, `registerTeamMatchResult`, `PartyDurableObject`, `PartyMembershipDurableObject`, `DEFAULT_PARTY_IDLE_TTL_MS`, `DEFAULT_PARTY_INVITE_TTL_MS`, `DEFAULT_PARTY_MAX_SIZE`, `getPartyWebSocketRoute`, `handlePartyRequest`, `upgradePartyEventsWebSocket`, `PartyCreationOptions`, `PartyEvent`, `PartyGatewayStub`, `PartyInvite`, `PartyInviteAcceptanceOptions`, `PartyInviteOptions`, `PartyEventsWebSocketRoute`, `PartyLeadershipTransferOptions`, `PartyMember`, `PartyMemberRole`, `PartyOperationOptions`, `PartyQueueStartOptions`, `PartyQueueStartResult`, `PartySnapshot`, `MatchmakingTicketMember`, `TeamMatchResultRegistration`, `TeamMatchResultRegistrationInput`, `TeamRatingMatchParticipant`, `TeamRatingMatchRecord`

### testing

`AdvancingClock`, `Clock`, `VirtualClock`, `createVirtualClock`, `toEpochMilliseconds`, `addMilliseconds`, `RandomSeed`, `RandomSource`, `SEEDED_RANDOM_ALGORITHM`, `SeededRandom`, `createSeededRandom`, `NormalizedPlayerGenerationOptions`, `NumericDistribution`, `PlayerGenerationOptions`, `SimulationPlayer`, `TimestampDistribution`, `normalizePlayerGenerationOptions`, `generateSimulationPlayers`, `normalizeSimulationPlayers`, `normalizeNumericDistribution`, `sampleNumericDistribution`, `normalizeTimestampDistribution`, `sampleTimestampDistribution`, `MatchmakingSimulationConfig`, `MatchmakingSimulationReplayConfig`, `MatchmakingSimulationResult`, `NormalizedSimulationCancellationPolicy`, `SimulationCancellationPolicy`, `SimulationDependencies`, `SimulationEvent`, `SimulationEventType`, `SimulationMatchResult`, `SimulationPolicyComparison`, `SimulationPolicyDefinition`, `SimulationPolicyRun`, `SimulationReplay`, `SimulationStatistics`, `SimulationTicketResult`, `SimulationTicketStatus`, `DistributionStatistics`, `DEFAULT_SIMULATION_DURATION_MS`, `DEFAULT_SIMULATION_TICK_MS`, `DEFAULT_SIMULATION_POOL`, `MAX_SIMULATION_EVENT_COUNT`, `simulateMatchmaking`, `replaySimulation`, `compareSearchPolicies`, `SimulationOutput`, `serializeSimulationResult`, `summarizeSimulation`, `formatSimulationOutput`
