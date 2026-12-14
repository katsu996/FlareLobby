import { FlareLobbyError } from "@flarelobby/core";
import type {
  Host,
  JsonObject,
  JsonValue,
  MatchmakingPool,
  Participant,
  RoomState,
  RoomStatus,
  Team,
  Timestamp,
} from "@flarelobby/core";
import type { CustomRoomIndexRecord } from "../custom-room-index.js";
import {
  DEFAULT_DISCONNECT_GRACE_PERIOD_MS,
  DEFAULT_EVENT_HISTORY_LIMIT,
  DEFAULT_FINISHED_ROOM_RETENTION_MS,
  DEFAULT_PROCESSED_COMMAND_RETENTION_MS,
  DEFAULT_RESUME_TOKEN_TTL_MS,
} from "../room-constants.js";
import type {
  RoomJoinMethod,
  RoomParticipantRole,
  RoomInitializationOptions,
  RoomParticipantJoinOptions,
  RoomParticipantLeaveOptions,
  RoomParticipantLeaveResult,
  RoomParticipantDisconnectOptions,
  RoomParticipantOperationOptions,
  RoomSetReadyOptions,
  RoomSelectTeamOptions,
  RoomHostOperationOptions,
  RoomUpdateSettingsOptions,
  RoomTransferHostOptions,
  RoomKickOptions,
  RoomStartMatchOptions,
  RoomCloseOptions,
  RoomScheduledOperationKind,
  RoomScheduledOperationOptions,
  RoomProcessedCommandOptions,
  RoomRow,
  NormalizedParticipant,
  NormalizedInitialization,
  NormalizedOperationRequest,
} from "./RoomTypes.js";
import {
  ROOM_RETENTION_OPERATION_ID,
  ROOM_INDEX_UPSERT_OPERATION_KIND,
  ROOM_INDEX_DELETE_OPERATION_KIND,
} from "./RoomConstants.js";
import { isRoomStatus } from "./RoomStateMachine.js";

export async function normalizeInitialization(
  options: RoomInitializationOptions,
): Promise<NormalizedInitialization> {
  if (!isRecord(options) || !isRecord(options.room)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const room = options.room;

  if (!isNonEmptyString(room.id)) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "Room の id は空でない文字列で指定してください。",
    });
  }

  const settingsJson = serializeJsonObject(room.settings);
  const metadataJson = serializeJsonObject(room.metadata);
  const host = normalizeHost(options.host);
  const participants = normalizeParticipants(options.participants);
  const teams = normalizeTeams(options.teams);
  const password = normalizeOptionalPassword(options.password);
  const maxPlayers = normalizeOptionalPositiveInteger(
    options.maxPlayers,
    "maxPlayers",
  );
  const maxSpectators =
    options.maxSpectators === undefined
      ? 0
      : normalizeNonNegativeInteger(options.maxSpectators, "maxSpectators");
  const startConditions = normalizeStartConditions(options, maxPlayers);
  const finishedRoomRetentionMs =
    options.finishedRoomRetentionMs === undefined
      ? DEFAULT_FINISHED_ROOM_RETENTION_MS
      : normalizeNonNegativeInteger(
          options.finishedRoomRetentionMs,
          "finishedRoomRetentionMs",
        );
  const resumeTokenTtlMs =
    options.resumeTokenTtlMs === undefined
      ? DEFAULT_RESUME_TOKEN_TTL_MS
      : normalizePositiveInteger(options.resumeTokenTtlMs, "resumeTokenTtlMs");
  const disconnectGracePeriodMs =
    options.disconnectGracePeriodMs === undefined
      ? DEFAULT_DISCONNECT_GRACE_PERIOD_MS
      : normalizeNonNegativeInteger(
          options.disconnectGracePeriodMs,
          "disconnectGracePeriodMs",
        );
  const eventHistoryLimit =
    options.eventHistoryLimit === undefined
      ? DEFAULT_EVENT_HISTORY_LIMIT
      : normalizePositiveInteger(
          options.eventHistoryLimit,
          "eventHistoryLimit",
        );
  const processedCommandRetentionMs =
    options.processedCommandRetentionMs === undefined
      ? DEFAULT_PROCESSED_COMMAND_RETENTION_MS
      : normalizePositiveInteger(
          options.processedCommandRetentionMs,
          "processedCommandRetentionMs",
        );

  if (room.kind === "custom") {
    if (
      !isNonEmptyString(room.invitationCode) ||
      (room.visibility !== "public" && room.visibility !== "unlisted") ||
      (options.joinMethod !== undefined &&
        options.joinMethod !== "public" &&
        options.joinMethod !== "invitation" &&
        options.joinMethod !== "password") ||
      host === null
    ) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "カスタムルームには招待コード、可視性、ホストが必要です。",
      });
    }

    const joinMethod = options.joinMethod ?? "public";

    if (
      (joinMethod === "password" && password === null) ||
      (joinMethod !== "password" && password !== null)
    ) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "パスワード方式ではパスワードが必要です。",
      });
    }

    const passwordRecord =
      password === null ? null : await hashRoomPassword(password);

    return {
      roomId: room.id,
      kind: "custom",
      invitationCode: room.invitationCode,
      visibility: room.visibility,
      matchId: null,
      poolJson: null,
      settingsJson,
      metadataJson,
      hostParticipantId: host.participantId,
      hostPlayerId: host.playerId,
      maxPlayers,
      maxSpectators,
      minimumPlayers: startConditions.minimumPlayers,
      requireAllPlayersReady: startConditions.requireAllPlayersReady,
      joinMethod,
      joinPasswordSalt: passwordRecord?.salt ?? null,
      joinPasswordHash: passwordRecord?.hash ?? null,
      finishedRoomRetentionMs,
      resumeTokenTtlMs,
      disconnectGracePeriodMs,
      eventHistoryLimit,
      processedCommandRetentionMs,
      participants,
      teams,
    };
  }

  if (
    room.kind !== "match" ||
    !isNonEmptyString(room.matchId) ||
    !isRecord(room.pool)
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const poolJson = serializeJsonObject(normalizeMatchmakingPool(room.pool));

  return {
    roomId: room.id,
    kind: "match",
    invitationCode: null,
    visibility: null,
    matchId: room.matchId,
    poolJson,
    settingsJson,
    metadataJson,
    hostParticipantId: null,
    hostPlayerId: null,
    maxPlayers,
    // SQLite の Room スキーマでは観戦者上限を必須値として保持するため、
    // 対戦 Room は観戦不可を 0 として保存します。
    maxSpectators: 0,
    minimumPlayers: startConditions.minimumPlayers,
    requireAllPlayersReady: startConditions.requireAllPlayersReady,
    // Match Room は `join()` の対象外ですが、SQLite の互換スキーマでは
    // join_method が必須のため、未使用の既定値を保存します。
    joinMethod: "public",
    joinPasswordSalt: null,
    joinPasswordHash: null,
    finishedRoomRetentionMs,
    resumeTokenTtlMs,
    disconnectGracePeriodMs,
    eventHistoryLimit,
    processedCommandRetentionMs,
    participants,
    teams,
  };
}

function normalizeStartConditions(
  options: RoomInitializationOptions,
  maxPlayers: number | null,
): {
  readonly minimumPlayers: number;
  readonly requireAllPlayersReady: boolean;
} {
  const nested = options.startConditions;

  if (nested !== undefined && !isRecord(nested)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const minimumPlayers = normalizePositiveInteger(
    options.minimumPlayers ?? nested?.minimumPlayers ?? maxPlayers ?? 1,
    "minimumPlayers",
  );
  const requireAllPlayersReady =
    options.requireAllPlayersReady ?? nested?.requireAllPlayersReady ?? true;

  if (typeof requireAllPlayersReady !== "boolean") {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  if (maxPlayers !== null && minimumPlayers > maxPlayers) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "minimumPlayers は maxPlayers 以下で指定してください。",
    });
  }

  return { minimumPlayers, requireAllPlayersReady };
}

interface NormalizedParticipantJoin {
  readonly role: RoomParticipantRole;
  readonly invitationCode: string | null;
  readonly password: string | null;
}

interface NormalizedParticipantLeave {
  readonly participantId: string;
  readonly role: RoomParticipantRole | null;
  readonly requestId: string | null;
  readonly requestPayloadJson: string;
}

interface NormalizedParticipantDisconnect {
  readonly participantId: string;
  readonly role: RoomParticipantRole | null;
  readonly at: Timestamp;
}

interface NormalizedKickOptions extends Omit<
  RoomKickOptions,
  "targetParticipantId" | "targetPlayerId" | "reason"
> {
  readonly targetParticipantId: string | null;
  readonly targetPlayerId: string | null;
  readonly reason: string | null;
}

export function normalizeParticipantJoinOptions(
  options: RoomParticipantJoinOptions,
): NormalizedParticipantJoin {
  if (!isRecord(options)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const role = options.role;

  if (!isRoomParticipantRole(role)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const invitationCode =
    options.invitationCode === undefined
      ? null
      : normalizeInvitationCode(options.invitationCode);
  const password =
    options.password === undefined
      ? null
      : normalizeParticipantPassword(options.password);

  return { role, invitationCode, password };
}

export function normalizeParticipantLeaveOptions(
  options: RoomParticipantLeaveOptions,
): NormalizedParticipantLeave {
  if (!isRecord(options) || !isNonEmptyString(options.participantId)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const role =
    options.role === undefined ? null : normalizeParticipantRole(options.role);
  const requestId =
    options.requestId === undefined
      ? null
      : normalizeRequestIdentifier(options.requestId);
  const requestPayload =
    options.requestPayload === undefined
      ? {
          participantId: options.participantId,
          ...(role === null ? {} : { role }),
        }
      : options.requestPayload;

  if (!isJsonValue(requestPayload)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return {
    participantId: options.participantId,
    role,
    requestId,
    requestPayloadJson: JSON.stringify(requestPayload),
  };
}

export function normalizeParticipantDisconnectOptions(
  options: RoomParticipantDisconnectOptions,
): NormalizedParticipantDisconnect {
  if (!isRecord(options) || !isNonEmptyString(options.participantId)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return {
    participantId: options.participantId,
    role:
      options.role === undefined
        ? null
        : normalizeParticipantRole(options.role),
    at: normalizeOperationTimestamp(options.at),
  };
}

export function normalizeSetReadyOptions(
  options: RoomSetReadyOptions,
): RoomSetReadyOptions {
  normalizeParticipantOperationBase(options);

  if (typeof options.ready !== "boolean") {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return options;
}

export function normalizeSelectTeamOptions(
  options: RoomSelectTeamOptions,
): RoomSelectTeamOptions {
  normalizeParticipantOperationBase(options);

  if (options.teamId !== null && !isNonEmptyString(options.teamId)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return {
    ...options,
    teamId: options.teamId === null ? null : options.teamId.trim(),
  };
}

export function normalizeUpdateSettingsOptions(
  options: RoomUpdateSettingsOptions,
): RoomUpdateSettingsOptions {
  normalizeHostOperationBase(options);

  if (!isJsonObject(options.settings)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return options;
}

export function normalizeTransferHostOptions(
  options: RoomTransferHostOptions,
): RoomTransferHostOptions {
  normalizeHostOperationBase(options);

  if (!isNonEmptyString(options.targetParticipantId)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return {
    ...options,
    targetParticipantId: options.targetParticipantId.trim(),
  };
}

export function normalizeKickOptions(
  options: RoomKickOptions,
): NormalizedKickOptions {
  normalizeHostOperationBase(options);
  const targetParticipantId = normalizeOptionalIdentifier(
    options.targetParticipantId,
  );
  const targetPlayerId = normalizeOptionalIdentifier(options.targetPlayerId);

  if (
    (targetParticipantId === null && targetPlayerId === null) ||
    (targetParticipantId !== null && targetPlayerId !== null)
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message:
        "強制退出の対象 participantId または playerId を一つ指定してください。",
    });
  }

  const reason =
    options.reason === undefined ? null : normalizeKickReason(options.reason);

  return {
    ...options,
    targetParticipantId,
    targetPlayerId,
    reason,
  };
}

export function normalizeStartMatchOptions(
  options: RoomStartMatchOptions,
): RoomStartMatchOptions & { readonly at: Timestamp } {
  normalizeHostOperationBase(options);

  return {
    ...options,
    at: normalizeOperationTimestamp(options.at),
  };
}

export function normalizeCloseOptions(
  options: RoomCloseOptions,
): RoomCloseOptions & { readonly at: Timestamp } {
  normalizeHostOperationBase(options);

  return {
    ...options,
    at: normalizeOperationTimestamp(options.at),
  };
}

function normalizeParticipantOperationBase(
  options: RoomParticipantOperationOptions,
): void {
  if (!isRecord(options) || !isNonEmptyString(options.participantId)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  normalizeOptionalOperationRequestId(options.requestId);

  if (
    options.requestPayload !== undefined &&
    !isJsonValue(options.requestPayload)
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }
}

function normalizeHostOperationBase(options: RoomHostOperationOptions): void {
  normalizeParticipantOperationBase(options);
}

function normalizeOptionalOperationRequestId(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }

  return normalizeRequestIdentifier(value);
}

function normalizeOptionalIdentifier(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }

  if (!isNonEmptyString(value) || value.length > 256) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return value.trim();
}

function normalizeKickReason(value: unknown): string {
  if (!isNonEmptyString(value) || value.length > 256) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return value.trim();
}

function normalizeOperationTimestamp(value: unknown): Timestamp {
  const normalized = value ?? new Date().toISOString();

  if (!isValidTimestamp(normalized)) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "操作時刻は有効な Timestamp で指定してください。",
    });
  }

  return normalized;
}

export function normalizeOperationRequest(
  requestId: string | undefined,
  requestPayload: JsonValue | undefined,
  operationPayload: JsonObject,
): NormalizedOperationRequest {
  const normalizedRequestId = normalizeOptionalOperationRequestId(requestId);
  const payload: JsonObject = {
    operation: operationPayload,
    ...(requestPayload === undefined ? {} : { requestPayload }),
  };

  return {
    requestId: normalizedRequestId,
    payload,
    payloadJson: JSON.stringify(payload),
  };
}

function normalizeParticipantRole(value: unknown): RoomParticipantRole {
  if (!isRoomParticipantRole(value)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return value;
}

export function normalizeRequestIdentifier(value: unknown): string {
  if (!isNonEmptyString(value) || value.length > 1_024) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return value;
}

function normalizeInvitationCode(value: unknown): string {
  if (!isNonEmptyString(value) || value.length > 128) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return value.trim().toUpperCase();
}

function normalizeParticipantPassword(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return value;
}

function normalizeOptionalPassword(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }

  return normalizeParticipantPassword(value);
}

export function isRoomParticipantRole(
  value: unknown,
): value is RoomParticipantRole {
  return value === "player" || value === "spectator";
}

export async function assertJoinCredentials(
  room: RoomRow,
  options: NormalizedParticipantJoin,
): Promise<void> {
  if (room.joinMethod === "invitation") {
    if (
      room.invitationCode === null ||
      options.invitationCode !== room.invitationCode.toUpperCase()
    ) {
      throw new FlareLobbyError("FORBIDDEN", {
        message: "招待コードが正しくありません。",
      });
    }

    return;
  }

  if (room.joinMethod === "password") {
    if (
      options.password === null ||
      room.joinPasswordSalt === null ||
      room.joinPasswordHash === null ||
      !(await verifyRoomPassword(
        options.password,
        room.joinPasswordSalt,
        room.joinPasswordHash,
      ))
    ) {
      throw new FlareLobbyError("FORBIDDEN", {
        message: "パスワードが正しくありません。",
      });
    }
  }
}

export function parseParticipantLeaveResult(
  value: JsonValue,
): RoomParticipantLeaveResult {
  if (
    !isJsonObject(value) ||
    !isNonEmptyString(value["participantId"]) ||
    !isRoomParticipantRole(value["role"]) ||
    !isJsonObject(value["snapshot"])
  ) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }

  return value as unknown as RoomParticipantLeaveResult;
}

interface RoomPasswordRecord {
  readonly salt: string;
  readonly hash: string;
}

async function hashRoomPassword(password: string): Promise<RoomPasswordRecord> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const hash = await digestPassword(password, salt);

  return {
    salt: encodeBase64Url(salt),
    hash: encodeBase64Url(hash),
  };
}

async function verifyRoomPassword(
  password: string,
  encodedSalt: string,
  expectedHash: string,
): Promise<boolean> {
  const salt = decodeBase64Url(encodedSalt);
  const hash = decodeBase64Url(expectedHash);

  if (salt === null || hash === null) {
    return false;
  }

  const actual = await digestPassword(password, salt);

  if (actual.byteLength !== hash.byteLength) {
    return false;
  }

  let difference = 0;

  for (let index = 0; index < actual.byteLength; index += 1) {
    difference |= actual[index]! ^ hash[index]!;
  }

  return difference === 0;
}

async function digestPassword(
  password: string,
  salt: Uint8Array,
): Promise<Uint8Array> {
  const passwordBytes = new TextEncoder().encode(password);
  const input = new Uint8Array(salt.byteLength + passwordBytes.byteLength);
  input.set(salt, 0);
  input.set(passwordBytes, salt.byteLength);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", input));
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) {
    return null;
  }

  const padded = value
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");

  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);

    for (let index = 0; index < binary.length; index += 1) {
      const character = binary.codePointAt(index);

      if (character === undefined) {
        return null;
      }

      bytes[index] = character;
    }

    return bytes;
  } catch {
    return null;
  }
}

export function normalizeScheduledOperation(
  options: RoomScheduledOperationOptions,
): {
  readonly id: string;
  readonly dueAt: number;
  readonly kind: RoomScheduledOperationKind;
  readonly payloadJson: string;
} {
  if (
    !isRecord(options) ||
    !isNonEmptyString(options.id) ||
    !isSafeTimestamp(options.dueAt)
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const kind = options.kind ?? "noop";

  if (
    kind !== "noop" &&
    kind !== "room_retention" &&
    kind !== ROOM_INDEX_UPSERT_OPERATION_KIND &&
    kind !== ROOM_INDEX_DELETE_OPERATION_KIND
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  if (options.id === ROOM_RETENTION_OPERATION_ID && kind !== "room_retention") {
    throw new FlareLobbyError("CONFLICT", {
      message: "Room の保持期限で予約する識別子は利用できません。",
    });
  }

  const payload = options.payload ?? null;

  if (!isJsonValue(payload)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return {
    id: options.id,
    dueAt: options.dueAt,
    kind,
    payloadJson: JSON.stringify(payload),
  };
}

export function normalizeProcessedCommand(
  options: RoomProcessedCommandOptions,
): {
  readonly requestId: string;
  readonly command: string;
  readonly payloadJson: string;
  readonly resultJson: string;
  readonly createdAt: number;
} {
  if (
    !isRecord(options) ||
    !isNonEmptyString(options.requestId) ||
    !isNonEmptyString(options.command) ||
    !isJsonValue(options.payload) ||
    !isJsonValue(options.result)
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const createdAt = options.createdAt ?? Date.now();

  if (!isSafeTimestamp(createdAt)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return {
    requestId: options.requestId,
    command: options.command,
    payloadJson: JSON.stringify(options.payload),
    resultJson: JSON.stringify(options.result),
    createdAt,
  };
}

function normalizeHost(value: Host | undefined): Host | null {
  if (value === undefined) {
    return null;
  }

  if (
    !isRecord(value) ||
    !isNonEmptyString(value.participantId) ||
    !isNonEmptyString(value.playerId)
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return {
    participantId: value.participantId,
    playerId: value.playerId,
  };
}

function normalizeParticipants(
  values: readonly Participant[] | undefined,
): readonly NormalizedParticipant[] {
  if (values === undefined) {
    return [];
  }

  if (!Array.isArray(values)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const participantIds = new Set<string>();

  return values.map((value) => {
    const participant = isRecord(value) ? value : undefined;
    const player = isRecord(participant?.["player"])
      ? participant["player"]
      : undefined;

    if (
      participant === undefined ||
      !isNonEmptyString(participant["id"]) ||
      !isRecord(player) ||
      !isNonEmptyString(player["id"]) ||
      participantIds.has(participant["id"])
    ) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "参加者の識別子は一意な空でない文字列で指定してください。",
      });
    }

    const participantId = participant["id"];
    const playerId = player["id"];
    participantIds.add(participantId);

    if (participant["kind"] === "player") {
      if (
        (typeof participant["teamId"] !== "string" &&
          participant["teamId"] !== null) ||
        typeof participant["ready"] !== "boolean"
      ) {
        throw new FlareLobbyError("INVALID_PAYLOAD");
      }

      return {
        participantId,
        kind: "player" as const,
        playerId,
        teamId: participant["teamId"],
        ready: participant["ready"],
      };
    }

    if (participant["kind"] === "spectator") {
      return {
        participantId,
        kind: "spectator" as const,
        playerId,
        teamId: null,
        ready: false,
      };
    }

    throw new FlareLobbyError("INVALID_PAYLOAD");
  });
}

function normalizeTeams(
  values: readonly Team[] | undefined,
): readonly string[] {
  if (values === undefined) {
    return [];
  }

  if (!Array.isArray(values)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const teamIds = new Set<string>();

  return values.map((value) => {
    const team = isRecord(value) ? value : undefined;
    const teamId = team?.["id"];

    if (
      team === undefined ||
      !isNonEmptyString(teamId) ||
      teamIds.has(teamId)
    ) {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "チームの識別子は一意な空でない文字列で指定してください。",
      });
    }

    teamIds.add(teamId);
    return teamId;
  });
}

export function createRoomState(
  status: RoomStatus,
  startedAt: string | null,
): RoomState {
  if (status === "waiting") {
    return Object.freeze({ status: "waiting" });
  }

  if (startedAt === null) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }

  if (status === "preparing") {
    return Object.freeze({ status, preparationStartedAt: startedAt });
  }

  if (status === "in_progress") {
    return Object.freeze({ status, startedAt });
  }

  return Object.freeze({ status, finishedAt: startedAt });
}

export function serializeJsonObject(value: unknown): string {
  if (!isJsonObject(value)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return JSON.stringify(value);
}

export function parseJsonObject(value: string): JsonObject {
  const parsed = parseJsonValue(value);

  if (!isJsonObject(parsed)) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }

  return parsed;
}

export function parseCustomRoomIndexRecord(
  value: JsonValue,
): CustomRoomIndexRecord {
  if (
    !isJsonObject(value) ||
    !isNonEmptyString(value["roomId"]) ||
    !isNonEmptyString(value["name"]) ||
    !isNullableIndexString(value["mode"]) ||
    !isNullableIndexString(value["region"]) ||
    !isRoomStatus(value["state"]) ||
    !isRoomJoinMethod(value["joinMethod"]) ||
    !isPositiveSafeInteger(value["maxPlayers"]) ||
    !isNonNegativeSafeInteger(value["playerCount"]) ||
    !isNonNegativeSafeInteger(value["availableSlots"]) ||
    !isNonNegativeSafeInteger(value["maxSpectators"]) ||
    !isNonNegativeSafeInteger(value["spectatorCount"]) ||
    !isNonNegativeSafeInteger(value["availableSpectatorSlots"]) ||
    !isSafeTimestamp(value["revision"]) ||
    !isSafeTimestamp(value["createdAt"]) ||
    !isSafeTimestamp(value["updatedAt"])
  ) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }

  return value as CustomRoomIndexRecord;
}

export function readIndexString(value: unknown): string | null {
  if (!isNonEmptyString(value)) {
    return null;
  }

  const normalized = value.trim();
  return normalized.length <= 64 ? normalized : normalized.slice(0, 64);
}

function isNullableIndexString(value: unknown): value is string | null {
  return value === null || (isNonEmptyString(value) && value.length <= 64);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRoomJoinMethod(value: unknown): value is RoomJoinMethod {
  return value === "public" || value === "invitation" || value === "password";
}

export function parseMatchmakingPool(value: JsonObject): MatchmakingPool {
  const fields = ["id", "gameId", "seasonId", "mode", "region"] as const;

  if (!fields.every((field) => isNonEmptyString(value[field]))) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }

  return withOptionalPartyFields(
    {
      id: value["id"] as string,
      gameId: value["gameId"] as string,
      seasonId: value["seasonId"] as string,
      mode: value["mode"] as string,
      region: value["region"] as string,
    },
    value,
  );
}

/**
 * Pool のパーティー拡張項目 (ADR-0005) を、保存値が持つ場合だけ復元します。
 */
function withOptionalPartyFields(
  pool: MatchmakingPool,
  value: Readonly<Record<string, unknown>>,
): MatchmakingPool {
  const maxPartySize = readPositiveSafeInteger(value["maxPartySize"]);
  const teamSize = readPositiveSafeInteger(value["teamSize"]);
  return {
    ...pool,
    ...(maxPartySize === undefined ? {} : { maxPartySize }),
    ...(teamSize === undefined ? {} : { teamSize }),
  };
}

function readPositiveSafeInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    return undefined;
  }
  return value;
}

function normalizeMatchmakingPool(value: unknown): MatchmakingPool {
  if (!isJsonObject(value)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const fields = ["id", "gameId", "seasonId", "mode", "region"] as const;

  if (!fields.every((field) => isNonEmptyString(value[field]))) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return withOptionalPartyFields(
    {
      id: value["id"] as string,
      gameId: value["gameId"] as string,
      seasonId: value["seasonId"] as string,
      mode: value["mode"] as string,
      region: value["region"] as string,
    },
    value,
  );
}

export function parseJsonValue(value: string): JsonValue {
  try {
    const parsed: unknown = JSON.parse(value);

    if (!isJsonValue(parsed)) {
      throw new Error("not-json-value");
    }

    return parsed;
  } catch {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
}

export function deepFreeze<TValue>(value: TValue): TValue {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);

    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }

  return value;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    isJsonValue(value)
  );
}

function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return true;
  }

  if (typeof value === "number") {
    return Number.isFinite(value);
  }

  if (Array.isArray(value)) {
    return value.every((item) => isJsonValue(item));
  }

  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).every((item) =>
      isJsonValue(item),
    );
  }

  return false;
}

export function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSafeTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isValidTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && Number.isFinite(Date.parse(value));
}

function normalizeOptionalPositiveInteger(
  value: number | undefined,
  fieldName: string,
): number | null {
  if (value === undefined) {
    return null;
  }

  return normalizePositiveInteger(value, fieldName);
}

function normalizePositiveInteger(value: number, fieldName: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `${fieldName} は 1 以上の整数で指定してください。`,
    });
  }

  return value;
}

function normalizeNonNegativeInteger(value: number, fieldName: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `${fieldName} は 0 以上の整数で指定してください。`,
    });
  }

  return value;
}
