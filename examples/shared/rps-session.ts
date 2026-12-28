import type {
  FlareLobbyClient,
  Room,
  MatchmakingTicket,
} from "@flarelobby/client";
import type { AnyFlareLobbyApp, MatchmakingPool } from "@flarelobby/core";
import {
  formatCustomResult,
  MOVE_LABELS,
  pollRankedResult,
  type Move,
  type RpsResultResponse,
} from "./rps-browser.js";

export function setRankedMoveButtonsDisabled(disabled: boolean): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "[data-ranked-move]",
  ))
    button.disabled = disabled;
}

export function createRpsSession<T extends AnyFlareLobbyApp>(
  getClient: () => FlareLobbyClient<T> | undefined,
  getRoom: () => Room<T> | undefined,
  pool: MatchmakingPool,
  showError: (error: unknown) => void,
  setNotice: (message: string) => void,
  busy: () => boolean = () => false,
) {
  const rankedStatus = document.getElementById("ranked-status")!;
  const rankedProgress = document.getElementById("ranked-progress")!;
  const rankedCancel = document.getElementById("ranked-cancel")!;
  let pending: Promise<MatchmakingTicket<T>> | undefined;

  async function waitForRankedRoom(client: FlareLobbyClient<T>) {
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
    if (!client || room?.kind !== "match" || busy()) return;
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
      if (getRoom() === handle) setRankedMoveButtonsDisabled(false);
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
    selected = undefined;
    customMoves.clear();
    return true;
  }

  return {
    waitForRankedRoom,
    cancelRankedQueue,
    customMoves,
    renderCustomResult,
    refreshRating,
    submitRankedMove,
    startRankedPolling,
    leaveRoom,
  };
}
