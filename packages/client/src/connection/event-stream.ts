import { FlareLobbyError, type JsonValue } from "@flarelobby/core";
import type { RawJsonEventConnection } from "../party.js";
import { SocketConnection } from "./socket.js";

/** Party の購読はプロトコル Envelope ではなく JSON 値を直接受信する。 */
export class RawJsonEventConnectionImpl
  extends SocketConnection<JsonValue>
  implements RawJsonEventConnection
{
  public onMessage(listener: (value: JsonValue) => void): () => void {
    return this.subscribe(listener);
  }

  protected receive(data: string): void {
    try {
      this.publish(JSON.parse(data) as JsonValue);
    } catch {
      this.terminate(new FlareLobbyError("INVALID_MESSAGE"));
    }
  }
}
