import type { WebSocketConstructor } from "../../src/index.js";

export class FakeWebSocket extends EventTarget {
  static instances: FakeWebSocket[] = [];
  static autoOpen = true;
  static failOpenCount = 0;

  static reset(): void {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoOpen = true;
    FakeWebSocket.failOpenCount = 0;
  }

  readonly sent: string[] = [];
  readyState = 0;

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    super();
    FakeWebSocket.instances.push(this);
    if (FakeWebSocket.autoOpen) queueMicrotask(() => this.open());
  }

  open(): void {
    if (this.readyState !== 0) return;
    if (FakeWebSocket.failOpenCount > 0) {
      FakeWebSocket.failOpenCount--;
      this.close(1006, "temporary failure");
      return;
    }
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("socket is not open");
    this.sent.push(data);
  }

  receive(value: unknown): void {
    const data = typeof value === "string" ? value : JSON.stringify(value);
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }

  drop(code = 1006): void {
    this.close(code);
  }
}

export const webSocket = FakeWebSocket as unknown as WebSocketConstructor;
