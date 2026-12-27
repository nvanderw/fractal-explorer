import { type ServerMessage } from "../../core_protocol/protocol_api.ts";
import {
  type WorkerMessage,
  type WorkerPassComplete,
  type WorkerRenderActivity,
} from "../../core_worker/worker_api.ts";

export const SERVER_WORKER_RECONNECT = 10;
export const SERVER_WORKER_VISIBILITY = 11;
export const SERVER_CONNECTION_STATUS = 12;

export const CONNECTION_RECONNECTING = "reconnecting";
export const CONNECTION_DISCONNECTED = "disconnected";
export const CONNECTION_SUPERSEDED = "superseded";

export type ServerConnectionState =
  | typeof CONNECTION_RECONNECTING
  | typeof CONNECTION_DISCONNECTED
  | typeof CONNECTION_SUPERSEDED;

export interface ServerWorkerReconnect {
  readonly type: typeof SERVER_WORKER_RECONNECT;
  readonly force: boolean;
}

export interface ServerWorkerVisibility {
  readonly type: typeof SERVER_WORKER_VISIBILITY;
  readonly visible: boolean;
}

export type ServerWorkerIncomingMessage =
  | WorkerMessage
  | ServerWorkerReconnect
  | ServerWorkerVisibility;

export interface ServerConnectionStatus {
  readonly type: typeof SERVER_CONNECTION_STATUS;
  readonly status: ServerConnectionState;
}

export type ServerWorkerOutgoingMessage =
  | ServerMessage
  | ServerConnectionStatus
  | WorkerPassComplete
  | WorkerRenderActivity;
