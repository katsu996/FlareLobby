# クライアント基盤

`@flarelobby/client` はブラウザ標準の `fetch` と `WebSocket` を使い、認証と
JSON 通信プロトコル v1 のエラー処理を共通化します。カスタムルームの作成、
参加、一覧、Room 操作までを接続済みのオブジェクト API として提供します。

## 初期化

```ts
import { createFlareLobbyClient } from "@flarelobby/client";

const client = createFlareLobbyClient({
  endpoint: "https://lobby.example.com",
  getAccessToken: () => auth.getAccessToken(),
});

const room = await client.createCustomRoom({ maxPlayers: 4 });
const joinedRoom = await client.joinCustomRoom("4F9K2D");
const rooms = await client.listCustomRooms({ available: true });

await room.setReady(true);
// Gateway の customRooms.teams に登録されたチームだけを選べます。
if (room.snapshot.teams.some((team) => team.id === "blue")) {
  await room.selectTeam("blue");
}
await room.send("chat.message", { text: "準備完了" });
```

`getAccessToken` はクライアント生成時には呼ばれません。HTTP 要求ごとに直前で
呼び出されるため、トークン更新後の値が使われます。認証取得関数の例外や空の
戻り値は、内部情報を含まない `UNAUTHENTICATED` へ変換されます。

## HTTP 要求

```ts
const result = await client.request<{ readonly accepted: boolean }>(
  "/v1/example",
  {
    method: "POST",
    body: { value: 1 },
    idempotent: true,
  },
);
```

`idempotent: true` を指定した要求には `requestIdFactory` で生成した
`Idempotency-Key` が付与されます。再送時は同じ `requestId` を明示できます。
`AbortSignal` の中止と `dispose()` はタイムアウト未設定時も内部の `fetch` へ伝播し、`CANCELLED` になります。送信済みの操作はサーバー側で完了する場合があります。
HTTP の失敗、JSON の不正、通信例外は `FlareLobbyError` と安定したエラーコードへ
正規化されます。

### HTTP エラーと待ち時間表示

HTTP の非成功応答は本文の形式（JSON・非 JSON・空・不正）にかかわらず
`httpStatus` を保持し、有効な `Retry-After` があれば `retryAfterSeconds` も
保持します。`code` の意味は変えず、レート制限は `code: "CONFLICT"` のままです。
`Retry-After` は非負の整数秒または有効な HTTP 日時だけを解釈し、欠落・不正値は
未設定です。別オリジンでは CORS の `Access-Control-Expose-Headers: Retry-After`
により読み取れます。自動リトライは行いません。

```ts
import { FlareLobbyError } from "@flarelobby/core";

try {
  await client.request("/v1/custom-rooms", {
    method: "POST",
    body: { name: "練習ルーム" },
  });
} catch (error) {
  if (error instanceof FlareLobbyError) {
    const waitSeconds = error.retryAfterSeconds;
    showError({
      code: error.code,
      status: error.httpStatus,
      message:
        waitSeconds === undefined
          ? error.message
          : `${error.message}（約${waitSeconds}秒後に再試行できます）`,
    });
  } else {
    throw error;
  }
}
```

### エラー表示レシピ

401/403/満員/429/TIMEOUT の表示分けは次の表に従います。分岐は `FlareLobbyError.code` だけで行い、`message` の文言では分岐しません。
`httpStatus` は補助表示用、`retryAfterSeconds` は有効な `Retry-After` がある
ときだけ設定されます。型検査済みの分岐例は
[`docs/examples/client-api.ts`](./examples/client-api.ts) の
`describeLobbyError()` を参照してください。

| 利用者の表示分け                                                                          | `code`              | `httpStatus` の目安                                                                                     | `retryAfterSeconds`                                  |
| ----------------------------------------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| ログイン切れ・未認証として再認証へ誘導する                                                | `UNAUTHENTICATED`   | `401`（本文なし時）                                                                                     | 付かない                                             |
| 権限不足として設定・役割の確認へ誘導する                                                  | `FORBIDDEN`         | `403`（本文なし時）                                                                                     | 付かない                                             |
| 満員として空き待ち・再参加へ誘導する                                                      | `ROOM_FULL`         | サーバー本文の `code` を保持するため不定                                                                | 付かないことが多い                                   |
| 終了済みとして新しい Room・結果へ誘導する                                                 | `ROOM_FINISHED`     | サーバー本文の `code` を保持するため不定                                                                | 付かない                                             |
| 状態変化・重複として最新状態の再取得へ誘導する。`requestId` を変えて再送しない            | `CONFLICT`          | `409`（本文なし時）。`429`/`503` でも本文の `CONFLICT` を保持する                                       | 有効な `Retry-After` があるときだけ表示する          |
| 取り消しとして新しい要求の作り直しへ誘導する                                              | `CANCELLED`         | 付かない                                                                                                | 付かない                                             |
| 期限切れとして未処理確定とみなさず、同じ `requestId` での確認へ誘導する。勝手に再送しない | `TIMEOUT`           | 付かない（`requestId` はある場合に保持する）                                                            | 付かない                                             |
| 通信失敗として有界な再試行・同じ `requestId` での確認へ誘導する                           | `CONNECTION_FAILED` | 本文なし時の既定（`429`/`503` などでも本文がなければこの `code`）。本文があれば本文の `code` を保持する | 有効な `Retry-After` があれば `429` に限らず保持する |

読み分けの規則は `packages/client/src/client.ts` の実装どおりです。

- HTTP 失敗は本文の形式（JSON・非 JSON・空・不正）にかかわらず `httpStatus`
  を保持します。本文に有効な `code` と安全な `message` があれば、その `code`
  を保持したまま `httpStatus`（と有効な `Retry-After` があれば
  `retryAfterSeconds`）を付けます。本文に有効なエラーがないときだけ状態別の
  既定へ変換します（`400`/`422` → `INVALID_PAYLOAD`、`401` →
  `UNAUTHENTICATED`、`403` → `FORBIDDEN`、`409` → `CONFLICT`、その他 →
  `CONNECTION_FAILED`）。
- `httpStatus` と `retryAfterSeconds` は HTTP 失敗時のみ設定されます。
  `toJSON()` と通信 Envelope の wire 形式には含まれず、WebSocket エラーには
  付けません。
- WebSocket 切断の `code` 変換は `1008`/`4003`/`4403` → `FORBIDDEN`、
  `4001`/`4401` → `UNAUTHENTICATED`、`4009`/`4409` → `CONFLICT`、
  `4410` → `ROOM_FINISHED`、その他 → `CONNECTION_FAILED` です。
  切断理由の表示分けも `code` で行います。

### 重複操作の抑止と失敗後の戻し方

Client SDK に pending 中の自動抑止はありません。ボタンの二重押しなどは利用者側で
抑止してください。失敗後は `dispose()` 後を除き、同じ Client・Room・Ticket
ハンドルを再利用できます。

```ts
let pending = false;

async function createRoomOnce(): Promise<void> {
  if (pending) {
    return;
  }
  pending = true;
  try {
    await client.createCustomRoom({ maxPlayers: 4 });
  } catch (error) {
    showErrorByCode(error);
    // 失敗後のハンドルは再試行可能状態のままです。ボタン有効化など利用者側の
    // 状態だけ戻し、新しい要求を作り直してください。
  } finally {
    pending = false;
  }
}
```

- 失敗した操作の `requestId` を変えた再送は、冪等確認ではなく新規操作になります。
  コマンドと Payload を変更した再送に同じ `requestId` を再利用しないでください。
- `TIMEOUT` は成功確定でも失敗確定でもありません。同じ `requestId` で結果を確認し、
  必要なら新しい要求を作ってください。`TIMEOUT` を未処理確定とみなして新しい
  `requestId` で勝手に再送しないでください。型検査例は
  `requestWithTimeoutConfirmation()` を参照してください。
- `dispose()`（別名 `destroy()`）以後の操作は `CANCELLED` になります。
  終了はローカル解放であり、サーバー上の Ticket や利用者へ渡された対戦 Room は
  変更しません。サーバー上の Ticket も取り消す場合は、終了の前に既存の
  `ticket.cancel()` を呼び出してください。型検査例は `disposeAfterCancel()`
  を参照してください。

## タイムアウト

HTTP 要求、WebSocket 接続、WebSocket コマンドには期限を設定できます。
操作の `timeoutMs` が `undefined` のときは Client の既定値を継承し、`null` は
明示的な無期限です。省略し続けた場合は無期限で、従来の `AbortSignal` 対応を維持します。

```ts
const client = createFlareLobbyClient({
  endpoint: "https://lobby.example.com",
  getAccessToken: () => auth.getAccessToken(),
  requestTimeoutMs: 10_000,
  connectionTimeoutMs: 10_000,
  commandTimeoutMs: 10_000,
});

await client.request("/v1/example", { timeoutMs: 5_000 });
const connection = await client.connect("/v1/rooms/room-1/ws", {
  timeoutMs: 5_000,
});
await connection.send("room.set_ready", { ready: true }, { timeoutMs: 5_000 });
```

正の有限数（上限 2,147,483,647）のみ有効で、`0`、負数、`NaN`、`Infinity`、
上限超過は `INVALID_PAYLOAD` です。期限切れは `TIMEOUT` になり、`requestId` が
ある場合は保持します。`AbortSignal` や `dispose()` による中止は `CANCELLED` です。
`TIMEOUT` が発生してもサーバー側処理は完了している可能性があるため、自動再送は
しません。`TIMEOUT` を未処理確定とみなして新しい `requestId` で勝手に再送せず、
処理結果が不明なら同じ `requestId` で確認します。

HTTP の期限は要求開始からトークン取得、`fetch`、本文受信・解析まで、WebSocket
接続の期限は接続開始からトークン取得と `open` 完了まで、コマンドの期限は `send`
から対応する成功・失敗応答までに適用します。期限切れ後に届いた応答や `open` は
処理済みの待機や接続を復活させません。コマンド一件の期限切れが他のコマンドや
接続を閉じることはありません。

## カスタムルーム

`createCustomRoom()` は作成者をホストとして登録し、HTTP の初期スナップショットを
凍結したうえで WebSocket へ接続した `HostRoom` を返します。`joinCustomRoom()` は
招待コード文字列、または `roomId`、`invitationCode`、`role`、`password` を含む
詳細 Options を受け付けます。`role: "spectator"` の参加者は観戦者用の型で返り、
プレイヤー操作は実行時にも `FORBIDDEN` になります。

Room の状態変更メソッドはサーバーの成功応答を待ってから解決し、成功時の最新
スナップショットを返します。`snapshot` とその入れ子の値は利用者から変更できません。
`leave()` は参加用トークンを使った HTTP 退出、ホストの `close()` は WebSocket
操作として実行されます。

Room の状態とイベントは次の API で購読できます。購読解除関数は何度呼び出しても
安全です。

```ts
const unsubscribeSnapshot = room.subscribe((snapshot) => {
  renderRoom(snapshot);
});
const unsubscribeEvent = room.on("room.snapshot", (event) => {
  console.log(event.revision);
});
const unsubscribeMessage = room.onMessage("chat.message", (message) => {
  showChat(message.payload.text);
});
const unsubscribeStatus = room.onStatusChange((status) => {
  // connecting / connected / reconnecting / disconnected
  showConnectionStatus(status);
});
```

`subscribe()` はリビジョンが進んだスナップショットだけを一度ずつ通知します。
同じイベントの再送、逆順、欠落は部分状態へ適用せず、再同期へ切り替えます。
購読者の例外は他の購読者や内部状態の更新へ影響しません。ゲーム固有メッセージの
名前と Payload は `createFlareLobbyClient<TApp>()` の `TApp` から型付けされます。

## マッチメイキング

プール ID、または `MatchmakingPool` を指定してチケットを作成します。作成直後から
サーバーが保持する状態、待機時間、現在の検索幅を読み取れます。

```ts
const ticket = await client.joinMatchmaking("ranked-1v1", {
  inputMethod: "keyboard_mouse",
});

const unsubscribe = ticket.on("progress", (progress) => {
  renderQueue({
    state: progress.ticket.status,
    waitingTimeMs: progress.waitingTimeMs,
    searchRange: progress.searchRange,
    waitingCount: progress.waitingCount,
  });
});

const room = await ticket.waitForMatch();
unsubscribe();
```

`ticket.cancel()` はサーバーのキャンセル応答を受け取ってから状態を更新し、同じ
要求の再呼び出しは同じ終端状態へ収束します。待機を中止する場合は
`AbortSignal` とサーバー側キャンセルを連動できます。同じ Ticket の待機者が複数いる場合、
最後の待機者が中止したときだけ、作成中・待機中の Ticket を取り消します。

```ts
const controller = new AbortController();
const ticket = await client.joinMatchmaking("ranked-1v1", {
  signal: controller.signal,
  reconnect: { maxAttempts: 5 },
});

const waiting = ticket.waitForMatch({ signal: controller.signal });
controller.abort();
await waiting; // 中止時は CANCELLED
```

作成と成立待機を一度に行う場合は `findMatch()` を使います。成立イベントを受信した
時点で、Client SDK は対戦 Room の参加トークンで WebSocket 接続し、初期スナップ
ショットを同期してから返します。チケットイベントの一時切断時は最後に受信した
イベント番号から履歴を再取得して再接続するため、既存チケットの状態を引き継げます。
再接続できない場合や試行上限に達した場合、待機は接続エラーで終了します。Ticket と Party の再試行回数は新しいイベント番号を適用したとき、Room は正常な再開用 Snapshot または次の版を受信したときにリセットされます。ソケット開通だけではリセットしません。

マッチ成立後も Room の接続準備中なら、最後の `waitForMatch()` を中止するとその通信を閉じます。ほかの待機者がいる場合や、すでに取得した Room には影響しません。
サーバー側の Ticket は自動で取り消されません。手元に Ticket があれば `ticket.refresh()` で
状態を確認し、購読を再開するには `client.getMatchmakingTicket(poolId, ticketId)` を使います。

`client.dispose()` と別名の `client.destroy()` はローカル終了です。保有中のマッチング
Ticket、`waitForMatch()` の待機、イベント購読、再接続タイマー、WebSocket を解放し、
待機中の Promise は `CANCELLED` で終了します。Room ハンドルも切断されますが、
サーバー上の Ticket の取り消しや Room からの明示的な退出は行いません。サーバー上の Ticket も取り消す場合は、ローカル終了の前に
既存の `ticket.cancel()` を呼び出してください。

## パーティー

`createParty()` でパーティーを作成すると、作成者をリーダーとした接続済みの
`Party` ハンドルを返します。招待の受諾は `joinParty()`、既存パーティーへの再接続は
`getParty()` を使います。

```ts
const party = await client.createParty({ maxPartySize: 5 });
const invite = await party.invite("player-2");
// 招待された側:
const joined = await client.joinParty({
  partyId: party.id,
  token: invite.token,
});

const unsubscribe = party.on("update", (event) => {
  renderParty(event.snapshot);
});
```

操作メソッドはサーバーの成功応答を待ってから解決します。`leave()` は退出を要求し、
メンバーが 2 未満になった時点でサーバー側が自動解散します。リーダーだけが
`transferLeadership()` と `dissolve()` を実行できます。`dissolved` イベントを受信するか、
`leave()`・`dissolve()` が成功すると、ハンドルはイベント購読を終了し、以降の状態変更を
破棄します。互換性のため、このハンドルの `party.dissolved` は退出・解散のどちらでも `true` です。
パーティー自体が解散したかは `leave()` の戻り値の `dissolved` で確認してください。
終了後の `leave()` と `refresh()` は保存済みの結果を返し、その他の変更操作は `CONFLICT` になります。

`getParty()` で再取得したリーダーも `cancelQueue()` を使えます。`dispose()` 後のハンドル操作は `CANCELLED` になります。招待作成と期限切れでも revision が進み、失効時には `invite_expired` が届きます。

リーダーは `joinRankedQueue()` でパーティー単位のランクキューへ参加します。キュー投入中は
Party 側で構成変更が凍結され(`snapshot.queuedTicket`)、`cancelQueue()` でチケットを停止
します。キューの進捗と成立は `joinMatchmaking()` と同じ `MatchmakingTicket` ハンドルで
扱えます。作成時の構成員は `party.snapshot.queuedTicket` の `ticketId` を受け取った時点で `await client.getMatchmakingTicket(poolId, ticketId)` を呼び、各自の `ticket.waitForMatch()` で接続します。成立直後に `queuedTicket` は消えるので、通知を受けた段階で ID を保存してください。キャンセルは作成者だけが行えます。

### 再接続と状態復元

パーティーのイベント接続はリーダーに限らずメンバー全員が開けます。各イベントは完全な
Snapshot を運ぶため、履歴に欠落や逆順があっても最新 Snapshot へ一括で前進します。接続が
一時的に切断されると、指数バックオフと揺らぎを使って最大試行回数まで再接続し、その際に
最後に適用したイベント番号を `after` Query へ指定して、欠落分の履歴と Snapshot で状態を
復元します。再試行回数や待機時間は `reconnect` オプションで調整できます。

## WebSocket

```ts
const connection = await client.connect("/v1/rooms/room-1/ws", {
  knownEventTypes: ["room.snapshot"],
});

const result = await connection.send("room.set_ready", { ready: true });
const unsubscribe = connection.onEvent((event) => {
  // event.event と event.payload を処理する
});
```

WebSocket の接続時にも最新のアクセストークンを取得します。ブラウザの標準
WebSocket は任意の HTTP ヘッダーを付けられないため、トークンは URL の Query へ
入れず、認証用の WebSocket subprotocol として送ります。トークン値は URL、公開
エラー、内部例外へ含めません。

`connect` と `connection.send` は AbortSignal と `timeoutMs` を受け付けます。
`dispose()` は保有中の WebSocket、イベント購読、応答待機、期限タイマーを解放し、
以後の操作を `CANCELLED` として拒否します。

### 再接続と状態復元

新規参加から 30 秒または `disconnectGracePeriodMs` の長い方までに初回接続がない場合、参加枠が解放されます。接続中に `joinToken` が失効した場合、`leave()` は有効な WebSocket から `room.renew_join_token` で短期トークンを取得し、退出を一度だけ再試行します。HTTP 側の本人確認と認可は再実行されます。作成・参加の再送でトークンが失効していれば、サーバーは現在の所属を確認して再発行します。

Room Durable Object は初回接続の `room.snapshot` Payload に、参加者へ束縛された
`resumeToken`、`resumeTokenExpiresAt`、および `resume` Handshake 情報を追加します。
トークンは URL や通常の Query へ入れず、初回の参加用トークンと同じ認証用
WebSocket subprotocol へ渡してください。切断後は、同じ再開トークンと最後に適用
した `revision` を `lastRevision` Query（または
`x-flarelobby-last-revision` Header）へ指定して再接続します。

履歴が残っている場合、サーバーは `lastRevision + 1` から現在の版までの
`room.snapshot` イベントを順番に送ってから、再接続済み Handshake を含む最新
スナップショットを送ります。履歴不足、範囲外、または不整合の場合は差分を送らず、
最新の完全スナップショットだけを返します。履歴は `eventHistoryLimit` 件で有界です。

WebSocket の切断は直ちに `leave()` へ変換されず、`disconnectGracePeriodMs` の間は
参加者の準備状態・チーム・参加者 ID を保持します。猶予終了時に参加者を退出させ、
ホストなら最古のプレイヤーへ移譲します。`leave()` または `kick()` は対象参加者の
再開セッションを明示的に無効化するため、古い再開トークンで新規参加へ暗黙変換されません。

接続が一時的に切断されると、Room は指数バックオフと揺らぎを使って最大試行回数まで
再接続します。再接続時は最後に受信した `resumeToken` と `revision` を使うため、同じ
参加者状態を引き継げます。再試行不能な認証・権限エラー、明示的な `leave()` または
`close()` の後は再接続しません。待機時間や試行回数はクライアント初期化時または
Room 作成・参加時の `reconnect` オプションで調整できます。

## テスト用差し替え

`fetch`、`webSocket`、`webSocketFactory` を初期化設定へ渡すと、ブラウザ API を
テスト用実装へ差し替えられます。クライアントインスタンスごとに状態を保持する
ため、複数のクライアントを作成してもトークンや接続が共有されません。
