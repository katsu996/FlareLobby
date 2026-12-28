import type {
  FlareLobbyClient,
  Room,
  HostRoom,
  MatchmakingTicket,
} from "@flarelobby/client";
import type {
  FlareLobbyApp,
  MatchmakingPool,
  RoomSnapshot,
} from "@flarelobby/core";
import {
  formatCustomResult,
  isMove,
  MOVE_LABELS,
  pollRankedResult,
  type Move,
  type RpsResultResponse,
} from "./rps-browser.js";

export type RpsApp = FlareLobbyApp<
  { map: "forest" | "desert" },
  { name: string; playlist: string },
  {
    "rps.move": { move: Move };
    "rps.ready": { ready: boolean };
  }
>;

function setRankedMoveButtonsDisabled(disabled: boolean): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "[data-ranked-move]",
  ))
    button.disabled = disabled;
}

export function createRpsSession(
  getClient: () => FlareLobbyClient<RpsApp> | undefined,
  getRoom: () => Room<RpsApp> | undefined,
  pool: MatchmakingPool,
  showError: (error: unknown) => void,
  setNotice: (message: string) => void,
  displayPlayer: (id: string) => string,
  busy: () => boolean = () => false,
  setBusy?: (value: boolean) => void,
) {
  const rankedStatus = document.getElementById("ranked-status")!;
  const rankedProgress = document.getElementById("ranked-progress")!;
  const rankedCancel = document.getElementById("ranked-cancel")!;
  let pending: Promise<MatchmakingTicket<RpsApp>> | undefined;

  async function waitForRankedRoom(client: FlareLobbyClient<RpsApp>) {
    if (pending) return;
    rankedCancel.classList.remove("hidden");
    rankedStatus.textContent = "チケットを作成しています…";
    rankedProgress.textContent = "";
    let unsubscribe: (() => void) | undefined;
    try {
      pending = client.joinMatchmaking(pool, {
        requestId: `ranked-ticket-${crypto.randomUUID()}`,
        inputMethod: "keyboard_mouse",
      });
      const ticket = await pending;
      unsubscribe = ticket.on("progress", (progress) => {
        rankedStatus.textContent = `キュー状態: ${progress.ticket.status}`;
        rankedProgress.textContent = `待機 ${Math.round(progress.waitingTimeMs / 1_000)}秒 / 検索幅 ±${Math.round(progress.searchWidth)} / 待機 ${progress.waitingCount}人`;
      });
      setNotice(
        "ランクキューに参加しました。もう1つのブラウザでも参加してください。",
      );
      return await ticket.waitForMatch();
    } catch (error) {
      if ((error as { code?: unknown })?.code !== "CANCELLED") throw error;
      rankedStatus.textContent = "キューを取消しました。";
      rankedProgress.textContent = "";
    } finally {
      unsubscribe?.();
      pending = undefined;
      rankedCancel.classList.add("hidden");
    }
  }

  async function cancelRankedQueue() {
    if (!pending) return;
    try {
      // 作成中は応答を待ち、サーバーに残るチケットも取り消す。
      const ticket = await pending;
      await ticket.cancel({
        requestId: `ranked-cancel-${crypto.randomUUID()}`,
      });
    } catch (error) {
      showError(error);
    }
  }
  rankedCancel.addEventListener("click", () => void cancelRankedQueue());

  const customResult = document.getElementById("custom-result")!;
  const rankedResult = document.getElementById("ranked-result")!;
  const rankedResend = document.getElementById("ranked-resend")!;
  const rankedRating = document.getElementById("ranked-rating")!;
  const customMoves = new Map<string, Move>();
  let stopPolling: (() => void) | undefined;
  let selected: Move | undefined;
  rankedResend.addEventListener("click", () => {
    if (selected !== undefined) void submitRankedMove(selected, true);
  });

  const customRoomId = document.getElementById("custom-room-id")!;
  const rankedRoomId = document.getElementById("ranked-room-id")!;
  const customInvitationCode = document.getElementById(
    "custom-invitation-code",
  )!;
  const customState = document.getElementById("custom-state")!;
  const customParticipants = document.getElementById("custom-participants")!;
  const customConnection = document.getElementById("custom-connection")!;
  const rankedConnection = document.getElementById("ranked-connection")!;
  const customReady = document.getElementById(
    "custom-ready",
  ) as HTMLButtonElement;
  const customStart = document.getElementById(
    "custom-start",
  ) as HTMLButtonElement;
  const customMoveActions = document.getElementById("custom-move-actions")!;
  let subscriptions: Array<() => void> = [];
  let sending = false;
  let acting = false;
  function renderControls() {
    const room = getRoom();
    const locked =
      !room || room.connectionStatus !== "connected" || busy() || acting;
    setRankedMoveButtonsDisabled(
      locked || sending || room?.snapshot.room.kind !== "match",
    );
    if (room?.snapshot.room.kind !== "custom") return;
    const { participants, state } = room.snapshot;
    const players = participants.filter((p) => p.kind === "player");
    customReady.disabled = locked || state.status !== "waiting";
    customStart.disabled =
      customReady.disabled ||
      room.role !== "host" ||
      players.length < 2 ||
      !players.every((p) => p.ready);
    for (const button of document.querySelectorAll<HTMLButtonElement>(
      "[data-custom-move]",
    ))
      button.disabled = locked || state.status !== "in_progress";
  }
  function watchRoom(room: Room<RpsApp>) {
    const custom = room.snapshot.room.kind === "custom";
    const connection = custom ? customConnection : rankedConnection;
    const update = () => {
      connection.textContent = `通信状態: ${room.connectionStatus}`;
      renderControls();
    };
    subscriptions.push(room.onStatusChange(update));
    update();
    if (custom) {
      subscriptions.push(room.subscribe(renderRoom));
      subscriptions.push(
        room.onMessage("rps.move", (message) => {
          const sender = message.sender?.participantId;
          if (sender !== undefined && isMove(message.payload.move)) {
            customMoves.set(sender, message.payload.move);
            renderCustomResult();
          }
        }),
      );
      renderRoom(room.snapshot);
      renderCustomResult();
    } else if (room.snapshot.room.kind === "match") {
      rankedRoomId.textContent = `Match ID: ${room.snapshot.room.matchId}`;
      startRankedPolling(room.snapshot.room.matchId);
    }
  }
  function renderRoom(snapshot: RoomSnapshot<RpsApp>): void {
    const room = getRoom();
    if (room === undefined) {
      return;
    }

    const ownParticipant = snapshot.participants.find(
      (participant) => participant.id === room.participantId,
    );
    const ownReady = ownParticipant?.kind === "player" && ownParticipant.ready;
    customReady.textContent = ownReady ? "準備を解除" : "準備する";
    const playerCount = snapshot.participants.filter(
      (participant) => participant.kind === "player",
    ).length;
    renderControls();
    customRoomId.textContent = `Room ID: ${snapshot.room.id}`;
    customInvitationCode.textContent =
      snapshot.room.kind === "custom" ? snapshot.room.invitationCode : "------";
    customState.textContent = `Room状態: ${snapshot.state.status} / revision ${snapshot.revision} / 参加 ${playerCount}人`;
    customParticipants.replaceChildren(
      ...snapshot.participants.map((participant) => {
        const item = document.createElement("li");
        const label = document.createElement("span");
        label.textContent = `${displayPlayer(participant.player.id)}${participant.id === room.participantId ? "（自分）" : ""}`;
        const state = document.createElement("span");
        state.className = "small muted";
        state.textContent =
          participant.kind === "player"
            ? participant.ready
              ? "準備完了"
              : "待機中"
            : "観戦者";
        item.appendChild(label);
        item.appendChild(state);
        return item;
      }),
    );

    customMoveActions.classList.toggle(
      "hidden",
      snapshot.state.status !== "in_progress",
    );
  }
  async function performCustomAction(action: "ready" | "start" | Move) {
    const room = getRoom();
    if (
      !room ||
      room.snapshot.room.kind !== "custom" ||
      room.role === "spectator" ||
      acting ||
      busy() ||
      room.connectionStatus !== "connected"
    )
      return;
    acting = true;
    setBusy?.(true);
    renderControls();
    try {
      if (action === "ready") {
        const own = room.snapshot.participants.find(
          (p) => p.id === room.participantId,
        );
        if (own?.kind === "player")
          await room.setReady(!own.ready, {
            requestId: `custom-ready-${crypto.randomUUID()}`,
          });
      } else if (action === "start") {
        if (room.role !== "host") return;
        await (room as HostRoom<RpsApp>).startMatch({
          requestId: `custom-start-${crypto.randomUUID()}`,
        });
        if (room === getRoom())
          setNotice("対戦開始。2人の手を選んでください。");
      } else {
        await room.send(
          "rps.move",
          { move: action },
          { requestId: `custom-move-${crypto.randomUUID()}` },
        );
        if (room !== getRoom()) return;
        customMoves.set(room.participantId, action);
        renderCustomResult();
      }
    } catch (error) {
      if (room === getRoom()) showError(error);
    } finally {
      acting = false;
      setBusy?.(false);
      renderControls();
    }
  }
  customReady.addEventListener(
    "click",
    () => void performCustomAction("ready"),
  );
  customStart.addEventListener(
    "click",
    () => void performCustomAction("start"),
  );
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "[data-custom-move]",
  )) {
    button.addEventListener("click", () => {
      const move = button.dataset["customMove"];
      if (isMove(move)) {
        void performCustomAction(move);
      }
    });
  }

  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "[data-ranked-move]",
  )) {
    button.addEventListener("click", () => {
      const move = button.dataset["rankedMove"];
      if (isMove(move)) {
        void submitRankedMove(move, false);
      }
    });
  }

  function renderCustomResult(): void {
    const room = getRoom();
    if (!room) return;
    const own = customMoves.get(room.participantId);
    const opponent = room.snapshot.participants.find(
      (p) => p.kind === "player" && p.id !== room.participantId,
    );
    const other = opponent && customMoves.get(opponent.id);
    customResult.textContent =
      own === undefined
        ? "手を選ぶと、相手の入力を待ちます。"
        : other === undefined
          ? `${MOVE_LABELS[own]}を選択しました。相手の手を待っています。`
          : formatCustomResult(own, other);
  }

  async function refreshRating(): Promise<void> {
    const client = getClient();
    if (!client) return;
    try {
      const rating = await client.getRating(pool.id);
      if (getClient() === client)
        rankedRating.textContent = String(Math.round(rating.value));
    } catch {
      if (getClient() === client) rankedRating.textContent = "未取得";
    }
  }

  function renderRankedResult(response: RpsResultResponse): void {
    if (response.result === null) {
      if (rankedResend.classList.contains("hidden"))
        rankedResult.textContent =
          response.yourMove === null
            ? "手を選ぶと、相手の入力を待ちます。"
            : `${MOVE_LABELS[response.yourMove]}を送信しました。相手の手を待っています。`;
      return;
    }
    stopPolling?.();
    rankedResend.classList.remove("hidden");
    void refreshRating();
    const labels = `${MOVE_LABELS[response.yourMove ?? "rock"]} vs ${MOVE_LABELS[response.opponentMove ?? "rock"]}`;
    const outcome =
      response.result.outcome === "draw"
        ? "引き分け"
        : response.result.outcome === "win"
          ? "あなたの勝ち"
          : "あなたの負け";
    const applied =
      response.result.applied === false
        ? "（再送。ELOは二重更新されていません）"
        : "（ELOを更新しました）";
    rankedResult.textContent = `${labels}：${outcome} ${applied}`;
  }

  async function submitRankedMove(move: Move, resend: boolean): Promise<void> {
    const client = getClient();
    const handle = getRoom();
    const room = handle?.snapshot.room;
    if (
      !client ||
      room?.kind !== "match" ||
      busy() ||
      sending ||
      handle?.connectionStatus !== "connected"
    )
      return;
    sending = true;
    selected = move;
    setRankedMoveButtonsDisabled(true);
    try {
      const response = await client.request<RpsResultResponse>(
        `/v1/demo/rps/matches/${encodeURIComponent(room.matchId)}/move`,
        {
          method: "POST",
          body: {
            move,
            requestId: `${resend ? "ranked-resend" : "ranked-move"}-${crypto.randomUUID()}`,
          },
        },
      );
      if (getRoom() === handle && response.matchId === room.matchId)
        renderRankedResult(response);
    } catch (error) {
      if (getRoom() === handle) showError(error);
    } finally {
      if (getRoom() === handle) {
        sending = false;
        renderControls();
      }
    }
  }

  function startRankedPolling(matchId: string): void {
    const client = getClient();
    if (!client) return;
    stopPolling?.();
    rankedResend.classList.add("hidden");
    rankedResult.textContent = "手を選ぶと、相手の入力を待ちます。";
    stopPolling = pollRankedResult(
      matchId,
      (path) => client.request<RpsResultResponse>(path),
      renderRankedResult,
    );
  }

  async function leaveRoom(logout: boolean): Promise<boolean> {
    const room = getRoom();
    if (room && !room.closed) {
      try {
        await room.leave({ requestId: `leave-${crypto.randomUUID()}` });
      } catch (error) {
        if (room !== getRoom()) return false;
        showError(error);
        if (!logout) return false;
      }
    }
    if (getRoom() !== room) return false;
    stopPolling?.();
    for (const unsubscribe of subscriptions) unsubscribe();
    subscriptions = [];
    sending = false;
    selected = undefined;
    customMoves.clear();
    return true;
  }

  return {
    waitForRankedRoom,
    cancelRankedQueue,
    watchRoom,
    renderControls,
    refreshRating,
    leaveRoom,
  };
}
