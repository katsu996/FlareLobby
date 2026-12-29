import {
  isRecord,
  isNonEmptyString,
  deepFreeze,
  requestSignalOptions,
  createRequestId,
} from "./internal.js";
import {
  isFiniteNonNegativeNumber,
  parseTicketEnvelope,
  parseTicketEventPayload,
  type MatchRoomConnection,
  type MatchmakingTicketEventPayload,
} from "./ticket-response.js";
import { EventSession } from "./connection/event-session.js";
import { throwIfAborted } from "./connection/timeout.js";
import {
  EventReconnect,
  normalizeClientError,
} from "./connection/reconnect.js";
import { FlareLobbyError, getMatchmakingSearchWidth } from "@flarelobby/core";
import type {
  AnyFlareLobbyApp,
  MatchmakingPool,
  MatchmakingSearchPolicy,
  MatchmakingTicketStatus,
  ServerEventEnvelope,
} from "@flarelobby/core";

import type { ClientWebSocketOptions } from "./client.js";
import { createRoomHandle } from "./room-handle.js";
import {
  type PlayerRoom,
  type RoomConnectionResult,
  type RoomReconnectOptions,
} from "./custom-room.js";

import type {
  MatchmakingTransport,
  MatchmakingTicket,
  MatchmakingTicketSnapshot,
  MatchmakingTicketCancelOptions,
  MatchmakingTicketRequestOptions,
  MatchmakingProgressListener,
  MatchmakingTicketConnectionStatus,
  MatchmakingTicketConnectionStatusListener,
  MatchmakingResult,
  MatchmakingWaitForMatchOptions,
} from "./matchmaking.js";
const MATCHMAKING_EVENT = "matchmaking.ticket";
const DEFAULT_MATCHMAKING_EVENT_PATH = "/v1/matchmaking";

export async function requestTicketCancellation<TApp extends AnyFlareLobbyApp>(
  transport: Pick<MatchmakingTransport<TApp>, "request" | "requestIdFactory">,
  poolId: string,
  ticketId: string,
  options: MatchmakingTicketCancelOptions,
) {
  const requestId =
    options.requestId ?? createRequestId(transport.requestIdFactory);
  const raw = await transport.request<unknown>(
    `${createTicketPath(poolId, ticketId)}/cancel`,
    {
      method: "POST",
      body: { requestId, ticketId },
      requestId,
      ...requestSignalOptions(options.signal),
    },
  );
  return parseTicketEnvelope<TApp>(raw);
}

interface TicketWaiter<TApp extends AnyFlareLobbyApp> {
  readonly resolve: (room: PlayerRoom<TApp>) => void;
  readonly reject: (error: FlareLobbyError) => void;
  readonly signal?: AbortSignal;
  abortListener?: () => void;
  aborted: boolean;
}

export class MatchmakingTicketImpl<
  TApp extends AnyFlareLobbyApp,
> implements MatchmakingTicket<TApp> {
  private snapshotState: MatchmakingTicketSnapshot<TApp>;
  private readonly poolId: string;
  private readonly transport: MatchmakingTransport<TApp>;
  private readonly reconnect: EventReconnect;
  private readonly roomReconnectOptions: Required<RoomReconnectOptions>;
  private connectionFailure?: FlareLobbyError;
  private readonly progressListeners = new Set<
    MatchmakingProgressListener<TApp>
  >();
  private readonly statusListeners =
    new Set<MatchmakingTicketConnectionStatusListener>();
  private readonly waiters = new Set<TicketWaiter<TApp>>();
  private readonly session = new EventSession();
  private connectionStatusState: MatchmakingTicketConnectionStatus =
    "disconnected";
  private lastSequence = 0;
  private queuedAtMs: number | undefined;
  private searchWidthState: number;
  private inlineConnection: MatchRoomConnection<TApp> | undefined;
  private roomPromise: Promise<PlayerRoom<TApp>> | undefined;
  private roomAbort?: AbortController;
  private cancelPromise: Promise<MatchmakingTicketSnapshot<TApp>> | undefined;
  private stopped = false;
  private terminalProgressStatus: MatchmakingTicketStatus | undefined;
  /** 端末状態へ到達したことを API 層へ通知する内部フックです。 */
  onTerminal?: () => void;
  onRoomStart?: () => void;

  public constructor(
    transport: MatchmakingTransport<TApp>,
    snapshot: MatchmakingTicketSnapshot<TApp>,
    poolId: string,
    connection: MatchRoomConnection<TApp> | undefined,
    reconnectOptions: Required<RoomReconnectOptions>,
  ) {
    this.transport = transport;
    this.snapshotState = snapshot;
    if (isTerminalStatus(snapshot.status))
      this.terminalProgressStatus = snapshot.status;
    this.poolId = poolId;
    this.inlineConnection = connection;
    this.roomReconnectOptions = reconnectOptions;
    this.reconnect = new EventReconnect(reconnectOptions, {
      stopped: () => this.stopped || isTerminalStatus(this.status),
      connect: () => this.connect(),
      status: (status) => this.setConnectionStatus(status),
      failed: (error) => {
        this.connectionFailure = error;
        this.rejectWaiters(error);
      },
    });
    this.queuedAtMs = getQueuedAtMs(snapshot);
    this.searchWidthState = getCurrentSearchWidth(snapshot, this.queuedAtMs);
  }

  public get disposed(): boolean {
    return this.stopped;
  }

  public get id(): string {
    return this.snapshotState.id;
  }

  public get pool(): MatchmakingPool {
    return this.snapshotState.pool;
  }

  public get status(): MatchmakingTicketStatus {
    return this.snapshotState.status;
  }

  public get state(): MatchmakingTicketStatus {
    return this.status;
  }

  public get snapshot(): MatchmakingTicketSnapshot<TApp> {
    return this.snapshotState;
  }

  public get ticket(): MatchmakingTicketSnapshot<TApp> {
    return this.snapshotState;
  }

  public get waitingTimeMs(): number {
    if (this.queuedAtMs === undefined) {
      return 0;
    }

    const end = isTerminalStatus(this.status)
      ? getTerminalAtMs(this.snapshotState)
      : Date.now();
    return Math.max(0, end - this.queuedAtMs);
  }

  public get searchWidth(): number {
    return this.searchWidthState;
  }

  public get searchRange(): number {
    return this.searchWidth;
  }

  public get connectionStatus(): MatchmakingTicketConnectionStatus {
    return this.connectionStatusState;
  }

  public get result(): MatchmakingResult<TApp> | undefined {
    return this.status === "matched"
      ? (
          this.snapshotState as Extract<
            MatchmakingTicketSnapshot<TApp>,
            { readonly status: "matched" }
          >
        ).result
      : undefined;
  }

  public on(
    eventName: "progress",
    listener: MatchmakingProgressListener<TApp>,
  ): () => void {
    if (eventName !== "progress" || typeof listener !== "function") {
      throw new FlareLobbyError("INVALID_PAYLOAD");
    }

    this.progressListeners.add(listener);
    return (): void => {
      this.progressListeners.delete(listener);
    };
  }

  public onStatusChange(
    listener: MatchmakingTicketConnectionStatusListener,
  ): () => void {
    if (typeof listener !== "function") {
      throw new FlareLobbyError("INVALID_PAYLOAD");
    }

    this.statusListeners.add(listener);
    return (): void => {
      this.statusListeners.delete(listener);
    };
  }

  public async start(signal?: AbortSignal): Promise<void> {
    if (this.stopped) {
      throw new FlareLobbyError("CANCELLED");
    }

    if (isTerminalStatus(this.status)) {
      return;
    }

    await this.connect(signal);
    if (this.stopped) {
      /* v8 ignore next -- 接続確立時に停止を確認済みのため、直後の停止は起きない防御です。 */
      throw new FlareLobbyError("CANCELLED");
    }
  }

  public async refresh(
    options: MatchmakingTicketRequestOptions = {},
  ): Promise<MatchmakingTicketSnapshot<TApp>> {
    if (this.stopped) {
      throw new FlareLobbyError("CANCELLED");
    }

    throwIfAborted(options.signal);
    const raw = await this.transport.request<unknown>(
      createTicketPath(this.poolId, this.id),
      requestSignalOptions(options.signal),
    );
    const parsed = parseTicketEnvelope<TApp>(raw);
    this.inlineConnection = parsed.connection ?? this.inlineConnection;
    this.applyTicket(parsed.ticket, this.lastSequence, undefined);
    return this.snapshotState;
  }

  public cancel(
    options: MatchmakingTicketCancelOptions = {},
  ): Promise<MatchmakingTicketSnapshot<TApp>> {
    if (this.stopped) {
      return Promise.reject(new FlareLobbyError("CANCELLED"));
    }

    if (this.cancelPromise !== undefined) {
      return this.cancelPromise;
    }

    this.cancelPromise = requestTicketCancellation<TApp>(
      this.transport,
      this.poolId,
      this.id,
      options,
    )
      .then((parsed) => {
        this.inlineConnection = parsed.connection ?? this.inlineConnection;
        this.applyTicket(parsed.ticket, this.lastSequence, undefined);
        return this.snapshotState;
      })
      .catch((error) => {
        throw normalizeClientError(error);
      })
      .finally(() => {
        this.cancelPromise = undefined;
      });

    return this.cancelPromise;
  }

  public waitForMatch(
    options: MatchmakingWaitForMatchOptions = {},
  ): Promise<PlayerRoom<TApp>> {
    if (this.stopped) {
      return Promise.reject(new FlareLobbyError("CANCELLED"));
    }

    if (options.signal?.aborted === true) {
      return this.cancelIfNoWaiters()
        .catch(() => undefined)
        .then(() => {
          throw new FlareLobbyError("CANCELLED");
        });
    }

    if (this.status === "cancelled" || this.status === "expired") {
      return Promise.reject(new FlareLobbyError("CONFLICT"));
    }
    if (this.connectionFailure && this.status !== "matched")
      return Promise.reject(this.connectionFailure);

    return new Promise<PlayerRoom<TApp>>((resolve, reject) => {
      const waiter: TicketWaiter<TApp> = {
        resolve,
        reject,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        aborted: false,
      };
      const onAbort = (): void => {
        /* v8 ignore next -- 中止通知は単発のため、二重の中止処理は起きない防御です。 */
        if (waiter.aborted) {
          return;
        }

        waiter.aborted = true;
        this.removeWaiter(waiter);
        void this.cancelIfNoWaiters()
          .catch(() => undefined)
          .finally(() => {
            reject(new FlareLobbyError("CANCELLED"));
          });
      };
      waiter.abortListener = onAbort;
      this.waiters.add(waiter);
      options.signal?.addEventListener("abort", onAbort, { once: true });

      if (this.status === "matched") {
        void this.resolveWaiters();
      } else if (isTerminalStatus(this.status)) {
        /* v8 ignore next -- 取消・期限切れは待機開始前に拒否されるため、ここでは終端にならない防御です。 */
        this.rejectWaitersForTerminal();
      }
    });
  }

  public dispose(): void {
    if (this.stopped) {
      return;
    }

    this.stopped = true;
    this.roomAbort?.abort();
    this.reconnect.cancel();
    this.stopConnection();
    this.rejectWaiters(new FlareLobbyError("CANCELLED"));
    this.progressListeners.clear();
    this.statusListeners.clear();
    this.onTerminal?.();
  }

  private async connect(signal?: AbortSignal): Promise<void> {
    /* v8 ignore next -- 開始時と再試行時に停止を確認済みのため、接続直前の停止は起きない防御です。 */
    if (this.stopped) {
      throw new FlareLobbyError("CANCELLED");
    }

    this.setConnectionStatus("connecting");
    const connection = await this.transport.connect(
      this.createEventPath(),
      this.eventConnectionOptions(signal),
    );

    if (this.stopped || isTerminalStatus(this.status)) {
      connection.close(1000, "ticket closed");
      if (this.stopped) throw new FlareLobbyError("CANCELLED");
      return;
    }

    if (
      !this.session.attach(
        connection,
        () => connection.onEvent((event) => this.handleEvent(event)),
        (error) => {
          this.setConnectionStatus("disconnected");
          this.reconnect.schedule(error);
        },
      )
    )
      return;
    this.setConnectionStatus("connected");
    /* v8 ignore next -- 確立と購読は同一タスクで連続するため、直後の停止は起きない防御です。 */
    if (this.stopped) {
      throw new FlareLobbyError("CANCELLED");
    }
  }

  private eventConnectionOptions(signal?: AbortSignal): ClientWebSocketOptions {
    return {
      knownEventTypes: [MATCHMAKING_EVENT],
      ...(signal === undefined ? {} : { signal }),
    };
  }

  private createEventPath(): string {
    const after = this.lastSequence > 0 ? `?after=${this.lastSequence}` : "";
    return `${createTicketPath(this.poolId, this.id)}/events/ws${after}`;
  }

  private handleEvent(event: ServerEventEnvelope): void {
    /* v8 ignore next -- 接続時にマッチングイベントのみ受信するため、他種別は届かない防御です。 */
    if (event.event !== MATCHMAKING_EVENT) {
      return;
    }

    const parsed = parseTicketEventPayload<TApp>(event.payload);
    if (parsed === null || parsed.ticket.id !== this.id) {
      this.requestResync();
      return;
    }

    if (parsed.sequence <= this.lastSequence) {
      return;
    }

    // `sequence` は Pool 全体で採番されるため、他チケットのイベントによる
    // 数値の飛びは正常です。最後に適用した値より新しいイベントだけを受け付け、
    // 再接続時はその値を `after` へ渡して同じチケットの履歴を再取得します。
    this.lastSequence = parsed.sequence;
    this.reconnect.progress();
    this.inlineConnection = parsed.connection ?? this.inlineConnection;
    this.applyTicket(parsed.ticket, parsed.sequence, parsed);
  }

  private applyTicket(
    ticket: MatchmakingTicketSnapshot<TApp>,
    sequence: number,
    event: MatchmakingTicketEventPayload<TApp> | undefined,
  ): void {
    if (ticket.id !== this.id || ticket.pool.id !== this.poolId) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    const currentRank = ticketStatusRank(this.status);
    const nextRank = ticketStatusRank(ticket.status);
    this.queuedAtMs = this.queuedAtMs ?? getQueuedAtMs(ticket);

    if (this.terminalProgressStatus !== undefined) {
      return;
    }

    // createTicket() が waiting/matched を返した後に、WebSocket が保持していた
    // 古い creating/waiting イベントを受け取っても公開状態を巻き戻しません。
    if (nextRank < currentRank) {
      return;
    }

    const shouldNotifySyntheticTerminal =
      event === undefined &&
      isTerminalStatus(ticket.status) &&
      this.terminalProgressStatus === undefined;

    if (isTerminalStatus(ticket.status)) {
      // 端末イベントを購読者へ渡す前に固定し、購読者からの再入呼び出しでも
      // 同じ終端状態を二重通知しないようにします。
      this.terminalProgressStatus = ticket.status;
    }

    this.snapshotState = ticket;
    if (
      event?.searchWidth !== undefined &&
      isFiniteNonNegativeNumber(event.searchWidth)
    ) {
      this.searchWidthState = event.searchWidth;
    } else {
      this.searchWidthState = getCurrentSearchWidth(ticket, this.queuedAtMs);
    }

    if (event !== undefined) {
      this.notifyProgress(event, sequence);
    } else if (shouldNotifySyntheticTerminal) {
      const terminalSequence = Math.max(1, this.lastSequence + 1);
      this.notifyProgress(
        {
          ticket,
          waitingCount: 0,
          activeCount: 0,
          sequence: terminalSequence,
          occurredAt: new Date(getTerminalAtMs(ticket)).toISOString(),
        },
        terminalSequence,
      );
    }

    if (isTerminalStatus(ticket.status)) {
      this.handleTerminalState(ticket.status);
    }
  }

  private notifyProgress(
    event: MatchmakingTicketEventPayload<TApp>,
    sequence: number,
  ): void {
    const waitingTimeMs = this.waitingTimeMs;
    const progress = deepFreeze({
      ticket: this.snapshotState,
      waitingCount: event.waitingCount,
      activeCount: event.activeCount,
      waitingTimeMs,
      searchWidth: this.searchWidthState,
      searchRange: this.searchWidthState,
      sequence,
      occurredAt: event.occurredAt,
    });

    for (const listener of this.progressListeners) {
      try {
        listener(progress);
      } catch {
        // 進捗購読者の例外でチケット状態を壊しません。
      }
    }
  }

  private handleTerminalState(status: MatchmakingTicketStatus): void {
    /* v8 ignore next -- 適用側で終端後の再入を抑止済みのため、二重の終端遷移は起きない防御です。 */
    if (this.terminalProgressStatus === undefined) {
      this.terminalProgressStatus = status;
    }

    this.stopConnection();
    if (status === "matched" && this.waiters.size > 0) {
      void this.resolveWaiters();
    } else {
      if (status !== "matched") this.rejectWaitersForTerminal();
      if (!this.roomPromise) this.onTerminal?.();
    }
  }

  private async resolveWaiters(): Promise<void> {
    if (this.status !== "matched" || this.waiters.size === 0) {
      return;
    }

    let pending: Promise<PlayerRoom<TApp>> | undefined;
    try {
      pending = this.ensureMatchRoom();
      const room = await pending;
      if (pending !== this.roomPromise) return;
      delete this.roomAbort;
      const waiters = [...this.waiters];
      for (const waiter of waiters) {
        this.removeWaiter(waiter);
        if (!waiter.aborted) {
          waiter.resolve(room);
        }
      }
    } catch (error) {
      if (pending !== this.roomPromise) return;
      this.roomPromise = undefined;
      delete this.roomAbort;
      this.rejectWaiters(normalizeClientError(error));
    } finally {
      if (!this.roomAbort) this.onTerminal?.();
    }
  }

  private ensureMatchRoom(): Promise<PlayerRoom<TApp>> {
    if (this.roomPromise !== undefined) {
      return this.roomPromise;
    }

    /* v8 ignore next -- 成立確定後にだけ呼び出されるため、未成立での部屋解決は起きない防御です。 */
    if (this.status !== "matched") {
      return Promise.reject(new FlareLobbyError("CONFLICT"));
    }

    // 開通までの通信は Ticket が所有し、開通した Room は独立して存続する。
    this.onRoomStart?.();
    this.roomAbort = new AbortController();
    const { signal } = this.roomAbort;
    this.roomPromise = this.loadMatchRoomConnection(signal)
      .then((connection) =>
        createRoomHandle(
          this.transport,
          connection,
          "player",
          signal,
          this.roomReconnectOptions,
        ),
      )
      .then((room) => room as PlayerRoom<TApp>);

    return this.roomPromise;
  }

  private async loadMatchRoomConnection(
    signal?: AbortSignal,
  ): Promise<RoomConnectionResult<TApp>> {
    const inline = this.inlineConnection;
    if (inline !== undefined) {
      return inline;
    }

    const raw = await this.transport.request<unknown>(
      `${createTicketPath(this.poolId, this.id)}/connection`,
      requestSignalOptions(signal),
    );
    const parsed = parseTicketEnvelope<TApp>(raw);
    this.inlineConnection = parsed.connection;

    if (parsed.connection === undefined) {
      throw new FlareLobbyError("CONNECTION_FAILED");
    }

    return parsed.connection;
  }

  private async cancelIfNoWaiters(): Promise<void> {
    if (this.waiters.size > 0) {
      return;
    }

    if (this.status === "creating" || this.status === "waiting") {
      await this.cancel();
    } else if (this.roomAbort) {
      const pending = this.roomAbort;
      delete this.roomAbort;
      this.roomPromise = undefined;
      pending.abort();
    }
  }

  private removeWaiter(waiter: TicketWaiter<TApp>): void {
    this.waiters.delete(waiter);
    if (waiter.signal !== undefined && waiter.abortListener !== undefined) {
      waiter.signal.removeEventListener("abort", waiter.abortListener);
    }
  }

  private rejectWaitersForTerminal(): void {
    this.rejectWaiters(
      this.status === "cancelled"
        ? new FlareLobbyError("CANCELLED")
        : new FlareLobbyError("CONFLICT"),
    );
  }

  private rejectWaiters(error: FlareLobbyError): void {
    const waiters = [...this.waiters];
    for (const waiter of waiters) {
      this.removeWaiter(waiter);
      if (!waiter.aborted) {
        waiter.reject(error);
      }
    }
  }

  private requestResync(): void {
    /* v8 ignore next -- 破棄・終端時は接続購読が外れるため、不整合通知は現役接続のみの防御です。 */
    if (this.stopped || isTerminalStatus(this.status)) {
      return;
    }

    this.session.resync("ticket resync");
  }

  private stopConnection(): void {
    this.session.stop("ticket settled");
    this.reconnect.cancel();
    this.setConnectionStatus("disconnected");
  }

  private setConnectionStatus(status: MatchmakingTicketConnectionStatus): void {
    if (this.connectionStatusState === status) {
      return;
    }

    this.connectionStatusState = status;
    for (const listener of this.statusListeners) {
      try {
        listener(status);
      } catch {
        // 接続状態購読者の例外で再接続処理を止めません。
      }
    }
  }
}

export function createPoolPath(poolId: string, suffix: string): string {
  return `${DEFAULT_MATCHMAKING_EVENT_PATH}/pools/${encodeURIComponent(poolId)}${suffix}`;
}

export function createTicketPath(poolId: string, ticketId: string): string {
  return `${createPoolPath(poolId, "/tickets")}/${encodeURIComponent(ticketId)}`;
}

function getQueuedAtMs<TApp extends AnyFlareLobbyApp>(
  ticket: MatchmakingTicketSnapshot<TApp>,
): number | undefined {
  if (ticket.status === "waiting" && isNonEmptyString(ticket.queuedAt)) {
    const value = Date.parse(ticket.queuedAt);
    return Number.isFinite(value) ? value : undefined;
  }

  const value = Date.parse(ticket.createdAt);
  return Number.isFinite(value) ? value : undefined;
}

function getTerminalAtMs<TApp extends AnyFlareLobbyApp>(
  ticket: MatchmakingTicketSnapshot<TApp>,
): number {
  const value =
    ticket.status === "matched"
      ? Date.parse(ticket.matchedAt)
      : ticket.status === "cancelled"
        ? Date.parse(ticket.cancelledAt)
        : ticket.status === "expired"
          ? Date.parse(ticket.expiredAt)
          : Date.parse(ticket.createdAt);
  return Number.isFinite(value) ? value : Date.now();
}

function getCurrentSearchWidth<TApp extends AnyFlareLobbyApp>(
  ticket: MatchmakingTicketSnapshot<TApp>,
  queuedAtMs: number | undefined,
): number {
  if (queuedAtMs === undefined) {
    return 0;
  }
  return getMatchmakingSearchWidth(
    getPoolSearchPolicy(ticket.pool),
    Math.max(0, Date.now() - queuedAtMs),
  );
}

/**
 * Pool が候補探索設定を含めて配信されるときはその設定を使います。
 * 含まれない場合は既定の探索幅を使い、サーバーは最初の進捗イベントで
 * `searchWidth` を通知するため、直後に補正されます。
 */
function getPoolSearchPolicy(
  pool: MatchmakingPool,
): MatchmakingSearchPolicy | undefined {
  const policy = (pool as { readonly searchPolicy?: unknown }).searchPolicy;
  return isRecord(policy) ? (policy as MatchmakingSearchPolicy) : undefined;
}

/**
 * Room・マッチメイキング・パーティーで共通の再接続設定の正規化です。
 * 不正な値は既定値への置き換えではなく `INVALID_PAYLOAD` で拒否します。
 */
function ticketStatusRank(status: MatchmakingTicketStatus): number {
  switch (status) {
    case "creating":
      return 0;
    case "waiting":
      return 1;
    case "reserved":
      return 2;
    case "matched":
    case "cancelled":
    case "expired":
      return 3;
  }
}

export function isTerminalStatus(status: MatchmakingTicketStatus): boolean {
  return status === "matched" || status === "cancelled" || status === "expired";
}
