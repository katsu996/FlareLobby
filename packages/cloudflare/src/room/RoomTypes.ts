import type {
  AnyFlareLobbyApp,
  FlareLobbyApp,
  Host,
  JsonObject,
  JsonValue,
  Participant,
  Principal,
  Room,
  RoomSnapshot,
  RoomStatus,
  Team,
  Timestamp,
} from "@flarelobby/core";
import type {
  FlareLobbyRoomParticipantRole,
  GatewayPrincipalEnvelope,
} from "../security.js";
import type { FlareLobbyObservabilityContext } from "../observability.js";
import { ROOM_WEBSOCKET_ATTACHMENT_VERSION } from "./RoomConstants.js";

/** カスタムルームで選択できる参加方式です。 */
export type RoomJoinMethod = "public" | "invitation" | "password";

/** Room 内で参加者へ割り当てる役割です。 */
export type RoomParticipantRole = FlareLobbyRoomParticipantRole;

/** Hibernation WebSocket の attachment に保存する接続固有情報です。 */
export interface RoomWebSocketAttachment {
  readonly version: typeof ROOM_WEBSOCKET_ATTACHMENT_VERSION;
  readonly roomId: string;
  readonly principal: Principal;
  readonly participantId: string;
  readonly role: RoomParticipantRole;
  readonly connectedAt: Timestamp;
  readonly resumeId: string;
  readonly connectionGeneration: string;
  readonly hostAllowed: boolean;
  readonly maxWebSocketMessageBytes: number;
  readonly maxMessagesPerMinute: number;
}

/** Room Durable Object を初期化するための永続化対象です。 */
export interface RoomInitializationOptions<
  TApp extends AnyFlareLobbyApp = FlareLobbyApp,
> {
  /** `env.FLARE_LOBBY_ROOMS.getByName(room.id)` と同じ Room 識別子です。 */
  readonly room: Room<TApp>;
  /** カスタムルームのホストです。対戦ルームでは使用しません。 */
  readonly host?: Host;
  /** 初期状態で登録する参加者です。 */
  readonly participants?: readonly Participant[];
  /** ルームで利用可能なチームです。 */
  readonly teams?: readonly Team[];
  /** 後続の参加処理で利用するプレイヤー定員です。 */
  readonly maxPlayers?: number;
  /** 後続の参加処理で利用する観戦者定員です。 */
  readonly maxSpectators?: number;
  /** 開始に必要なプレイヤー数です。省略時は `maxPlayers` と同じです。 */
  readonly minimumPlayers?: number;
  /** 開始時に全プレイヤーの準備完了を要求するかです。既定値は `true` です。 */
  readonly requireAllPlayersReady?: boolean;
  /** 開始条件をまとめて指定する入力別名です。 */
  readonly startConditions?: RoomStartConditions;
  /** カスタムルームの参加方式です。 */
  readonly joinMethod?: RoomJoinMethod;
  /** パスワード方式でのみ使用する参加パスワードです。永続化しません。 */
  readonly password?: string;
  /** 終了済み状態を保持する期間です。0 の場合は即時削除対象になります。 */
  readonly finishedRoomRetentionMs?: number;
  /** 再開トークンの有効期間です。 */
  readonly resumeTokenTtlMs?: number;
  /** 通信切断後に参加状態を保持する猶予期間です。0 の場合は次の Alarm で処理します。 */
  readonly disconnectGracePeriodMs?: number;
  /** Room に保持する状態変更イベントの最大件数です。 */
  readonly eventHistoryLimit?: number;
  /** 処理済みコマンド結果の保持期間です。 */
  readonly processedCommandRetentionMs?: number;
  /** Gateway から引き継ぐ観測相関情報です。永続化しません。 */
  readonly observability?: FlareLobbyObservabilityContext;
}

/** Room の対戦開始条件です。 */
export interface RoomStartConditions {
  readonly minimumPlayers?: number;
  readonly requireAllPlayersReady?: boolean;
}

/** Room Durable Object へ参加を要求する入力です。 */
export interface RoomParticipantJoinOptions {
  readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  readonly role: RoomParticipantRole;
  readonly invitationCode?: string;
  readonly password?: string;
  readonly observability?: FlareLobbyObservabilityContext;
}

/** Room Durable Object の参加結果です。 */
export interface RoomParticipantJoinResult {
  readonly participantId: string;
  readonly role: RoomParticipantRole;
  readonly snapshot: RoomSnapshot;
}

/** Room Durable Object から退出を要求する入力です。 */
export interface RoomParticipantLeaveOptions {
  readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  readonly participantId: string;
  readonly role?: RoomParticipantRole;
  /** Gateway 側の要求重複排除を Room 内でも原子的に行う識別子です。 */
  readonly requestId?: string;
  readonly requestPayload?: JsonValue;
  readonly observability?: FlareLobbyObservabilityContext;
}

/** Room Durable Object の退出結果です。 */
export interface RoomParticipantLeaveResult {
  readonly participantId: string;
  readonly role: RoomParticipantRole;
  readonly snapshot: RoomSnapshot;
}

/** 通信切断時に参加状態を維持するための入力です。 */
export interface RoomParticipantDisconnectOptions {
  readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  readonly participantId: string;
  readonly role?: RoomParticipantRole;
  /** 切断時刻。省略時は Durable Object の現在時刻を使用します。 */
  readonly at?: Timestamp;
  readonly observability?: FlareLobbyObservabilityContext;
}

/** 再開情報を含む初回または再接続時の `room.snapshot` Payload 拡張です。 */
export interface RoomResumeHandshake {
  readonly resumeToken: string;
  readonly resumeTokenExpiresAt: number;
  readonly participantId: string;
  readonly role: RoomParticipantRole;
  readonly resumed: boolean;
}

/** 参加者本人が行う Room 操作の共通入力です。 */
export interface RoomParticipantOperationOptions {
  readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  readonly participantId: string;
  /** 指定時は同じ要求の再送を同じ結果へ収束させます。 */
  readonly requestId?: string;
  /** 要求の補足値です。実際の操作入力と一緒に冪等性判定へ利用します。 */
  readonly requestPayload?: JsonValue;
  readonly observability?: FlareLobbyObservabilityContext;
}

/** 自身の準備状態を変更する入力です。 */
export interface RoomSetReadyOptions extends RoomParticipantOperationOptions {
  readonly ready: boolean;
}

/** 自身のチームを変更する入力です。`null` は未選択へ戻します。 */
export interface RoomSelectTeamOptions extends RoomParticipantOperationOptions {
  readonly teamId: string | null;
}

/** ホスト専用操作の共通入力です。 */
export interface RoomHostOperationOptions {
  readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  readonly participantId: string;
  readonly requestId?: string;
  readonly requestPayload?: JsonValue;
  readonly observability?: FlareLobbyObservabilityContext;
}

/** ルーム設定を更新する入力です。指定したキーを既存設定へ浅くマージします。 */
export interface RoomUpdateSettingsOptions extends RoomHostOperationOptions {
  readonly settings: JsonObject;
}

/** ホスト移譲の入力です。 */
export interface RoomTransferHostOptions extends RoomHostOperationOptions {
  readonly targetParticipantId: string;
}

/** 参加者を強制退出させる入力です。 */
export interface RoomKickOptions extends RoomHostOperationOptions {
  readonly targetParticipantId?: string;
  readonly targetPlayerId?: string;
  readonly reason?: string;
}

/** 対戦開始の入力です。 */
export interface RoomStartMatchOptions extends RoomHostOperationOptions {
  /** 省略時は Durable Object の現在時刻を使用します。 */
  readonly at?: Timestamp;
}

/** ルーム閉鎖の入力です。 */
export interface RoomCloseOptions extends RoomHostOperationOptions {
  /** 省略時は Durable Object の現在時刻を使用します。 */
  readonly at?: Timestamp;
}

/** Room の参加者操作が成功したときに返す最新スナップショットです。 */
export type RoomOperationResult = RoomSnapshot;

/** 変更と履歴を同時に保存し、確定した Snapshot だけを順に配信する。 */
export type CommitRoomChange = <T>(
  change: (record: (snapshot: RoomSnapshot) => void) => T,
) => T;

/** 後続実装が利用しやすい説明的な別名です。 */
export type RoomJoinOptions = RoomParticipantJoinOptions;
export type RoomJoinResult = RoomParticipantJoinResult;
export type RoomLeaveOptions = RoomParticipantLeaveOptions;
export type RoomLeaveResult = RoomParticipantLeaveResult;

/** Room の状態遷移を要求する入力です。 */
export interface RoomStateTransitionOptions {
  readonly status: RoomStatus;
  /** 状態変更時刻。省略時は Durable Object の現在時刻を使用します。 */
  readonly at?: Timestamp;
}

/** Room 内で単一 Alarm により処理する期限処理の種別です。 */
export type RoomScheduledOperationKind =
  | "noop"
  | "room_retention"
  | "custom_room_index_upsert"
  | "custom_room_index_delete";

/** 期限処理を登録する入力です。 */
export interface RoomScheduledOperationOptions {
  readonly id: string;
  readonly dueAt: number;
  readonly kind?: RoomScheduledOperationKind;
  readonly payload?: JsonValue;
}

/** 永続化された期限処理です。 */
export interface RoomScheduledOperation {
  readonly id: string;
  readonly dueAt: number;
  readonly kind: RoomScheduledOperationKind;
  readonly payload: JsonValue;
}

/** 処理済みコマンドを保存する入力です。 */
export interface RoomProcessedCommandOptions {
  readonly requestId: string;
  readonly command: string;
  readonly payload: JsonValue;
  readonly result: JsonValue;
  readonly createdAt?: number;
}

/** Gateway で発行し、初期 Snapshot と同時に記録する作成情報です。 */
export interface RoomCreationRequest {
  readonly requestId: string;
  readonly payload: JsonValue;
  readonly joinToken: string;
  readonly websocketUrl: string;
}

export interface RoomJoinRequest {
  readonly requestId: string;
  readonly payload: JsonValue;
  readonly websocketUrl: string;
  readonly joinTokenTtlMs: number;
}

/** 永続化された処理済みコマンドです。 */
export interface RoomProcessedCommand {
  readonly requestId: string;
  readonly command: string;
  readonly payload: JsonValue;
  readonly result: JsonValue;
  readonly createdAt: number;
}

export interface SchemaMigrationRow extends Record<string, SqlStorageValue> {
  version: number;
}

export interface RoomRow extends Record<string, SqlStorageValue> {
  roomId: string;
  kind: "custom" | "match";
  invitationCode: string | null;
  visibility: "public" | "unlisted" | null;
  matchId: string | null;
  poolJson: string | null;
  settingsJson: string;
  metadataJson: string;
  state: RoomStatus;
  stateStartedAt: string | null;
  revision: number;
  hostParticipantId: string | null;
  hostPlayerId: string | null;
  maxPlayers: number | null;
  maxSpectators: number | null;
  minimumPlayers: number;
  requireAllPlayersReady: number;
  joinMethod: RoomJoinMethod | null;
  joinPasswordSalt: string | null;
  joinPasswordHash: string | null;
  finishedRoomRetentionMs: number;
  createdAt: number;
  resumeTokenTtlMs: number;
  disconnectGracePeriodMs: number;
  eventHistoryLimit: number;
  processedCommandRetentionMs: number;
}

export interface ParticipantRow extends Record<string, SqlStorageValue> {
  participantId: string;
  kind: "player" | "spectator";
  playerId: string;
  teamId: string | null;
  ready: number;
}

export interface TeamRow extends Record<string, SqlStorageValue> {
  teamId: string;
}

export interface ProcessedCommandRow extends Record<string, SqlStorageValue> {
  requestId: string;
  command: string;
  payloadJson: string;
  resultJson: string;
  createdAt: number;
  expiresAt: number;
}

export interface ScheduledOperationRow extends Record<string, SqlStorageValue> {
  operationId: string;
  dueAt: number;
  kind: RoomScheduledOperationKind;
  payloadJson: string;
}

export interface RoomConnectionRow extends Record<string, SqlStorageValue> {
  resumeId: string;
  roomId: string;
  principalId: string;
  participantId: string;
  role: RoomParticipantRole;
  connectedAt: string;
  disconnectedAt: string | null;
  connectionGeneration: string;
  resumeTokenExpiresAt: number;
  invalidatedAt: string | null;
}

export interface RoomEventRow extends Record<string, SqlStorageValue> {
  eventId: number;
  revision: number;
  eventJson: string;
}

export interface NextAlarmRow extends Record<string, SqlStorageValue> {
  nextDueAt: number | null;
}

export interface NormalizedParticipant {
  readonly participantId: string;
  readonly kind: "player" | "spectator";
  readonly playerId: string;
  readonly teamId: string | null;
  readonly ready: boolean;
}

export interface NormalizedInitialization {
  readonly roomId: string;
  readonly kind: "custom" | "match";
  readonly invitationCode: string | null;
  readonly visibility: "public" | "unlisted" | null;
  readonly matchId: string | null;
  readonly poolJson: string | null;
  readonly settingsJson: string;
  readonly metadataJson: string;
  readonly hostParticipantId: string | null;
  readonly hostPlayerId: string | null;
  readonly maxPlayers: number | null;
  readonly maxSpectators: number | null;
  readonly minimumPlayers: number;
  readonly requireAllPlayersReady: boolean;
  readonly joinMethod: RoomJoinMethod | null;
  readonly joinPasswordSalt: string | null;
  readonly joinPasswordHash: string | null;
  readonly finishedRoomRetentionMs: number;
  readonly resumeTokenTtlMs: number;
  readonly disconnectGracePeriodMs: number;
  readonly eventHistoryLimit: number;
  readonly processedCommandRetentionMs: number;
  readonly participants: readonly NormalizedParticipant[];
  readonly teams: readonly string[];
}

export interface NormalizedOperationRequest {
  readonly requestId: string | null;
  readonly payload: JsonObject;
  readonly payloadJson: string;
}
