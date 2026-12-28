import { createFlareLobbyClient } from "@flarelobby/client";
import type { FlareLobbyClient, Room } from "@flarelobby/client";
import type { MatchmakingPool } from "@flarelobby/core";

import {
  createRpsSession,
  type RpsApp as DemoApp,
} from "../../shared/rps-session.js";

type DemoClient = FlareLobbyClient<DemoApp>;

const RANKED_POOL = {
  id: "ranked-jp",
  gameId: "local-demo",
  seasonId: "season-1",
  mode: "ranked-1v1",
  region: "jp",
} satisfies MatchmakingPool;

const loginScreen = element<HTMLElement>("login-screen");
const appScreen = element<HTMLElement>("app-screen");
const menuPanel = element<HTMLElement>("menu-panel");
const customPanel = element<HTMLElement>("custom-panel");
const rankedPanel = element<HTMLElement>("ranked-panel");
const customRoomInfo = element<HTMLElement>("custom-room-info");
const rankedRoomInfo = element<HTMLElement>("ranked-room-info");
const rankedJoin = element<HTMLButtonElement>("ranked-join");
const notice = element<HTMLElement>("notice");
const sessionPlayer = element<HTMLElement>("session-player");

let playerId = localStorage.getItem("flarelobby-demo-player") ?? "";
let client: DemoClient | undefined;
let activeRoom: Room<DemoApp> | undefined;
let activeMode: "custom" | "ranked" | undefined;

const session = createRpsSession(
  () => client,
  () => activeRoom,
  RANKED_POOL,
  showError,
  setNotice,
  displayPlayer,
);

const initialPlayerInput = element<HTMLInputElement>("player-input");
if (playerId !== "") {
  initialPlayerInput.value = playerId;
}

element<HTMLFormElement>("login-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const value = initialPlayerInput.value.trim();
  if (!/^[a-z][a-z0-9_-]{0,31}$/u.test(value)) {
    setNotice("プレイヤー名の形式を確認してください。", "danger");
    return;
  }

  startSession(value);
});

element<HTMLButtonElement>("show-custom").addEventListener("click", () => {
  showMode("custom");
});
element<HTMLButtonElement>("show-ranked").addEventListener("click", () => {
  showMode("ranked");
  void session.refreshRating();
});
element<HTMLButtonElement>("custom-back").addEventListener("click", () =>
  showMode(),
);
element<HTMLButtonElement>("ranked-back").addEventListener("click", () =>
  showMode(),
);
element<HTMLButtonElement>("logout").addEventListener(
  "click",
  () => void logout(),
);
element<HTMLButtonElement>("custom-leave").addEventListener(
  "click",
  () => void leaveRoom(),
);
element<HTMLButtonElement>("ranked-leave").addEventListener(
  "click",
  () => void leaveRoom(),
);
rankedJoin.addEventListener("click", () => void joinRankedQueue());

element<HTMLFormElement>("custom-create-form").addEventListener(
  "submit",
  (event) => {
    event.preventDefault();
    void createCustomRoom();
  },
);
element<HTMLFormElement>("custom-join-form").addEventListener(
  "submit",
  (event) => {
    event.preventDefault();
    void joinCustomRoom();
  },
);

function startSession(value: string): void {
  client?.dispose();
  client = createFlareLobbyClient<DemoApp>({
    endpoint: window.location.origin,
    getAccessToken: () => value,
    reconnect: {
      maxAttempts: 8,
      baseDelayMs: 250,
      maxDelayMs: 5_000,
      jitterRatio: 0.2,
    },
  });
  playerId = value;
  localStorage.setItem("flarelobby-demo-player", value);
  sessionPlayer.textContent = `player: ${value}`;
  loginScreen.classList.add("hidden");
  appScreen.classList.remove("hidden");
  showMode();
  setNotice("接続しました。対戦モードを選んでください。", "success");
  void session.refreshRating();
}

function showMode(mode?: "custom" | "ranked"): void {
  menuPanel.classList.toggle("hidden", mode !== undefined);
  customPanel.classList.toggle("hidden", mode !== "custom");
  rankedPanel.classList.toggle("hidden", mode !== "ranked");
  activeMode = mode;
}

async function createCustomRoom(): Promise<void> {
  const current = getClient();
  try {
    const name =
      element<HTMLInputElement>("custom-name").value.trim() ||
      "じゃんけんルーム";
    const room = await current.createCustomRoom({
      requestId: createRequestId("custom-create"),
      name,
      visibility: "unlisted",
      joinMethod: "invitation",
      maxPlayers: 2,
      settings: { map: "forest" },
    });
    if (!(await openRoom(room, "custom"))) return;
    setNotice(
      "ルームを作成しました。招待コードをもう1つのブラウザへ共有してください。",
      "success",
    );
  } catch (error) {
    showError(error);
  }
}

async function joinCustomRoom(): Promise<void> {
  const current = getClient();
  const input = element<HTMLInputElement>("custom-code-input");
  const code = input.value.trim().toUpperCase();
  try {
    const room = await current.joinCustomRoom({
      requestId: createRequestId("custom-join"),
      invitationCode: code,
      role: "player",
    });
    if (!(await openRoom(room, "custom"))) return;
    setNotice(
      "招待ルームへ参加しました。準備ボタンを押してください。",
      "success",
    );
  } catch (error) {
    showError(error);
  }
}

async function joinRankedQueue(): Promise<void> {
  const current = getClient();
  if (!(await leaveRoom(false))) return;
  activeMode = "ranked";
  rankedJoin.disabled = true;
  try {
    const room = await session.waitForRankedRoom(current);
    if (!room || !(await openRoom(room, "ranked"))) return;
    setNotice("対戦Roomへ接続しました。手を選んでください。", "success");
  } catch (error) {
    showError(error);
  } finally {
    rankedJoin.disabled = activeRoom !== undefined;
  }
}

async function openRoom(
  room: Room<DemoApp>,
  mode: "custom" | "ranked",
): Promise<boolean> {
  if (activeRoom && !(await leaveRoom(false))) {
    await room.leave({ requestId: createRequestId("leave") });
    return false;
  }
  activeRoom = room;
  activeMode = mode;
  session.watchRoom(room);
  customRoomInfo.classList.toggle("hidden", mode !== "custom");
  rankedRoomInfo.classList.toggle("hidden", mode !== "ranked");
  return true;
}

async function leaveRoom(showNotice = true, logout = false): Promise<boolean> {
  if (!(await session.leaveRoom(logout))) return false;
  const room = activeRoom;
  const mode = activeMode;
  activeRoom = undefined;
  activeMode = undefined;

  customRoomInfo.classList.add("hidden");
  rankedRoomInfo.classList.add("hidden");
  if (room !== undefined && mode === "ranked") {
    rankedJoin.disabled = false;
  }
  if (showNotice) {
    setNotice("ルームを退出しました。", "success");
  }
  return true;
}

async function logout(): Promise<void> {
  await leaveRoom(false, true);
  await session.cancelRankedQueue();
  client?.dispose();
  client = undefined;
  sessionPlayer.textContent = "未接続";
  appScreen.classList.add("hidden");
  loginScreen.classList.remove("hidden");
}

function getClient(): DemoClient {
  if (client === undefined) {
    throw new Error("セッションが開始されていません。");
  }
  return client;
}

function setNotice(
  message: string,
  tone: "success" | "danger" = "success",
): void {
  notice.textContent = message;
  notice.className = `status ${tone}`;
}

function showError(error: unknown): void {
  const value = error as { readonly message?: unknown };
  setNotice(
    typeof value.message === "string" ? value.message : "通信に失敗しました。",
    "danger",
  );
}

function displayPlayer(value: string): string {
  return value.startsWith("demo:") ? value.slice("demo:".length) : value;
}

function createRequestId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function element<T extends Element>(id: string): T {
  const value = document.getElementById(id);
  if (value === null) {
    throw new Error(`サンプルUIの要素がありません: ${id}`);
  }
  return value as unknown as T;
}
