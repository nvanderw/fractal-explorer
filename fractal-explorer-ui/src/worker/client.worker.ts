import { type ClientMessage, type ServerMessage, type WorkerMessage } from "../api.ts";
import { assert } from "../assert.ts";
import * as Message from "../message.types.ts";
import { type Backend, type BackendSink } from "./backend.ts";
import { type DecodedFrame } from "./frame.decoder.ts";
import { OverlayRenderer } from "./overlay.renderer.ts";
import { startWebSocketBackend } from "./websocket.backend.ts";

interface ClientState {
  readonly fractalCanvas_: OffscreenCanvas;
  readonly fractalContext_: OffscreenCanvasRenderingContext2D;
  imageData_: ImageData;
  buffer_: Uint32Array;
  readonly overlay_: OverlayRenderer;
}

// `static` builds ship the renderer to the browser as wasm; other builds stream frames from the native server.
async function startBackend(sink: BackendSink): Promise<Backend> {
  if (import.meta.env.MODE === "static") {
    return (await import("./wasm.backend.ts")).startWasmBackend(sink);
  }
  return startWebSocketBackend(sink);
}

class FractalClient {
  private state_: ClientState | undefined = undefined;
  private backend_: Backend | undefined = undefined;
  private frameRequested_ = false;
  private fractalDirty_ = false;

  public readonly handleWorkerMessage_ = (event: MessageEvent): void => {
    const message = event.data as WorkerMessage;
    switch (message.type) {
      case Message.INIT: {
        this.init_(message.fractalCanvas, message.overlayCanvas, message.pixelRatio);
        break;
      }
      case Message.OVERLAY_RESIZE: {
        assert(this.state_, "OVERLAY_RESIZE called before initialization");
        if (this.state_.overlay_.resize_(message.width, message.height, message.pixelRatio)) {
          this.scheduleFrame_();
        }
        break;
      }
      case Message.INDICATOR_SETTINGS: {
        assert(this.state_, "INDICATOR_SETTINGS called before initialization");
        this.state_.overlay_.setIndicators_(message.renderIndicator, message.splitIndicator, message.completionIndicator);
        this.scheduleFrame_();
        break;
      }
      case Message.RESIZE: {
        this.updateFractalSize_(message.width, message.height);
        this.sendClientMessage_(message);
        break;
      }
      case Message.PAN:
      case Message.ZOOM:
      case Message.FRACTAL_SETTINGS:
      case Message.RENDER_SETTINGS:
      case Message.COLOR_SETTINGS:
      case Message.THREAD_SETTINGS:
      case Message.GPU_SETTINGS:
      case Message.RESET_VIEW: {
        this.sendClientMessage_(message);
        break;
      }
    }
  };

  private readonly sink_: BackendSink = {
    onInit_: (message: ServerMessage): void => {
      globalThis.postMessage(message);
    },
    onFrame_: (frame: DecodedFrame): void => {
      assert(this.state_, "onFrame_ called before initialization");
      if (frame.width_ !== this.state_.fractalCanvas_.width || frame.height_ !== this.state_.fractalCanvas_.height) return;

      this.state_.buffer_.set(frame.pixels_);
      this.fractalDirty_ = true;
      this.state_.overlay_.updateTelemetry_(frame, globalThis.performance.now());
      this.scheduleFrame_();
    },
    onClose_: (): void => {
      assert(this.state_, "onClose_ called before initialization");
      this.state_.overlay_.clear_();
      this.scheduleFrame_();
    },
  };

  private init_(fractalCanvas: OffscreenCanvas, overlayCanvas: OffscreenCanvas, pixelRatio: number): void {
    const fractalContext = fractalCanvas.getContext("2d");
    assert(fractalContext, "Failed to get fractal Offscreen 2D context");
    const overlay = new OverlayRenderer(overlayCanvas, pixelRatio);

    const imageData = fractalContext.createImageData(fractalCanvas.width, fractalCanvas.height);
    const buffer = new Uint32Array(imageData.data.buffer);

    this.state_ = {
      fractalCanvas_: fractalCanvas,
      fractalContext_: fractalContext,
      imageData_: imageData,
      buffer_: buffer,
      overlay_: overlay,
    };

    void this.connectBackend_();
  }

  private async connectBackend_(): Promise<void> {
    this.backend_ = await startBackend(this.sink_);
  }

  private scheduleFrame_(): void {
    if (this.frameRequested_) return;
    this.frameRequested_ = true;
    globalThis.requestAnimationFrame(this.renderFrame_);
  }

  private readonly renderFrame_ = (now: number): void => {
    this.frameRequested_ = false;
    assert(this.state_, "renderFrame_ called before initialization");

    if (this.fractalDirty_) {
      this.state_.fractalContext_.putImageData(this.state_.imageData_, 0, 0);
      this.fractalDirty_ = false;
    }

    const keepAnimating = this.state_.overlay_.render_(
      now,
      this.state_.fractalCanvas_.width,
      this.state_.fractalCanvas_.height,
    );
    if (keepAnimating) {
      this.scheduleFrame_();
    }
  };

  private updateFractalSize_(width: number, height: number): void {
    assert(this.state_, "updateFractalSize_ called before initialization");
    if (this.state_.fractalCanvas_.width === width && this.state_.fractalCanvas_.height === height) return;
    this.state_.fractalCanvas_.width = width;
    this.state_.fractalCanvas_.height = height;
    this.state_.imageData_ = this.state_.fractalContext_.createImageData(width, height);
    this.state_.buffer_ = new Uint32Array(this.state_.imageData_.data.buffer);
    this.fractalDirty_ = false;
    this.state_.overlay_.clear_();
    this.scheduleFrame_();
  }

  private sendClientMessage_(message: ClientMessage): void {
    this.backend_?.send_(message);
  }
}

const client = new FractalClient();
globalThis.addEventListener("message", client.handleWorkerMessage_);
