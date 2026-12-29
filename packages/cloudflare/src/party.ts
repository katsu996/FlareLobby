import {
  PartyPersistence,
  migratePartySchema,
  parseReplayLeaveResult,
  parseReplayDissolveResult,
} from "./party/PartyPersistence.js";
import {
  normalizeCreation,
  normalizeInvite,
  normalizeInviteAcceptance,
  normalizeOptionalRequestIdOperation,
  normalizeLeadershipTransfer,
  normalizeNonNegativeSafeInteger,
  parseAfterQueryValue,
  isNonEmptyString,
} from "./party/PartyInput.js";
export { DEFAULT_PARTY_MAX_SIZE } from "./party/PartyInput.js";
import { DurableObject } from "cloudflare:workers";

import { FlareLobbyError, isSafeTimestamp } from "@flarelobby/core";
import type {
  PlayerId,
  Principal,
  Revision,
  Timestamp,
} from "@flarelobby/core";

import {
  FLARE_LOBBY_WEBSOCKET_PROTOCOL,
  createErrorResponse,
  readGatewayToken,
  verifyGatewayPrincipalEnvelope,
} from "./security.js";
import type { GatewayPrincipalEnvelope } from "./security.js";
import { hasWebSocketProtocol } from "./room.js";

/** 招待トークンの既定有効期間（ミリ秒）です。 */
export const DEFAULT_PARTY_INVITE_TTL_MS = 10 * 60 * 1_000;

/** 無活動パーティーを掃除するまでの既定待機時間（ミリ秒）です。 */
export const DEFAULT_PARTY_IDLE_TTL_MS = 24 * 60 * 60 * 1_000;

/** パーティーのメンバー役割です。リーダーは常にちょうど 1 人です。 */
export type PartyMemberRole = "leader" | "member";

/** パーティーのメンバーです。 */
export interface PartyMember {
  readonly playerId: PlayerId;
  readonly role: PartyMemberRole;
  readonly joinedAt: Timestamp;
}

/** パーティーへの未使用招待です。単一用途トークンを持ちます。 */
export interface PartyInvite {
  readonly playerId: PlayerId;
  /** 招待受諾でだけ提示する単一用途トークンです。 */
  readonly token: string;
  readonly expiresAt: Timestamp;
  readonly createdAt: Timestamp;
}

/** パーティーの現在状態です。 */
export interface PartySnapshot {
  readonly partyId: string;
  readonly revision: Revision;
  readonly maxPartySize: number;
  readonly members: readonly PartyMember[];
  readonly invites: readonly PartyInvite[];
  /** 待機中のマッチングチケットによる構成変更の凍結状態です。 */
  readonly queuedTicket: {
    readonly ticketId: string;
    readonly poolKey: string;
  } | null;
  readonly createdAt: Timestamp;
  readonly updatedAt: Timestamp;
}

/** パーティーの状態変更イベントです。 */
export interface PartyEvent {
  readonly sequence: number;
  readonly partyRevision: Revision;
  readonly type:
    | "created"
    | "member_joined"
    | "member_left"
    | "leader_transferred"
    | "invite_created"
    | "invite_expired"
    | "queue_started"
    | "queue_ended"
    | "dissolved";
  readonly snapshot: PartySnapshot;
  readonly occurredAt: Timestamp;
}

/** `createParty()` の入力です。 */
export interface PartyCreationOptions {
  readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  readonly requestId: string;
  /** 省略時は `DEFAULT_PARTY_MAX_SIZE` を使います。 */
  readonly maxPartySize?: number;
}

/** `inviteMember()` の入力です。 */
export interface PartyInviteOptions {
  readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  readonly requestId: string;
  readonly playerId: string;
  /** 省略時は `DEFAULT_PARTY_INVITE_TTL_MS` を使います。 */
  readonly ttlMs?: number;
}

/** `acceptInvite()` の入力です。 */
export interface PartyInviteAcceptanceOptions {
  readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  readonly requestId: string;
  readonly token: string;
}

/** `leaveParty()`・`transferLeadership()`・`dissolveParty()` の共通入力です。 */
export interface PartyOperationOptions {
  readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  readonly requestId?: string;
}

/** `transferLeadership()` の入力です。 */
export interface PartyLeadershipTransferOptions extends PartyOperationOptions {
  readonly requestId: string;
  readonly playerId: string;
}

/** Match Pool Durable Object から呼び出す、キュー投入時の凍結要求です。 */
export interface PartyQueueStartOptions {
  readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  readonly ticketId: string;
  readonly poolKey: string;
}

/** キュー投入の凍結結果です。チケットはこの構成と `partyRevision` で凍結されます。 */
export interface PartyQueueStartResult {
  readonly leaderPlayerId: PlayerId;
  readonly memberIds: readonly PlayerId[];
  readonly partyRevision: Revision;
}

/** Match Pool チケットのキャンセルに必要な最小のスタブ契約です。 */
interface MatchPoolCancellationStub {
  cancelTicket(options: {
    gatewayPrincipal: GatewayPrincipalEnvelope;
    ticketId: string;
  }): Promise<unknown>;
}

/**
 * 1 パーティーを 1 Durable Object として扱う SQLite-backed Durable Object です。
 *
 * 識別単位は `partyId` であり、Match Pool から独立した正本を持ちます
 * (ADR-0005)。すべての状態変更はパーティー単位の単調な `revision` を進め、
 * `requestId` 再生セマンティクスを Match Pool と同じ規則で持ちます。
 */
export class PartyDurableObject extends DurableObject<Env> {
  private readonly store: PartyPersistence;
  public constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new PartyPersistence(ctx.storage.sql, this.partyName);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.transactionSync(() => {
        migratePartySchema(this.ctx.storage.sql);
        this.store.purgeCommands(Date.now());
      });
      const expiry = this.store.nextCommandExpiry();
      if (
        expiry !== null &&
        expiry < ((await this.ctx.storage.getAlarm()) ?? Infinity)
      ) {
        await this.ctx.storage.setAlarm(expiry);
      }
    });
  }

  /** Gateway の署名済み主体だけを受け入れます。 */
  public async resolveGatewayPrincipal(
    gatewayPrincipal: GatewayPrincipalEnvelope,
  ): Promise<Principal | null> {
    return verifyGatewayPrincipal(gatewayPrincipal, this.env);
  }

  /** パーティーを作成し、呼び出し主体をリーダーへ登録します。 */
  public async createParty(
    options: PartyCreationOptions,
  ): Promise<PartySnapshot> {
    const principal = await requireGatewayPrincipal(options, this.env);
    return this.serializeMembership(() =>
      this.createForPrincipal(options, principal),
    );
  }

  private async createForPrincipal(
    options: PartyCreationOptions,
    principal: Principal,
  ): Promise<PartySnapshot> {
    const normalized = normalizeCreation(options);

    const replayed = this.store.readProcessedCommand(
      "party.create",
      principal,
      normalized,
    );
    if (replayed !== undefined) {
      return JSON.parse(replayed.resultJson) as PartySnapshot;
    }

    if (this.store.readStateRow() !== undefined) {
      throw new FlareLobbyError("CONFLICT", {
        message: "この識別子のパーティーは既に存在します。",
      });
    }

    await this.claimMembership(principal.playerId, this.partyName);

    const now = Date.now();
    const snapshot = this.commitChange(
      () => {
        this.store.createParty(
          normalized.maxPartySize,
          principal.playerId,
          now,
        );
        return this.appendEvent("created", now);
      },
      { command: "party.create", playerId: principal.playerId, normalized },
    );
    await this.synchronizeAlarm();
    return snapshot;
  }

  /** リーダーが新しいメンバーへ単一用途トークン付きの招待を発行します。 */
  public async inviteMember(options: PartyInviteOptions): Promise<PartyInvite> {
    const principal = await requireGatewayPrincipal(options, this.env);
    const normalized = normalizeInvite(options);

    const replayed = this.store.readProcessedCommand(
      "party.invite",
      principal,
      normalized,
    );
    if (replayed !== undefined) {
      return JSON.parse(replayed.resultJson) as PartyInvite;
    }

    this.requireLeader(principal.playerId);
    if (
      this.store
        .readMemberRows()
        .some((row) => row.playerId === normalized.invitedPlayerId)
    ) {
      throw new FlareLobbyError("CONFLICT", {
        message: "既にメンバーである主体へ招待を発行できません。",
      });
    }

    // 未使用かつ期限内の招待は上書きせず再利用します (ADR-0005)。
    const existingInvite = this.store.readActiveInvite(
      normalized.invitedPlayerId,
    );
    if (existingInvite !== null) {
      this.store.recordProcessedCommand({
        requestId: normalized.requestId,
        command: "party.invite",
        playerId: principal.playerId,
        payloadJson: normalized.payloadJson,
        resultJson: JSON.stringify(existingInvite),
        createdAt: Date.now(),
      });
      await this.synchronizeAlarm();
      return existingInvite;
    }

    const now = Date.now();
    const expiresAtMs = now + (normalized.ttlMs ?? DEFAULT_PARTY_INVITE_TTL_MS);
    if (!isSafeTimestamp(expiresAtMs))
      throw new FlareLobbyError("INVALID_PAYLOAD");
    const invite: PartyInvite = Object.freeze({
      playerId: normalized.invitedPlayerId,
      token: crypto.randomUUID(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      createdAt: new Date(now).toISOString(),
    });
    this.commitChange(
      () => {
        this.store.saveInvite(invite);
        this.store.bumpRevision(now);
        return this.appendEvent("invite_created", now);
      },
      {
        command: "party.invite",
        playerId: principal.playerId,
        normalized,
        result: invite,
      },
    );
    await this.synchronizeAlarm();
    return invite;
  }

  /** 有効な招待トークンを提示した主体がパーティーへ参加します。 */
  public async acceptInvite(
    options: PartyInviteAcceptanceOptions,
  ): Promise<PartySnapshot> {
    const principal = await requireGatewayPrincipal(options, this.env);
    return this.serializeMembership(() =>
      this.acceptForPrincipal(options, principal),
    );
  }

  private async acceptForPrincipal(
    options: PartyInviteAcceptanceOptions,
    principal: Principal,
  ): Promise<PartySnapshot> {
    const normalized = normalizeInviteAcceptance(options);

    const replayed = this.store.readProcessedCommand(
      "party.accept",
      principal,
      normalized,
    );
    if (replayed !== undefined) {
      return JSON.parse(replayed.resultJson) as PartySnapshot;
    }

    const state = this.store.requireState();
    if (state.queuedTicketId !== null) {
      throw new FlareLobbyError("CONFLICT", {
        message: "マッチング待機中のパーティーへ参加できません。",
      });
    }

    const invite = this.store.readInviteByToken(normalized.token);
    if (
      invite === undefined ||
      invite.usedAtMs !== null ||
      invite.playerId !== principal.playerId ||
      invite.expiresAtMs <= Date.now()
    ) {
      throw new FlareLobbyError("FORBIDDEN", {
        message: "招待トークンが無効または期限切れです。",
      });
    }

    const memberRows = this.store.readMemberRows();
    if (memberRows.some((row) => row.playerId === principal.playerId)) {
      throw new FlareLobbyError("CONFLICT", {
        message: "既にこのパーティーのメンバーです。",
      });
    }
    if (memberRows.length >= state.maxPartySize) {
      throw new FlareLobbyError("ROOM_FULL", {
        message: "パーティーが満員です。",
      });
    }

    await this.claimMembership(principal.playerId, this.partyName);

    const now = Date.now();
    const snapshot = this.commitChange(
      () => {
        this.store.acceptInvite(principal.playerId, normalized.token, now);
        this.store.bumpRevision(now);
        return this.appendEvent("member_joined", now);
      },
      { command: "party.accept", playerId: principal.playerId, normalized },
    );
    await this.synchronizeAlarm();
    return snapshot;
  }

  /**
   * 呼び出し主体がパーティーから退出します。
   *
   * リーダーの退出では解散せず、残存メンバーの中で最古参のメンバーへ権限が
   * 移ります。メンバー数が 2 未満になった時点で自動解散します (ADR-0005)。
   * マッチング待機中は構成変更を拒否します。
   */
  public async leaveParty(
    options: PartyOperationOptions,
  ): Promise<PartySnapshot | null> {
    const principal = await requireGatewayPrincipal(options, this.env);
    const normalized = normalizeOptionalRequestIdOperation(options);

    const replayed = this.store.readProcessedCommand(
      "party.leave",
      principal,
      normalized,
    );
    if (replayed !== undefined) {
      return parseReplayLeaveResult(replayed.resultJson);
    }

    const state = this.store.requireState();
    if (state.queuedTicketId !== null) {
      throw new FlareLobbyError("CONFLICT", {
        message:
          "マッチング待機中は退出できません。先にチケットをキャンセルしてください。",
      });
    }

    const memberRows = this.store.readMemberRows();
    if (!memberRows.some((row) => row.playerId === principal.playerId)) {
      throw new FlareLobbyError("CONFLICT", {
        message: "このパーティーのメンバーではありません。",
      });
    }

    const leavingPlayerId = principal.playerId;
    const wasLeader =
      memberRows.find((row) => row.playerId === leavingPlayerId)?.role ===
      "leader";
    const remaining = memberRows.length - 1;
    const snapshot = this.commitChange(
      () => {
        if (remaining < 2) return this.dissolveInternal();
        this.store.removeMember(leavingPlayerId);
        if (wasLeader) {
          // リーダーの自発的退出では解散せず、最古参メンバーへ権限を移譲します
          // (ADR-0005)。readMemberRows() は参加時刻の昇順で返します。
          const nextLeader = memberRows.find(
            (member) => member.playerId !== leavingPlayerId,
          );
          if (nextLeader !== undefined) {
            this.store.updateLeader(nextLeader.playerId);
          }
        }
        const now = Date.now();
        this.store.bumpRevision(now);
        return this.appendEvent("member_left", now);
      },
      {
        command: "party.leave",
        playerId: leavingPlayerId,
        normalized,
        ...(remaining < 2 ? { result: { dissolved: true } } : {}),
      },
    );
    await this.flushMembershipReleases();
    return remaining < 2 ? null : snapshot;
  }

  /** リーダー権限を別のメンバーへ移譲します。 */
  public async transferLeadership(
    options: PartyLeadershipTransferOptions,
  ): Promise<PartySnapshot> {
    const principal = await requireGatewayPrincipal(options, this.env);
    const normalized = normalizeLeadershipTransfer(options);

    const replayed = this.store.readProcessedCommand(
      "party.transfer",
      principal,
      normalized,
    );
    if (replayed !== undefined) {
      return JSON.parse(replayed.resultJson) as PartySnapshot;
    }

    this.requireLeader(principal.playerId);
    if (this.store.requireState().queuedTicketId !== null)
      throw new FlareLobbyError("CONFLICT", {
        message: "待機中はリーダーを移譲できません。",
      });
    const target = this.store
      .readMemberRows()
      .find((row) => row.playerId === normalized.targetPlayerId);
    if (target === undefined || target.role === "leader") {
      throw new FlareLobbyError("INVALID_PAYLOAD", {
        message: "移譲先はリーダー以外のメンバーで指定してください。",
      });
    }

    const now = Date.now();
    const snapshot = this.commitChange(
      () => {
        this.store.updateLeader(normalized.targetPlayerId);
        this.store.bumpRevision(now);
        return this.appendEvent("leader_transferred", now);
      },
      { command: "party.transfer", playerId: principal.playerId, normalized },
    );
    await this.synchronizeAlarm();
    return snapshot;
  }

  /**
   * リーダーがパーティーを解散します。
   *
   * 待機チケットがある場合は、同じ主体の署名でチケットをキャンセルしてから
   * 解散します (ADR-0005)。解散後のスナップショットを返します。
   */
  public async dissolveParty(
    options: PartyOperationOptions,
  ): Promise<PartySnapshot> {
    const principal = await requireGatewayPrincipal(options, this.env);
    const normalized = normalizeOptionalRequestIdOperation(options);

    const replayed = this.store.readProcessedCommand(
      "party.dissolve",
      principal,
      normalized,
    );
    if (replayed !== undefined) {
      return parseReplayDissolveResult(replayed.resultJson);
    }

    this.requireLeader(principal.playerId);
    const state = this.store.requireState();

    if (state.queuedTicketId !== null && state.queuedPoolKey !== null) {
      const poolStub = this.env.FLARE_LOBBY_MATCH_POOLS.getByName(
        state.queuedPoolKey,
      ) as unknown as MatchPoolCancellationStub;
      // reserved や通信障害は成功扱いせず、構成を凍結したまま再試行を許す。
      await poolStub.cancelTicket({
        gatewayPrincipal: options.gatewayPrincipal,
        ticketId: state.queuedTicketId,
      });
      this.requireLeader(principal.playerId);
      const queued = this.store.requireState().queuedTicketId;
      if (queued !== null && queued !== state.queuedTicketId)
        throw new FlareLobbyError("CONFLICT");
    }

    const snapshot = this.commitChange(() => this.dissolveInternal(), {
      command: "party.dissolve",
      playerId: principal.playerId,
      normalized,
    });
    await this.flushMembershipReleases();
    return snapshot;
  }

  /** 現在のパーティースナップショットを返します。存在しない場合は `null` です。 */
  public async getSnapshot(options: {
    readonly gatewayPrincipal: GatewayPrincipalEnvelope;
  }): Promise<PartySnapshot | null> {
    const principal = await requireGatewayPrincipal(options, this.env);
    if (this.store.readStateRow() === undefined) {
      return null;
    }
    if (!this.isMember(principal.playerId)) {
      throw new FlareLobbyError("FORBIDDEN");
    }
    return this.store.requireSnapshot();
  }

  /** イベント履歴を返します。メンバー全員が自分の主体で取得できます。 */
  public async getEvents(options: {
    readonly gatewayPrincipal: GatewayPrincipalEnvelope;
    readonly afterSequence?: number;
  }): Promise<readonly PartyEvent[]> {
    const principal = await requireGatewayPrincipal(options, this.env);
    if (!this.isMember(principal.playerId)) {
      throw new FlareLobbyError("FORBIDDEN");
    }
    const afterSequence =
      options.afterSequence === undefined
        ? 0
        : normalizeNonNegativeSafeInteger(
            options.afterSequence,
            "afterSequence",
          );
    return this.store.readEvents(afterSequence);
  }

  /**
   * Match Pool からのキュー投入を受け付け、構成変更を凍結します。
   *
   * リーダーだけがキュー投入でき、現在の `revision` を返します。以降、
   * チケットが終端状態になるまで参加・退出・招待受諾を拒否します (ADR-0005)。
   */
  public async beginQueueTicket(
    options: PartyQueueStartOptions,
  ): Promise<PartyQueueStartResult> {
    const principal = await requireGatewayPrincipal(options, this.env);
    if (
      !isNonEmptyString(options.ticketId) ||
      !isNonEmptyString(options.poolKey)
    ) {
      throw new FlareLobbyError("INVALID_PAYLOAD");
    }

    const memberRows = this.store.readMemberRows();
    const self = memberRows.find((row) => row.playerId === principal.playerId);
    if (self === undefined || self.role !== "leader") {
      throw new FlareLobbyError("FORBIDDEN", {
        message: "パーティーのキュー投入はリーダーだけが行えます。",
      });
    }

    const queued = this.store.readStateRow()?.queuedTicketId ?? null;
    if (queued !== null) {
      if (queued !== options.ticketId) {
        throw new FlareLobbyError("CONFLICT", {
          message: "このパーティーは既にマッチング待機中です。",
        });
      }
      return {
        leaderPlayerId: principal.playerId,
        memberIds: sortedMemberIds(memberRows),
        partyRevision: this.store.requireState().revision,
      };
    }

    const now = Date.now();
    const snapshot = this.commitChange(() => {
      this.store.setQueue(options.ticketId, options.poolKey, now);
      this.store.bumpRevision(now);
      return this.appendEvent("queue_started", now);
    });
    await this.synchronizeAlarm();

    return {
      leaderPlayerId: principal.playerId,
      memberIds: sortedMemberIds(snapshot.members),
      partyRevision: snapshot.revision,
    };
  }

  /** チケットの終端状態を受けて凍結を解除します。冪等です。 */
  public async endQueueTicket(options: {
    readonly ticketId: string;
  }): Promise<void> {
    if (!isNonEmptyString(options?.ticketId)) {
      throw new FlareLobbyError("INVALID_PAYLOAD");
    }
    const state = this.store.readStateRow();
    if (state === undefined || state.queuedTicketId !== options.ticketId) {
      return;
    }
    const now = Date.now();
    this.commitChange(() => {
      this.store.setQueue(null, null, now);
      this.store.bumpRevision(now);
      return this.appendEvent("queue_ended", now);
    });
    await this.synchronizeAlarm();
  }

  /** Alarm は期限切れ招待の掃除と無活動パーティーの削除を行います。 */
  public override async alarm(): Promise<void> {
    const now = Date.now();
    const event = this.ctx.storage.transactionSync(() => {
      this.store.purgeCommands(now);
      const expired = this.store.purgeInvites(now);
      const state = this.store.readStateRow();
      if (
        state !== undefined &&
        state.queuedTicketId === null &&
        state.updatedAt + DEFAULT_PARTY_IDLE_TTL_MS <= now
      ) {
        return this.dissolveInternal();
      }
      if (state && expired) {
        this.store.bumpRevision(state.updatedAt);
        return this.appendEvent("invite_expired", now);
      }
      return null;
    });
    if (event) this.notifyPartyEvent(event);
    await this.flushMembershipReleases();
  }

  /** パーティーイベント接続の WebSocket 受け口です。メンバー全員が開けます。 */
  public override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const token = readGatewayToken(request);
    if (token === null) {
      return createErrorResponse(new FlareLobbyError("UNAUTHENTICATED"));
    }
    const principal = await this.resolveGatewayPrincipal({ token });
    if (principal === null) {
      return createErrorResponse(new FlareLobbyError("UNAUTHENTICATED"));
    }
    if (!this.isMember(principal.playerId)) {
      return createErrorResponse(new FlareLobbyError("FORBIDDEN"));
    }
    const afterSequence = parseAfterQueryValue(url.searchParams.get("after"));
    if (afterSequence === null) {
      return createErrorResponse(new FlareLobbyError("INVALID_PAYLOAD"));
    }
    const events = this.store.readEvents(afterSequence);
    const wantsWebSocket =
      request.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (!wantsWebSocket) {
      return Response.json({ events });
    }

    if (!hasWebSocketProtocol(request)) {
      return createErrorResponse(new FlareLobbyError("INVALID_MESSAGE"));
    }

    const pair = new WebSocketPair();
    pair[1].serializeAttachment(principal.playerId);
    this.ctx.acceptWebSocket(pair[1], ["party"]);
    for (const event of events) {
      pair[1].send(JSON.stringify(event));
    }
    return new Response(null, {
      status: 101,
      headers: {
        "Sec-WebSocket-Protocol": FLARE_LOBBY_WEBSOCKET_PROTOCOL,
      },
      webSocket: pair[0],
    });
  }

  private get partyName(): string {
    return this.ctx.id.name ?? this.ctx.id.toString();
  }

  // 所属 DO の応答を待つ間も参加枠を保護し、通常の業務エラーで DO を再起動させない。
  private async serializeMembership<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    const result = await this.ctx.blockConcurrencyWhile(async () => {
      try {
        return { value: await operation() };
      } catch (error) {
        return { error };
      }
    });
    if ("error" in result) throw result.error;
    return result.value;
  }

  private async claimMembership(
    playerId: string,
    nextPartyId: string,
  ): Promise<void> {
    // 外部 claim 前に補償を予約。途中で停止した場合も所属先が一致するときだけ解除する。
    this.store.queueMembershipRelease(playerId);
    await this.synchronizeAlarm();
    const registry = this.env.FLARE_LOBBY_PARTY_MEMBERSHIPS.getByName(playerId);
    const claimed = await registry.claim(playerId, null, nextPartyId);
    if (!claimed) {
      throw new FlareLobbyError("CONFLICT", {
        message: "この主体は既に別のパーティーに所属しています。",
      });
    }
  }

  private async flushMembershipReleases(): Promise<void> {
    await this.serializeMembership(async () => {
      await this.synchronizeAlarm();
      const pending = this.store.pendingReleases(64);
      for (const { playerId } of pending) {
        try {
          if (!this.isMember(playerId))
            await this.env.FLARE_LOBBY_PARTY_MEMBERSHIPS.getByName(
              playerId,
            ).release(playerId, this.partyName);
          this.store.finishRelease(playerId);
        } catch {
          console.warn("Party 所属解除を Alarm で再試行します。");
        }
      }
      await this.synchronizeAlarm();
    });
  }

  private isMember(playerId: string): boolean {
    return this.store.readMemberRows().some((row) => row.playerId === playerId);
  }

  /** 指定主体がリーダーであることを要求します。 */
  private requireLeader(playerId: string): void {
    const self = this.store
      .readMemberRows()
      .find((row) => row.playerId === playerId);
    if (self === undefined || self.role !== "leader") {
      throw new FlareLobbyError("FORBIDDEN", {
        message: "この操作はリーダーだけが行えます。",
      });
    }
  }

  private commitChange(
    change: () => PartyEvent,
    replay?: {
      command: string;
      playerId: PlayerId;
      normalized: { requestId: string | null; payloadJson: string };
      result?: PartyInvite | { dissolved: boolean };
    },
  ): PartySnapshot {
    const event = this.ctx.storage.transactionSync(() => {
      const recorded = change();
      if (replay && replay.normalized.requestId !== null) {
        this.store.recordProcessedCommand({
          requestId: replay.normalized.requestId,
          command: replay.command,
          playerId: replay.playerId,
          payloadJson: replay.normalized.payloadJson,
          resultJson: JSON.stringify(replay.result ?? recorded.snapshot),
          createdAt: Date.now(),
        });
      }
      return recorded;
    });
    this.notifyPartyEvent(event);
    return event.snapshot;
  }

  private dissolveInternal(): PartyEvent {
    const now = Date.now();
    this.store.bumpRevision(now);
    const before = this.store.requireSnapshot();
    for (const member of before.members)
      this.store.removeMember(member.playerId);
    const dissolved: PartySnapshot = Object.freeze({
      ...before,
      members: [],
      invites: [],
      queuedTicket: null,
    });
    const event = this.store.appendEvent("dissolved", dissolved, now);
    // 解散済みパーティーは識別単位ごと削除し、以降の参照は存在しない扱いにします。
    this.store.deletePartyState();
    return event;
  }

  private appendEvent(
    type: PartyEvent["type"],
    occurredAtMs: number,
  ): PartyEvent {
    return this.store.appendEvent(
      type,
      this.store.requireSnapshot(),
      occurredAtMs,
    );
  }

  private notifyPartyEvent(event: PartyEvent): void {
    const message = JSON.stringify(event);
    const members = new Set(
      event.snapshot.members.map((member) => member.playerId),
    );
    for (const webSocket of this.ctx.getWebSockets("party")) {
      try {
        if (
          event.type !== "dissolved" &&
          !members.has(webSocket.deserializeAttachment())
        ) {
          webSocket.close(1008, "所属を終了しました。");
          continue;
        }
        webSocket.send(message);
        if (event.type === "dissolved") webSocket.close(1000, "解散しました。");
      } catch {
        /* istanbul ignore start -- ソケット障害の注入手段がないため、通常テストでは起きない防御です。 */
        try {
          webSocket.close(1011, "通知の送信に失敗しました。");
        } catch {
          // 既に閉じた接続は次回の Hibernation 復帰時に破棄されます。
        }
        /* istanbul ignore stop */
      }
    }
  }

  private async synchronizeAlarm(): Promise<void> {
    const nextInviteExpiry = this.store.nextInviteExpiry();
    const state = this.store.readStateRow();
    const idleCleanupAt =
      state === undefined || state.queuedTicketId !== null
        ? null
        : state.updatedAt + DEFAULT_PARTY_IDLE_TTL_MS;
    const releaseAt = this.store.pendingReleases(1).length
      ? Date.now() + 5000
      : null;
    const candidates = [
      nextInviteExpiry,
      idleCleanupAt,
      releaseAt,
      this.store.nextCommandExpiry(),
    ].filter((value): value is number => value !== null);
    const current = await this.ctx.storage.getAlarm();
    if (candidates.length === 0) {
      if (current !== null) {
        await this.ctx.storage.deleteAlarm();
      }
      return;
    }
    const next = Math.min(...candidates);
    if (current === null || current !== next) {
      await this.ctx.storage.setAlarm(next);
    }
  }
}

export { PartyMembershipDurableObject } from "./party-membership.js";

function verifyGatewayPrincipal(
  gatewayPrincipal: GatewayPrincipalEnvelope,
  env: Env,
): Promise<Principal | null> {
  return verifyGatewayPrincipalEnvelope(
    env.FLARE_LOBBY_TOKEN_SECRET,
    gatewayPrincipal,
  );
}

async function requireGatewayPrincipal(
  options: { readonly gatewayPrincipal?: GatewayPrincipalEnvelope },
  env: Env,
): Promise<Principal> {
  if (typeof options?.gatewayPrincipal?.token !== "string") {
    throw new FlareLobbyError("UNAUTHENTICATED");
  }
  const principal = await verifyGatewayPrincipal(options.gatewayPrincipal, env);
  if (principal === null) {
    throw new FlareLobbyError("UNAUTHENTICATED");
  }
  return principal;
}

function sortedMemberIds(rows: readonly PartyMember[]): readonly PlayerId[] {
  return rows.map((row) => row.playerId).sort(compareStrings);
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
