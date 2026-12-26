import type {
  FlareLobbyErrorCode,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  MatchmakingCandidateEvaluation,
  MatchCandidate,
  MatchmakingPool,
  MatchmakingSearchPolicy,
  MatchmakingTicketStatus,
  NormalizedMatchmakingSearchPolicy,
  Rating,
  RoomSnapshot,
  Timestamp,
} from "@flarelobby/core";
import type { GatewayPrincipalEnvelope } from "../security.js";
import type { RoomInitializationOptions } from "../room.js";
import type { FlareLobbyObservabilityContext } from "../observability.js";
import type { PartyQueueStartResult } from "../party.js";
import type { RatingConfiguration } from "../rating.js";

/** Match Pool が Party Durable Object へ要求するキュー凍結のスタブ契約です。 */
export interface PartyQueueStub {
  beginQueueTicket(options: {
    gatewayPrincipal: GatewayPrincipalEnvelope;
    ticketId: string;
    poolKey: string;
  }): Promise<PartyQueueStartResult>;
  endQueueTicket(options: { ticketId: string }): Promise<void>;
}

/** `MatchmakingPool` のうち決定的な識別子を構成する項目です。 */
export type MatchmakingPoolKeyInput = Pick<
  MatchmakingPool,
  "gameId" | "seasonId" | "mode" | "region"
>;

/** Match Pool Durable Object を初期化する入力です。 */
export interface MatchPoolInitializationOptions {
  readonly pool: MatchmakingPool;
  /** 省略時は 75 → 150 → 400 の既定検索幅を使用します。 */
  readonly searchPolicy?: MatchmakingSearchPolicy;
  /** 成立時に生成する対戦ルームの初期設定です。 */
  readonly matchRoom?: MatchmakingMatchRoomOptions;
  /** Gateway から引き継ぐ観測相関情報です。永続化しません。 */
  readonly observability?: FlareLobbyObservabilityContext;
}

/** RPC 境界で使う、JSON 直列化可能な対戦ルーム情報です。 */
export type MatchmakingAttributeObject = Readonly<
  Record<string, JsonPrimitive>
>;

/** 成立時に生成する対戦ルームの初期設定です。 */
export interface MatchmakingMatchRoomOptions {
  readonly settings?: JsonObject;
  readonly metadata?: JsonObject;
  /** 2 件のプレイヤーへ順番に割り当てるチーム識別子です。 */
  readonly teamIds?: readonly string[];
  /** `teamIds` の説明的な別名です。 */
  readonly teams?: readonly string[];
  readonly maxPlayers?: number;
  readonly minimumPlayers?: number;
  readonly requireAllPlayersReady?: boolean;
  /** 回復不能と判定するまでの成立 RPC 試行回数です。 */
  readonly maxAttempts?: number;
}

/** RPC 境界で使う、JSON 直列化可能な対戦ルーム情報です。 */
export interface MatchmakingMatchRoomRecord {
  readonly id: string;
  readonly kind: "match";
  readonly matchId: string;
  readonly pool: MatchmakingPool;
  readonly settings: MatchmakingAttributeObject;
  readonly metadata: MatchmakingAttributeObject;
}

/** RPC 境界で使う、JSON 直列化可能な成立結果です。 */
export interface MatchmakingMatchResult {
  readonly matchId: string;
  readonly candidate: MatchCandidate;
  readonly room: MatchmakingMatchRoomRecord;
  readonly createdAt: Timestamp;
}

/** 成立意図の永続状態です。 */
export type MatchmakingMatchIntentStatus =
  | "pending"
  | "initializing"
  | "matched"
  | "failed";

/** 成立意図と Room 初期化の再試行状態です。 */
export interface MatchmakingMatchIntent {
  readonly matchId: string;
  readonly candidate: MatchCandidate;
  readonly room: MatchmakingMatchRoomRecord;
  /** 初期化時のチーム順。現在の Room ではなく成立時の割当を使用します。 */
  readonly teamIds?: readonly string[];
  readonly status: MatchmakingMatchIntentStatus;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: number | null;
  readonly lastErrorCode: FlareLobbyErrorCode | null;
  readonly result: MatchmakingMatchResult | null;
  readonly createdAt: Timestamp;
  readonly updatedAt: Timestamp;
  readonly completedAt: Timestamp | null;
}

/** 成立処理を明示的に進めるときの入力です。 */
export interface MatchmakingMatchProcessingOptions {
  readonly now?: number;
  readonly maxMatches?: number;
  readonly observability?: FlareLobbyObservabilityContext;
}

/** すべてのマッチングチケット記録に共通する項目です。 */
interface MatchmakingTicketRecordBase {
  readonly id: string;
  readonly pool: MatchmakingPool;
  readonly player: { readonly id: string };
  readonly rating: Rating;
  readonly createdAt: Timestamp;
  /** 作成要求時に保存したリージョンです。Pool のリージョンと一致します。 */
  readonly region: string;
  /** クライアントが選択した入力方式です。 */
  readonly inputMethod: string;
  /** 候補探索が利用する JSON 検索属性です。 */
  readonly searchAttributes: MatchmakingAttributeObject;
  /** 利用者向けの ISO 8601 期限です。 */
  readonly expiresAt: Timestamp;
  /** Alarm と比較する Unix epoch milliseconds です。 */
  readonly expiresAtMs: number;
  /**
   * パーティーチケットの構成員と、キュー投入時にスナップショットしたレートです。
   * ソート済みで重複しません。1 人チケットでは省略します。
   */
  readonly players?: readonly MatchmakingTicketMember[];
  /** パーティーチケットの参照先と、キュー投入時点の Party `revision` です。 */
  readonly party?: {
    readonly partyId: string;
    readonly revision: number;
  };
}

/** SQLite から復元した、検索属性と期限を含む JSON 直列化可能なチケットです。 */
export type MatchmakingTicketRecord =
  | (MatchmakingTicketRecordBase & { readonly status: "creating" })
  | (MatchmakingTicketRecordBase & {
      readonly status: "waiting";
      readonly queuedAt: Timestamp;
    })
  | (MatchmakingTicketRecordBase & {
      readonly status: "reserved";
      readonly candidate: MatchCandidate;
      readonly reservedAt: Timestamp;
    })
  | (MatchmakingTicketRecordBase & {
      readonly status: "matched";
      readonly result: MatchmakingMatchResult;
      readonly matchedAt: Timestamp;
    })
  | (MatchmakingTicketRecordBase & {
      readonly status: "cancelled";
      readonly cancelledAt: Timestamp;
    })
  | (MatchmakingTicketRecordBase & {
      readonly status: "expired";
      readonly expiredAt: Timestamp;
    });

/** マッチングチケットを作成する入力です。 */
export interface MatchmakingTicketCreationOptions {
  readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  readonly requestId: string;
  /** 数値、または `Rating` 形式の `{ value }` です。主体と Pool はサーバー側で補います。 */
  readonly rating: number | Partial<Rating>;
  /** Gateway から受け取るサーバー設定。HTTP 本文からは受け付けません。 */
  readonly ratingConfiguration?: RatingConfiguration;
  /** 省略時は初期化済み Pool のリージョンを保存します。 */
  readonly region?: string;
  /** 省略時は `unknown` を保存します。 */
  readonly inputMethod?: string;
  /** `inputMethod` の説明的な別名です。 */
  readonly inputMode?: string;
  readonly searchAttributes?: JsonObject;
  /** Unix epoch milliseconds または ISO 8601 形式です。 */
  readonly expiresAt?: number | Timestamp;
  /** `expiresAt` を省略した場合に利用する待機時間です。 */
  readonly ttlMs?: number;
  /** 指定時は DO が初期化済みの Pool と一致することを検証します。 */
  readonly pool?: MatchmakingPool;
  /** クライアント申告値は認証主体と一致する場合だけ受け付けます。 */
  readonly playerId?: string;
  readonly observability?: FlareLobbyObservabilityContext;
  /**
   * 指定時はリーダーとしてパーティー単位のチケットを作成します。
   * 構成員と `revision` の正本は Party Durable Object であり、
   * クライアント申告値は使いません。
   */
  readonly party?: {
    readonly partyId: string;
  };
}

/** パーティーチケットの構成員と、キュー投入時にスナップショットしたレートです。 */
export interface MatchmakingTicketMember {
  readonly id: string;
  readonly ratingValue: number;
}

/** チケットのキャンセルを要求する入力です。 */
export interface MatchmakingTicketCancellationOptions {
  readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  readonly ticketId: string;
  readonly requestId?: string;
  readonly requestPayload?: JsonValue;
  readonly observability?: FlareLobbyObservabilityContext;
}

export interface MatchmakingTicketReservationOptions {
  readonly candidate: MatchCandidate;
  readonly observability?: FlareLobbyObservabilityContext;
}

/** 成立処理の入力です。対戦ルーム生成は呼び出し側が行い結果を渡します。 */
export interface MatchmakingTicketMatchOptions {
  readonly result: MatchmakingMatchResult;
  readonly observability?: FlareLobbyObservabilityContext;
}

/** チケットイベントを取得する入力です。 */
export interface MatchmakingTicketEventQueryOptions {
  readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  readonly ticketId: string;
  readonly afterSequence?: number;
}

/** 待機状態と候補探索の進捗を通知する永続イベントです。 */
export interface MatchmakingTicketEvent {
  readonly sequence: number;
  readonly poolRevision: number;
  readonly type: MatchmakingTicketStatus;
  readonly ticketId: string;
  readonly ticket: MatchmakingTicketRecord;
  readonly waitingCount: number;
  readonly activeCount: number;
  /** イベント発生時点でチケットへ適用される検索幅です。 */
  readonly searchWidth: number;
  readonly occurredAt: Timestamp;
}

/** Match Pool の現在の待機状況です。 */
export interface MatchPoolSnapshot {
  readonly pool: MatchmakingPool;
  readonly searchPolicy: NormalizedMatchmakingSearchPolicy;
  readonly revision: number;
  readonly waitingCount: number;
  readonly activeCount: number;
  readonly ticketCount: number;
}

/** Match Pool の候補探索を診断・テストする入力です。 */
export interface MatchmakingSearchOptions {
  /** 省略時は Durable Object の現在時刻を使用します。 */
  readonly now?: number | Timestamp;
  readonly observability?: FlareLobbyObservabilityContext;
}

/** 候補探索の評価結果です。`searchCandidates()` は状態を変更しません。 */
export interface MatchmakingSearchResult {
  readonly pool: MatchmakingPool;
  readonly searchPolicy: NormalizedMatchmakingSearchPolicy;
  readonly searchedAt: Timestamp;
  readonly candidates: readonly MatchmakingCandidateEvaluation[];
  readonly inspectedTicketCount: number;
  readonly nextSearchAt: Timestamp | null;
}

export interface PoolRow extends Record<string, SqlStorageValue> {
  poolId: string;
  poolKey: string;
  gameId: string;
  seasonId: string;
  mode: string;
  region: string;
  searchPolicyJson: string;
  matchRoomJson: string;
  continueSearchAt: number | null;
  revision: number;
  maxPartySize: number;
  teamSize: number;
}

export interface TicketRow extends Record<string, SqlStorageValue> {
  ticketId: string;
  poolId: string;
  playerId: string;
  ratingValue: number;
  createdAt: string;
  queuedAt: string | null;
  region: string;
  inputMethod: string;
  searchAttributesJson: string;
  status: MatchmakingTicketStatus;
  expiresAtMs: number;
  reservedCandidateJson: string | null;
  reservedAt: string | null;
  matchResultJson: string | null;
  matchedAt: string | null;
  cancelledAt: string | null;
  expiredAt: string | null;
  membersJson: string | null;
  partyId: string | null;
  partyRevision: number | null;
}

export interface SchemaMigrationRow extends Record<string, SqlStorageValue> {
  version: number;
}

export interface ProcessedCommandRow extends Record<string, SqlStorageValue> {
  requestId: string;
  command: string;
  playerId: string;
  payloadJson: string;
  resultJson: string;
  createdAt: number;
}

export interface EventRow extends Record<string, SqlStorageValue> {
  sequence: number;
  poolRevision: number;
  ticketId: string;
  type: MatchmakingTicketStatus;
  ticketJson: string;
  searchWidth: number | null;
  waitingCount: number;
  activeCount: number;
  occurredAt: string;
}

export interface MatchIntentRow extends Record<string, SqlStorageValue> {
  matchId: string;
  candidateId: string;
  poolId: string;
  roomId: string;
  candidateJson: string;
  initializationJson: string;
  status: MatchmakingMatchIntentStatus;
  attemptCount: number;
  maxAttempts: number;
  nextAttemptAt: number | null;
  lastErrorCode: FlareLobbyErrorCode | null;
  resultJson: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface ProgressRow extends Record<string, SqlStorageValue> {
  waitingCount: number;
  activeCount: number;
}

export interface NormalizedCreation {
  readonly requestId: string;
  readonly requestPayloadJson: string;
  readonly ratingValue: number;
  readonly region: string;
  readonly inputMethod: string;
  readonly searchAttributesJson: string;
  readonly expiresAtMs: number;
  readonly createdAtMs: number;
}

export interface NormalizedMatchRoomOptions {
  readonly settingsJson: string;
  readonly metadataJson: string;
  readonly teamIds: readonly string[];
  readonly maxPlayers: number;
  readonly minimumPlayers: number;
  readonly requireAllPlayersReady: boolean;
  readonly maxAttempts: number;
}

export interface MatchRoomGatewayStub {
  initialize(options: RoomInitializationOptions): Promise<RoomSnapshot>;
  getSnapshot(): Promise<RoomSnapshot | null>;
}

export interface InFlightCreateRequest {
  readonly playerId: string;
  readonly payloadJson: string;
  readonly promise: Promise<MatchmakingTicketRecord>;
}

export interface NormalizedCancellation {
  readonly ticketId: string;
  readonly requestId: string | null;
  readonly requestPayloadJson: string;
}

/** Gateway が Match Pool Durable Object へ転送する操作のスタブ契約です。 */
export interface MatchPoolGatewayStub {
  initialize(
    input: MatchPoolInitializationOptions | MatchmakingPool,
  ): Promise<MatchmakingPool>;
  getMatchIntent(
    matchIdOrCandidateId:
      | string
      | { readonly matchId?: string; readonly candidateId?: string },
  ): Promise<MatchmakingMatchIntent | null>;
  createTicket(options: {
    readonly gatewayPrincipal: GatewayPrincipalEnvelope;
    readonly requestId: string;
    readonly rating: number | Partial<{ readonly value: number }>;
    readonly ratingConfiguration?: RatingConfiguration;
    readonly inputMethod?: string;
    readonly inputMode?: string;
    readonly searchAttributes?: JsonObject;
    readonly expiresAt?: number | Timestamp;
    readonly ttlMs?: number;
    readonly pool?: MatchmakingPool;
    readonly party?: { readonly partyId: string };
    readonly observability?: FlareLobbyObservabilityContext;
  }): Promise<MatchmakingTicketRecord>;
  getTicket(ticketId: string): Promise<MatchmakingTicketRecord | null>;
  cancelTicket(options: {
    readonly gatewayPrincipal: GatewayPrincipalEnvelope;
    readonly ticketId: string;
    readonly requestId?: string;
    readonly requestPayload?: JsonValue;
    readonly observability?: FlareLobbyObservabilityContext;
  }): Promise<MatchmakingTicketRecord>;
  fetch(request: Request): Promise<Response>;
}
