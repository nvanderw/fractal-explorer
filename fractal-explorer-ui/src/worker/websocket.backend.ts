import { type ClientMessage, type ServerMessage } from "../api.ts";
import { type Backend, type BackendSink } from "./backend.ts";
import { decodeFrame } from "./frame.decoder.ts";

export function startWebSocketBackend(sink: BackendSink): Backend {
  const webSocket = new WebSocket(`ws://${globalThis.location.host}/ws/stream_fractal`);
  webSocket.binaryType = "arraybuffer";
  webSocket.addEventListener("message", (event: MessageEvent) => {
    if (typeof event.data === "string") {
      sink.onInit_(JSON.parse(event.data) as ServerMessage);
      return;
    }
    sink.onFrame_(decodeFrame(event.data as ArrayBuffer));
  });
  webSocket.addEventListener("close", sink.onClose_);

  return {
    send_: (message: ClientMessage): void => {
      if (webSocket.readyState === WebSocket.OPEN) {
        webSocket.send(JSON.stringify(message));
      }
    },
  };
}
