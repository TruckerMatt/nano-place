// Keeps the live update socket open and says when updates were missed.

export interface LiveSocketHandlers {
  /** `missedUpdates` is true after any earlier attempt that failed or closed. */
  onOpen(missedUpdates: boolean): void;
  onClose(): void;
  onMessage(data: string): void;
}

const PING_INTERVAL_MS = 30_000;
const MAX_RETRY_DELAY_MS = 15_000;

export function openLiveSocket(
  url: string,
  handlers: LiveSocketHandlers,
  createSocket: (url: string) => WebSocket = (u) => new WebSocket(u)
): void {
  let retryDelay = 1000;
  let missedUpdates = false;

  const retry = () => {
    missedUpdates = true;
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(MAX_RETRY_DELAY_MS, retryDelay * 2);
  };

  const connect = () => {
    let ws: WebSocket;
    try {
      ws = createSocket(url);
    } catch {
      retry();
      return;
    }
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    ws.addEventListener("open", () => {
      retryDelay = 1000;
      pingTimer = setInterval(() => {
        if (ws.readyState === 1) ws.send("ping");
      }, PING_INTERVAL_MS);
      handlers.onOpen(missedUpdates);
      missedUpdates = false;
    });
    ws.addEventListener("message", (evt) => {
      if (typeof evt.data === "string") handlers.onMessage(evt.data);
    });
    ws.addEventListener("close", () => {
      clearInterval(pingTimer);
      handlers.onClose();
      retry();
    });
  };

  connect();
}
