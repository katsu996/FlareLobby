import type { FlareLobbyError } from "@flarelobby/core";

interface EventSocket {
  close(code?: number, reason?: string): void;
  onClose(listener: (error: FlareLobbyError) => void): () => void;
}

/** Party と Ticket の購読を所有し、購読中の同期的な終了も扱う。 */
export class EventSession {
  private current?: EventSocket;
  private unsubscribe?: () => void;

  attach(
    socket: EventSocket,
    subscribe: () => () => void,
    onClose: (error: FlareLobbyError) => void,
  ): boolean {
    this.stop("replaced");
    this.current = socket;
    const offEvents = subscribe();
    const offClose = socket.onClose((error) => {
      if (this.current !== socket) return;
      delete this.current;
      onClose(error);
    });
    this.unsubscribe = () => {
      offEvents();
      offClose();
    };
    if (this.current === socket) return true;
    this.unsubscribe();
    delete this.unsubscribe;
    return false;
  }

  resync(reason: string): void {
    this.current?.close(1000, reason);
  }

  stop(reason: string): void {
    this.unsubscribe?.();
    delete this.unsubscribe;
    this.current?.close(1000, reason);
    delete this.current;
  }
}
