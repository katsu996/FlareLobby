export type Move = "rock" | "paper" | "scissors";

export interface RpsResultResponse {
  readonly matchId: string;
  readonly ready: boolean;
  readonly yourMove: Move | null;
  readonly opponentMove: Move | null;
  readonly result: {
    readonly value: 0 | 0.5 | 1;
    readonly outcome: "win" | "draw" | "lose";
    readonly resultId: string;
    readonly applied: boolean | null;
  } | null;
  readonly rating?: { readonly value: number };
}

export function pollRankedResult(
  matchId: string,
  request: (path: string) => Promise<RpsResultResponse>,
  render: (response: RpsResultResponse) => void,
): () => void {
  let stopped = false;
  let pending = false;
  const timer = window.setInterval(refresh, 750);
  function stop(): void {
    stopped = true;
    window.clearInterval(timer);
  }
  async function refresh(): Promise<void> {
    if (stopped || pending) return;
    pending = true;
    try {
      const response = await request(
        `/v1/demo/rps/matches/${encodeURIComponent(matchId)}`,
      );
      if (stopped || response.matchId !== matchId) return;
      if (response.result !== null) stop();
      render(response);
    } catch {
      // 再接続中の一時的な失敗は次の周期で再試行します。
    } finally {
      pending = false;
    }
  }
  void refresh();
  return stop;
}
