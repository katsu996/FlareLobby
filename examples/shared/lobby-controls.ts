export function bindLobbyControls(actions: {
  showMode(mode?: "custom" | "ranked"): void;
  refreshRating(): Promise<void>;
  logout(): Promise<void>;
  leaveRoom(): Promise<boolean>;
  joinRankedQueue(): Promise<void>;
  createCustomRoom(): Promise<void>;
  joinCustomRoom(): Promise<void>;
}): void {
  element("show-custom").addEventListener("click", () =>
    actions.showMode("custom"),
  );
  element("show-ranked").addEventListener("click", () => {
    actions.showMode("ranked");
    void actions.refreshRating();
  });
  for (const mode of ["custom", "ranked"]) {
    element(`${mode}-back`).addEventListener("click", () => actions.showMode());
    element(`${mode}-leave`).addEventListener(
      "click",
      () => void actions.leaveRoom(),
    );
  }
  element("logout").addEventListener("click", () => void actions.logout());
  element("ranked-join").addEventListener(
    "click",
    () => void actions.joinRankedQueue(),
  );
  element("custom-create-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void actions.createCustomRoom();
  });
  element("custom-join-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void actions.joinCustomRoom();
  });
}

export function createRequestId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

export function element<T extends Element>(id: string): T {
  const value = document.getElementById(id);
  if (value === null) {
    throw new Error(`サンプルUIの要素がありません: ${id}`);
  }
  return value as unknown as T;
}
