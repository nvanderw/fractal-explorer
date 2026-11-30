import { type ClientMessage, type ServerMessage } from "../api.ts";
import { type DecodedFrame } from "./frame.decoder.ts";

/** Receives everything a render backend produces (a WebSocket server or the in-browser wasm renderer). */
export interface BackendSink {
  readonly onInit_: (message: ServerMessage) => void;
  readonly onFrame_: (frame: DecodedFrame) => void;
  readonly onClose_: () => void;
}

export interface Backend {
  readonly send_: (message: ClientMessage) => void;
}
