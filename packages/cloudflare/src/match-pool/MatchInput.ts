import {
  FlareLobbyError,
  normalizeMatchmakingSearchPolicy,
} from "@flarelobby/core";
import type {
  FlareLobbyErrorCode,
  JsonObject,
  JsonValue,
  MatchRoom,
  MatchCandidate,
  MatchmakingPool,
  MatchmakingTicketStatus,
  NormalizedMatchmakingSearchPolicy,
  Participant,
  Principal,
  Team,
  Timestamp,
} from "@flarelobby/core";
import type { GatewayPrincipalEnvelope } from "../security.js";
import type { RoomInitializationOptions } from "../room.js";
import type {
  MatchmakingPoolKeyInput,
  MatchPoolInitializationOptions,
  MatchmakingAttributeObject,
  MatchmakingMatchRoomRecord,
  MatchmakingMatchResult,
  MatchmakingTicketRecord,
  MatchmakingTicketCreationOptions,
  MatchmakingTicketMember,
  MatchmakingTicketCancellationOptions,
  MatchmakingTicketEventQueryOptions,
  PoolRow,
  TicketRow,
  NormalizedCreation,
  NormalizedMatchRoomOptions,
  NormalizedCancellation,
} from "./MatchTypes.js";

/** 60 秒後の最終検索段階にも待機時間を設けます。 */
export const DEFAULT_MATCHMAKING_TICKET_TTL_MS = 90_000;

/** 成立処理の一時的な RPC 失敗に対する初回再試行待ち時間です。 */
export const DEFAULT_MATCHMAKING_MATCH_RETRY_DELAY_MS = 1_000;

/** 成立処理の再試行待ち時間の上限です。 */
export const DEFAULT_MATCHMAKING_MATCH_MAX_RETRY_DELAY_MS = 60_000;

/** 回復不能な成立失敗と判定する最大試行回数です。 */
export const DEFAULT_MATCHMAKING_MATCH_MAX_ATTEMPTS = 8;

/** 1 対 1 対戦ルームへ割り当てる既定チームです。 */
export const DEFAULT_MATCHMAKING_MATCH_TEAM_IDS = Object.freeze([
  "blue",
  "red",
] as const);

/** Match Pool の決定的な識別子に使う区切り文字です。 */
export const MATCHMAKING_POOL_KEY_SEPARATOR = ":";

/** Match Pool の `getByName()` へ渡す決定的な識別子を作ります。 */
export function createMatchmakingPoolKey(
  pool: MatchmakingPoolKeyInput,
): string {
  if (!isRecord(pool)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const fields = [pool.gameId, pool.seasonId, pool.mode, pool.region];

  if (!fields.every(isNonEmptyString)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return fields
    .map((field) => encodeURIComponent(field))
    .join(MATCHMAKING_POOL_KEY_SEPARATOR);
}

/** 既存コードで意味が明確になる別名です。 */
export const getMatchmakingPoolKey = createMatchmakingPoolKey;
export const createMatchPoolKey = createMatchmakingPoolKey;
export const getMatchPoolName = createMatchmakingPoolKey;

/** 候補 ID から再試行で変わらない `matchId` を作ります。 */
export function createMatchmakingMatchId(candidateId: string): string {
  if (!isNonEmptyString(candidateId) || candidateId.length > 2_048) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return `match_${candidateId}`;
}

/** `matchId` から再試行で変わらない対戦 Room ID を作ります。 */
export function createMatchmakingRoomId(matchId: string): string {
  if (!isNonEmptyString(matchId) || matchId.length > 2_048) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return `room_${matchId}`;
}

export function normalizePoolInput(
  input: MatchPoolInitializationOptions | MatchmakingPool,
): {
  readonly pool: MatchmakingPool;
  readonly poolKey: string;
  readonly searchPolicyJson: string;
  readonly searchPolicyProvided: boolean;
  readonly matchRoomJson: string;
  readonly matchRoomProvided: boolean;
} {
  const candidate =
    isRecord(input) && isRecord(input["pool"]) ? input["pool"] : input;
  const pool = normalizePool(candidate);
  const searchPolicyValue =
    isRecord(input) &&
    Object.prototype.hasOwnProperty.call(input, "searchPolicy")
      ? input["searchPolicy"]
      : undefined;
  const searchPolicy = normalizeMatchmakingSearchPolicy(searchPolicyValue);
  const matchRoomValue =
    isRecord(input) && Object.prototype.hasOwnProperty.call(input, "matchRoom")
      ? input["matchRoom"]
      : undefined;
  const matchRoom = normalizeMatchmakingMatchRoomOptions(
    matchRoomValue,
    pool.teamSize ?? 1,
  );

  return {
    pool,
    poolKey: createMatchmakingPoolKey(pool),
    searchPolicyJson: JSON.stringify(searchPolicy),
    searchPolicyProvided: searchPolicyValue !== undefined,
    matchRoomJson: JSON.stringify(matchRoom),
    matchRoomProvided: matchRoomValue !== undefined,
  };
}

function normalizePool(value: unknown): MatchmakingPool {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value["id"]) ||
    !isNonEmptyString(value["gameId"]) ||
    !isNonEmptyString(value["seasonId"]) ||
    !isNonEmptyString(value["mode"]) ||
    !isNonEmptyString(value["region"])
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const maxPartySize = normalizeOptionalPartySize(value["maxPartySize"]);
  const teamSize = normalizeOptionalPartySize(value["teamSize"]);

  return Object.freeze({
    id: value["id"],
    gameId: value["gameId"],
    seasonId: value["seasonId"],
    mode: value["mode"],
    region: value["region"],
    ...(maxPartySize === undefined ? {} : { maxPartySize }),
    ...(teamSize === undefined ? {} : { teamSize }),
  });
}

export function samePool(
  row: PoolRow,
  normalized: { readonly pool: MatchmakingPool; readonly poolKey: string },
): boolean {
  return (
    row.poolId === normalized.pool.id &&
    row.poolKey === normalized.poolKey &&
    row.gameId === normalized.pool.gameId &&
    row.seasonId === normalized.pool.seasonId &&
    row.mode === normalized.pool.mode &&
    row.region === normalized.pool.region &&
    row.maxPartySize === (normalized.pool.maxPartySize ?? 1) &&
    row.teamSize === (normalized.pool.teamSize ?? 1)
  );
}

/** 保存済みの構成員 JSON を検証して復元します。 */
export function parseTicketMembers(
  value: string,
): readonly MatchmakingTicketMember[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
  return Object.freeze(
    parsed.map((member) => {
      if (
        !isRecord(member) ||
        !isNonEmptyString(member["id"]) ||
        typeof member["ratingValue"] !== "number" ||
        !Number.isFinite(member["ratingValue"])
      ) {
        throw new FlareLobbyError("CONNECTION_FAILED");
      }
      return Object.freeze({
        id: member["id"],
        ratingValue: member["ratingValue"],
      });
    }),
  );
}

/** チケットの構成員 ID 一覧を返します。1 人チケットは所有者のみです。 */
export function getTicketMemberIds(row: TicketRow): readonly string[] {
  return row.membersJson === null
    ? [row.playerId]
    : parseTicketMembers(row.membersJson).map((member) => member.id);
}

export function toPool(row: PoolRow): MatchmakingPool {
  return Object.freeze({
    id: row.poolId,
    gameId: row.gameId,
    seasonId: row.seasonId,
    mode: row.mode,
    region: row.region,
    ...(row.maxPartySize === 1 ? {} : { maxPartySize: row.maxPartySize }),
    ...(row.teamSize === 1 ? {} : { teamSize: row.teamSize }),
  });
}

function normalizeOptionalPartySize(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message:
        "maxPartySize / teamSize は 1 以上の安全な整数で指定してください。",
    });
  }
  return value;
}

export function parseSearchPolicy(
  value: string,
): NormalizedMatchmakingSearchPolicy {
  try {
    return normalizeMatchmakingSearchPolicy(JSON.parse(value));
  } catch (error) {
    if (error instanceof FlareLobbyError) {
      throw error;
    }
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
}

export function normalizeMatchmakingMatchRoomOptions(
  input: unknown = {},
  teamSize = 1,
): NormalizedMatchRoomOptions {
  if (!isRecord(input)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const settings =
    input["settings"] === undefined
      ? {}
      : normalizeJsonObject(input["settings"]);
  const metadata =
    input["metadata"] === undefined
      ? {}
      : normalizeJsonObject(input["metadata"]);
  const firstTeamIds = input["teamIds"];
  const secondTeamIds = input["teams"];

  if (
    firstTeamIds !== undefined &&
    secondTeamIds !== undefined &&
    JSON.stringify(firstTeamIds) !== JSON.stringify(secondTeamIds)
  ) {
    throw new FlareLobbyError("CONFLICT", {
      message: "teamIds と teams に異なるチームを指定できません。",
    });
  }

  const teamIdsValue =
    firstTeamIds ?? secondTeamIds ?? DEFAULT_MATCHMAKING_MATCH_TEAM_IDS;

  if (
    !Array.isArray(teamIdsValue) ||
    teamIdsValue.length !== 2 ||
    !teamIdsValue.every(isNonEmptyString)
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "対戦ルームのチームは異なる 2 件の識別子で指定してください。",
    });
  }

  const teamIds = teamIdsValue.map((teamId) => teamId.trim());

  if (
    teamIds[0] === teamIds[1] ||
    teamIds.some((teamId) => teamId.length > 128)
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "対戦ルームのチーム識別子が正しくありません。",
    });
  }

  // 既定の定員は Pool の teamSize から導出します (ADR-0005)。
  const defaultPlayers = Math.max(2, teamSize * 2);
  const maxPlayers =
    input["maxPlayers"] === undefined
      ? defaultPlayers
      : normalizePositiveSafeInteger(input["maxPlayers"], "maxPlayers");
  const minimumPlayers =
    input["minimumPlayers"] === undefined
      ? defaultPlayers
      : normalizePositiveSafeInteger(input["minimumPlayers"], "minimumPlayers");
  const requireAllPlayersReady = input["requireAllPlayersReady"] ?? false;

  if (
    typeof requireAllPlayersReady !== "boolean" ||
    maxPlayers < 2 ||
    minimumPlayers < 2 ||
    minimumPlayers > maxPlayers
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "対戦ルームのプレイヤー数設定が正しくありません。",
    });
  }

  const maxAttempts =
    input["maxAttempts"] === undefined
      ? DEFAULT_MATCHMAKING_MATCH_MAX_ATTEMPTS
      : normalizePositiveSafeInteger(input["maxAttempts"], "maxAttempts");

  return {
    settingsJson: JSON.stringify(settings),
    metadataJson: JSON.stringify(metadata),
    teamIds: Object.freeze(teamIds),
    maxPlayers,
    minimumPlayers,
    requireAllPlayersReady,
    maxAttempts,
  };
}

export function parseMatchRoomOptions(
  value: string,
): NormalizedMatchRoomOptions {
  try {
    return normalizeMatchmakingMatchRoomOptions(JSON.parse(value));
  } catch (error) {
    if (error instanceof FlareLobbyError) {
      throw error;
    }

    throw new FlareLobbyError("CONNECTION_FAILED");
  }
}

export function createMatchRoomRecord(
  matchId: string,
  candidate: MatchCandidate,
  pool: MatchmakingPool,
  options: NormalizedMatchRoomOptions,
): MatchmakingMatchRoomRecord {
  const settings = parseJsonObject(options.settingsJson);
  const configuredMetadata = parseJsonObject(options.metadataJson);
  const metadata = {
    ...configuredMetadata,
    candidateId: candidate.id,
    matchId,
    poolId: pool.id,
    gameId: pool.gameId,
    seasonId: pool.seasonId,
    mode: pool.mode,
    region: pool.region,
  };

  return deepFreeze({
    id: createMatchmakingRoomId(matchId),
    kind: "match",
    matchId,
    pool,
    settings: toMatchmakingAttributeObject(settings),
    metadata: toMatchmakingAttributeObject(metadata),
  });
}

export function createMatchRoomInitialization(
  matchId: string,
  room: MatchmakingMatchRoomRecord,
  first: TicketRow,
  second: TicketRow,
  options: NormalizedMatchRoomOptions,
): RoomInitializationOptions {
  const ticketRows = [first, second] as const;
  let participantCounter = 1;
  // パーティー単位のチケットでは、構成員全員を同じチームへ割り当てます。
  // チーム内の順序はソート済みの memberIds で確定するため、結果登録の再生でも
  // 同じ割当が再現できます (ADR-0005)。
  const participants: readonly Participant[] = ticketRows.flatMap(
    (ticket, ticketIndex) =>
      getTicketMemberIds(ticket).map((playerId) => ({
        kind: "player" as const,
        id: `participant_${matchId}_${participantCounter++}`,
        player: { id: playerId },
        teamId: options.teamIds[ticketIndex]!,
        ready: false,
      })),
  );
  const teams: readonly Team[] = options.teamIds.map((id) => ({ id }));

  return {
    room: room as unknown as MatchRoom,
    participants,
    teams,
    maxPlayers: options.maxPlayers,
    minimumPlayers: options.minimumPlayers,
    requireAllPlayersReady: options.requireAllPlayersReady,
  };
}

export function parseStoredRoomInitialization(
  value: string,
): RoomInitializationOptions {
  try {
    const parsed: unknown = JSON.parse(value);

    if (!isRecord(parsed) || !isRecord(parsed["room"])) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    return parsed as unknown as RoomInitializationOptions;
  } catch (error) {
    if (error instanceof FlareLobbyError) {
      throw error;
    }

    throw new FlareLobbyError("CONNECTION_FAILED");
  }
}

export function normalizeMatchIntentIdentifier(
  value: string | { readonly matchId?: string; readonly candidateId?: string },
): { readonly kind: "match" | "candidate"; readonly value: string } {
  if (isNonEmptyString(value)) {
    return value.startsWith("match_")
      ? { kind: "match", value }
      : { kind: "candidate", value };
  }

  if (isRecord(value)) {
    if (isNonEmptyString(value["matchId"])) {
      return { kind: "match", value: value["matchId"] };
    }

    if (isNonEmptyString(value["candidateId"])) {
      return { kind: "candidate", value: value["candidateId"] };
    }
  }

  throw new FlareLobbyError("INVALID_PAYLOAD");
}

export function normalizePositiveSafeInteger(
  value: unknown,
  fieldName: string,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: `${fieldName} は 1 以上の安全な整数で指定してください。`,
    });
  }

  return value;
}

export function getMatchSettlementErrorCode(
  error: unknown,
): FlareLobbyErrorCode {
  return error instanceof FlareLobbyError ? error.code : "CONNECTION_FAILED";
}

export function isRetryableMatchSettlementError(
  code: FlareLobbyErrorCode,
): boolean {
  return ![
    "INVALID_PAYLOAD",
    "INVALID_MESSAGE",
    "UNAUTHENTICATED",
    "FORBIDDEN",
    "ROOM_FULL",
    "ROOM_FINISHED",
    "CANCELLED",
    "UNSUPPORTED_PROTOCOL_VERSION",
    "UNKNOWN_EVENT",
  ].includes(code);
}

export function getMatchSettlementRetryDelay(attemptCount: number): number {
  const exponent = Math.max(0, Math.min(attemptCount - 1, 6));
  return Math.min(
    DEFAULT_MATCHMAKING_MATCH_RETRY_DELAY_MS * 2 ** exponent,
    DEFAULT_MATCHMAKING_MATCH_MAX_RETRY_DELAY_MS,
  );
}

export function normalizeCreation(
  options: MatchmakingTicketCreationOptions,
  pool: PoolRow,
  principal: Principal,
): NormalizedCreation {
  if (!isRecord(options)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const requestId = normalizeRequestId(options["requestId"]);
  const configuredPool = options["pool"];

  if (configuredPool !== undefined) {
    const normalizedPool = normalizePool(configuredPool);

    if (
      !samePool(pool, {
        pool: normalizedPool,
        poolKey: createMatchmakingPoolKey(normalizedPool),
      })
    ) {
      throw new FlareLobbyError("CONFLICT", {
        message: "作成要求の Match Pool が接続先の Pool と一致しません。",
      });
    }
  }

  const playerClaim = options["playerId"];

  if (playerClaim !== undefined && playerClaim !== principal.playerId) {
    throw new FlareLobbyError("FORBIDDEN");
  }

  const rating = normalizeRating(
    options["rating"],
    principal.playerId,
    pool.poolId,
  );
  const region =
    options["region"] === undefined
      ? pool.region
      : normalizeNonEmptyString(options["region"]);

  if (region !== pool.region) {
    throw new FlareLobbyError("CONFLICT", {
      message: "チケットのリージョンが Match Pool と一致しません。",
    });
  }

  const inputMethod = normalizeInputMethod(
    options["inputMethod"],
    options["inputMode"],
  );
  const searchAttributes =
    options["searchAttributes"] === undefined
      ? {}
      : normalizeJsonObject(options["searchAttributes"]);
  const requestedParty = options["party"];
  const partyId =
    isRecord(requestedParty) && isNonEmptyString(requestedParty["partyId"])
      ? requestedParty["partyId"]
      : null;
  const createdAtMs = Date.now();
  const expiresAtMs = normalizeExpiresAt(
    options["expiresAt"],
    options["ttlMs"],
    createdAtMs,
  );
  const requestPayload: JsonObject = {
    poolKey: createMatchmakingPoolKey(toPool(pool)),
    // 再送までに D1 のレートが変化しても同一要求として扱う。
    ...(options.ratingConfiguration === undefined ? { rating } : {}),
    region,
    inputMethod,
    searchAttributes,
    ...(partyId === null ? {} : { partyId }),
    ...(options.ttlMs !== undefined
      ? { ttlMs: options.ttlMs }
      : options.expiresAt !== undefined
        ? { expiresAtMs }
        : {}),
  };

  return {
    requestId,
    requestPayloadJson: JSON.stringify(requestPayload),
    ratingValue: rating,
    region,
    inputMethod,
    searchAttributesJson: JSON.stringify(searchAttributes),
    expiresAtMs,
    createdAtMs,
  };
}

export function normalizeCancellation(
  options: MatchmakingTicketCancellationOptions,
): NormalizedCancellation {
  if (!isRecord(options)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const ticketId = normalizeTicketId(options["ticketId"]);
  const requestId =
    options["requestId"] === undefined
      ? null
      : normalizeRequestId(options["requestId"]);
  const requestPayload =
    options["requestPayload"] === undefined
      ? { ticketId }
      : options["requestPayload"];

  if (!isJsonValue(requestPayload)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return {
    ticketId,
    requestId,
    requestPayloadJson: JSON.stringify(requestPayload),
  };
}

export function normalizeCandidate(
  value: unknown,
  pool: PoolRow,
): MatchCandidate {
  if (!isRecord(value)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const candidateId = normalizeNonEmptyString(value["id"]);
  const ticketIdsValue = value["ticketIds"];

  if (
    !Array.isArray(ticketIdsValue) ||
    ticketIdsValue.length !== 2 ||
    !ticketIdsValue.every(isNonEmptyString) ||
    ticketIdsValue[0] === ticketIdsValue[1]
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const firstTicketId = ticketIdsValue[0];
  const secondTicketId = ticketIdsValue[1];

  if (!isNonEmptyString(firstTicketId) || !isNonEmptyString(secondTicketId)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const candidatePool = normalizePool(value["pool"]);

  if (
    !samePool(pool, {
      pool: candidatePool,
      poolKey: createMatchmakingPoolKey(candidatePool),
    })
  ) {
    throw new FlareLobbyError("CONFLICT", {
      message: "候補の Match Pool が接続先の Pool と一致しません。",
    });
  }

  const createdAtValue = value["createdAt"];
  const createdAt = isTimestamp(createdAtValue)
    ? createdAtValue
    : new Date().toISOString();

  return deepFreeze({
    id: candidateId,
    pool: candidatePool,
    ticketIds: [firstTicketId, secondTicketId] as const,
    createdAt,
  });
}

export function normalizeMatchResult(
  value: unknown,
  pool: PoolRow,
): MatchmakingMatchResult {
  if (!isRecord(value)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const matchId = normalizeNonEmptyString(value["matchId"]);
  const candidate = normalizeCandidate(value["candidate"], pool);
  const room = normalizeMatchRoom(value["room"], pool);
  const createdAt = isTimestamp(value["createdAt"])
    ? value["createdAt"]
    : new Date().toISOString();

  return deepFreeze({ matchId, candidate, room, createdAt });
}

export function normalizeMatchRoom(
  value: unknown,
  pool: PoolRow,
): MatchmakingMatchRoomRecord {
  if (!isRecord(value) || value["kind"] !== "match") {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  const roomPool = normalizePool(value["pool"]);

  if (
    !samePool(pool, {
      pool: roomPool,
      poolKey: createMatchmakingPoolKey(roomPool),
    })
  ) {
    throw new FlareLobbyError("CONFLICT", {
      message: "成立結果の Room が Match Pool と一致しません。",
    });
  }

  return deepFreeze({
    id: normalizeNonEmptyString(value["id"]),
    kind: "match",
    matchId: normalizeNonEmptyString(value["matchId"]),
    pool: roomPool,
    settings: toMatchmakingAttributeObject(
      normalizeJsonObject(value["settings"]),
    ),
    metadata: toMatchmakingAttributeObject(
      normalizeJsonObject(value["metadata"]),
    ),
  });
}

function normalizeRating(
  value: unknown,
  playerId: string,
  poolId: string,
): number {
  const ratingValue =
    typeof value === "number"
      ? value
      : isRecord(value)
        ? value["value"]
        : undefined;

  if (
    typeof ratingValue !== "number" ||
    !Number.isFinite(ratingValue) ||
    !Number.isSafeInteger(ratingValue)
  ) {
    throw new FlareLobbyError("INVALID_PAYLOAD", {
      message: "レーティングは安全な整数で指定してください。",
    });
  }

  if (isRecord(value)) {
    const ratingPlayerId = value["playerId"];
    const ratingPoolId = value["poolId"];

    if (
      (ratingPlayerId !== undefined && ratingPlayerId !== playerId) ||
      (ratingPoolId !== undefined && ratingPoolId !== poolId)
    ) {
      throw new FlareLobbyError("CONFLICT", {
        message: "レーティングの主体または Pool が一致しません。",
      });
    }
  }

  return ratingValue;
}

function normalizeInputMethod(
  inputMethod: unknown,
  inputMode: unknown,
): string {
  if (
    inputMethod !== undefined &&
    inputMode !== undefined &&
    inputMethod !== inputMode
  ) {
    throw new FlareLobbyError("CONFLICT", {
      message: "inputMethod と inputMode に異なる値を指定できません。",
    });
  }

  const value = inputMethod ?? inputMode ?? "unknown";
  const normalized = normalizeNonEmptyString(value);

  if (normalized.length > 128) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return normalized;
}

function normalizeExpiresAt(
  expiresAt: unknown,
  ttlMs: unknown,
  now: number,
): number {
  if (expiresAt !== undefined && ttlMs !== undefined) {
    throw new FlareLobbyError("CONFLICT", {
      message: "expiresAt と ttlMs は同時に指定できません。",
    });
  }

  if (expiresAt !== undefined) {
    if (typeof expiresAt === "number") {
      if (!isSafeTimestamp(expiresAt)) {
        throw new FlareLobbyError("INVALID_PAYLOAD");
      }
      return expiresAt;
    }

    if (isTimestamp(expiresAt)) {
      const value = Date.parse(expiresAt);
      if (!isSafeTimestamp(value)) {
        throw new FlareLobbyError("INVALID_PAYLOAD");
      }
      return value;
    }

    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  if (ttlMs !== undefined) {
    if (!isSafeTimestamp(ttlMs)) {
      throw new FlareLobbyError("INVALID_PAYLOAD");
    }

    const value = now + ttlMs;
    if (!isSafeTimestamp(value)) {
      throw new FlareLobbyError("INVALID_PAYLOAD");
    }
    return value;
  }

  const defaultExpiry = now + DEFAULT_MATCHMAKING_TICKET_TTL_MS;
  if (!isSafeTimestamp(defaultExpiry)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }
  return defaultExpiry;
}

export function normalizeEventQuery(
  options: MatchmakingTicketEventQueryOptions,
): {
  readonly ticketId: string;
  readonly afterSequence: number;
} {
  if (!isRecord(options)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return {
    ticketId: normalizeTicketId(options["ticketId"]),
    afterSequence: parseAfterSequence(options["afterSequence"]),
  };
}

function normalizeRequestId(value: unknown): string {
  if (!isNonEmptyString(value) || value.length > 1_024) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }
  return value;
}

export function normalizeTicketId(value: unknown): string {
  if (!isNonEmptyString(value) || value.length > 256) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }
  return value;
}

function normalizeNonEmptyString(value: unknown): string {
  if (!isNonEmptyString(value) || value.length > 1_024) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }
  return value;
}

function normalizeJsonObject(value: unknown): JsonObject {
  if (!isJsonObject(value)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }
  return deepFreeze(value);
}

/**
 * Cloudflare RPC の構造的な直列化型が再帰 JSON 型で深くなりすぎないよう、
 * 公開する境界型へ変換します。保存値と実行時の payload は JsonObject のままです。
 */
export function toMatchmakingAttributeObject(
  value: JsonObject,
): MatchmakingAttributeObject {
  return value as unknown as MatchmakingAttributeObject;
}

export function parseJsonObject(value: string): JsonObject {
  try {
    const parsed: unknown = JSON.parse(value);
    return normalizeJsonObject(parsed);
  } catch (error) {
    if (error instanceof FlareLobbyError) {
      throw error;
    }
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
}

export function parseStoredTicketResult(
  value: string,
): MatchmakingTicketRecord {
  try {
    const parsed: unknown = JSON.parse(value);

    if (
      !isRecord(parsed) ||
      !isNonEmptyString(parsed["id"]) ||
      !isMatchmakingTicketStatus(parsed["status"]) ||
      !isRecord(parsed["pool"]) ||
      !isRecord(parsed["player"]) ||
      !isNonEmptyString(parsed["player"]["id"])
    ) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    return deepFreeze(parsed as unknown as MatchmakingTicketRecord);
  } catch (error) {
    if (error instanceof FlareLobbyError) {
      throw error;
    }
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
}

export function parseCandidate(value: string): MatchCandidate {
  try {
    const parsed: unknown = JSON.parse(value);

    if (!isRecord(parsed)) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const pool = normalizePool(parsed["pool"]);
    const ticketIds = parsed["ticketIds"];

    if (
      !isNonEmptyString(parsed["id"]) ||
      !Array.isArray(ticketIds) ||
      ticketIds.length !== 2 ||
      !ticketIds.every(isNonEmptyString) ||
      !isTimestamp(parsed["createdAt"])
    ) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const firstTicketId = ticketIds[0];
    const secondTicketId = ticketIds[1];

    if (!isNonEmptyString(firstTicketId) || !isNonEmptyString(secondTicketId)) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    return deepFreeze({
      id: parsed["id"],
      pool,
      ticketIds: [firstTicketId, secondTicketId] as const,
      createdAt: parsed["createdAt"],
    });
  } catch (error) {
    if (error instanceof FlareLobbyError) {
      throw error;
    }
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
}

export function parseMatchResult(value: string): MatchmakingMatchResult {
  try {
    const parsed: unknown = JSON.parse(value);

    if (!isRecord(parsed)) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const candidate = parseCandidate(JSON.stringify(parsed["candidate"]));
    const roomValue = parsed["room"];

    if (
      !isNonEmptyString(parsed["matchId"]) ||
      !isRecord(roomValue) ||
      roomValue["kind"] !== "match" ||
      !isNonEmptyString(roomValue["id"]) ||
      !isNonEmptyString(roomValue["matchId"]) ||
      !isTimestamp(parsed["createdAt"])
    ) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const roomPool = normalizePool(roomValue["pool"]);
    const room = {
      id: roomValue["id"],
      kind: "match" as const,
      matchId: roomValue["matchId"],
      pool: roomPool,
      settings: toMatchmakingAttributeObject(
        normalizeJsonObject(roomValue["settings"]),
      ),
      metadata: toMatchmakingAttributeObject(
        normalizeJsonObject(roomValue["metadata"]),
      ),
    };

    return deepFreeze({
      matchId: parsed["matchId"],
      candidate,
      room,
      createdAt: parsed["createdAt"],
    });
  } catch (error) {
    if (error instanceof FlareLobbyError) {
      throw error;
    }
    throw new FlareLobbyError("CONNECTION_FAILED");
  }
}

export function parseAfterSequence(value: unknown): number {
  if (value === undefined || value === null || value === "") {
    return 0;
  }

  if (typeof value === "string" && /^\d+$/u.test(value)) {
    const parsed = Number(value);
    return isSafeTimestamp(parsed) ? parsed : invalidSequence();
  }

  if (isSafeTimestamp(value)) {
    return value;
  }

  return invalidSequence();
}

function invalidSequence(): never {
  throw new FlareLobbyError("INVALID_PAYLOAD");
}

export function isGatewayPrincipalEnvelope(
  value: unknown,
): value is GatewayPrincipalEnvelope {
  return isRecord(value) && isNonEmptyString(value["token"]);
}

function isMatchmakingTicketStatus(
  value: unknown,
): value is MatchmakingTicketStatus {
  return (
    value === "creating" ||
    value === "waiting" ||
    value === "reserved" ||
    value === "matched" ||
    value === "cancelled" ||
    value === "expired"
  );
}

function isJsonValue(
  value: unknown,
  ancestors = new Set<object>(),
): value is JsonValue {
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

  if (typeof value !== "object") {
    return false;
  }

  if (ancestors.has(value)) {
    return false;
  }

  ancestors.add(value);

  try {
    if (Array.isArray(value)) {
      return value.every((item) => isJsonValue(item, ancestors));
    }

    return Object.values(value as Record<string, unknown>).every((item) =>
      isJsonValue(item, ancestors),
    );
  } finally {
    ancestors.delete(value);
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  return Object.values(value).every((item) => isJsonValue(item));
}

export function isRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSafeTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isTimestamp(value: unknown): value is Timestamp {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function normalizeNow(value: unknown): number {
  const now = value === undefined ? Date.now() : value;
  if (!isSafeTimestamp(now)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }
  return now;
}

export function normalizeSearchNow(
  value: number | Timestamp | undefined,
): number {
  if (value === undefined) {
    return Date.now();
  }

  if (typeof value === "number") {
    return normalizeNow(value);
  }

  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new FlareLobbyError("INVALID_PAYLOAD");
  }

  return normalizeNow(parsed);
}

export function deepFreeze<TValue>(value: TValue): TValue {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) {
    return value;
  }

  Object.freeze(value);

  for (const child of Object.values(value)) {
    deepFreeze(child);
  }

  return value;
}

/**
 * ELO の差分と同じ「0.5 はゼロから遠い方向へ丸める」規則で整数化します。
 * レートは非負のため実質的に切り上げです (ADR-0005)。
 */
export function roundHalfAwayFromZero(value: number): number {
  const rounded = value < 0 ? Math.ceil(value - 0.5) : Math.floor(value + 0.5);
  return Object.is(rounded, -0) ? 0 : rounded;
}
