import { type GpuBuffer, type GpuComputePipeline, type GpuDevice, type GpuNavigator, type WasmBackend } from "../api.ts";
import * as Gpu from "../gpu.types.ts";
import { type BandSpec, type JobSpec, type PassSpec, adaptRows, packBand, packPicks, parseJob } from "./gpu.job.ts";
import shaderSource from "./perturbation.wgsl?raw";

const SHADER_STAGE_COMPUTE = 4;
const BAND_TARGET_MS = 80;
const CHUNK_TARGET_MS = 40;
const MAX_BAND_PIXELS = 1 << 24;
const INITIAL_CELL_ROWS = 8;
const MAX_SAMPLES_PER_AXIS = 64;
const BYTES_PER_PIXEL = 4;
const SUM_BYTES_PER_CELL = 12;

/** Why a job stopped before finishing: it was cancelled, or it yielded at `row_` so the scheduler can split it. */
interface Stop {
  readonly outcome_: number;
  readonly row_: number;
}

interface JobResources {
  readonly spec_: JobSpec;
  readonly orbit_: GpuBuffer;
  readonly palette_: GpuBuffer;
}

/** A buffer that only ever grows, so a steady stream of bands reuses one allocation. */
class Scratch {
  private buffer_: GpuBuffer | undefined = undefined;
  private size_ = 0;

  public ensure_(device: GpuDevice, size: number, usage: number): GpuBuffer {
    if (this.buffer_ === undefined || this.size_ < size) {
      this.buffer_?.destroy();
      this.size_ = Math.max(size, this.size_ * 2);
      this.buffer_ = device.createBuffer({ size: this.size_, usage });
    }
    return this.buffer_;
  }
}

export async function requestGpuDevice(): Promise<GpuDevice | undefined> {
  try {
    const adapter = await (globalThis.navigator as unknown as GpuNavigator).gpu?.requestAdapter();
    return await adapter?.requestDevice();
  } catch {
    return undefined;
  }
}

function layoutEntry(binding: number, type: "uniform" | "storage" | "read-only-storage", dynamic = false) {
  return { binding, visibility: SHADER_STAGE_COMPUTE, buffer: { type, hasDynamicOffset: dynamic } } as const;
}

/**
 * Runs the jobs Rust hands to the GPU worker slot. Rust decides what to render and when to split or cancel; this only dispatches
 * row bands of the perturbation kernel, reads them back into the shared image, and reports progress.
 */
export class GpuRunner {
  private readonly device_: GpuDevice;
  private readonly backend_: WasmBackend;
  private readonly memory_: WebAssembly.Memory;
  private readonly onFailure_: () => void;
  private readonly accumulate_: GpuComputePipeline;
  private readonly resolve_: GpuComputePipeline;
  private readonly groupLayout_: object;
  private readonly pickLayout_: object;
  private readonly bandUniform_: GpuBuffer;
  private readonly picks_: GpuBuffer;
  private readonly sums_ = new Scratch();
  private readonly pixels_ = new Scratch();
  private readonly staging_ = new Scratch();
  private pickSamples_ = 0;
  private cellRows_ = INITIAL_CELL_ROWS;
  private chunk_ = 1;
  private busy_ = false;
  private failed_ = false;

  constructor(device: GpuDevice, backend: WasmBackend, memory: WebAssembly.Memory, onFailure: () => void) {
    this.device_ = device;
    this.backend_ = backend;
    this.memory_ = memory;
    this.onFailure_ = onFailure;
    this.groupLayout_ = device.createBindGroupLayout({
      entries: [
        layoutEntry(0, "uniform"),
        layoutEntry(1, "read-only-storage"),
        layoutEntry(2, "read-only-storage"),
        layoutEntry(3, "storage"),
        layoutEntry(4, "storage"),
      ],
    });
    this.pickLayout_ = device.createBindGroupLayout({ entries: [layoutEntry(0, "uniform", true)] });
    const module = device.createShaderModule({ code: shaderSource });
    const kernel = (entryPoint: string, bindGroupLayouts: readonly object[]): GpuComputePipeline =>
      device.createComputePipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts }),
        compute: { module, entryPoint },
      });
    this.accumulate_ = kernel("accumulate", [this.groupLayout_, this.pickLayout_]);
    this.resolve_ = kernel("resolve", [this.groupLayout_]);
    this.bandUniform_ = device.createBuffer({ size: Gpu.BAND_UNIFORM_BYTES, usage: Gpu.USAGE_UNIFORM | Gpu.USAGE_COPY_DST });
    this.picks_ = device.createBuffer({
      size: MAX_SAMPLES_PER_AXIS * MAX_SAMPLES_PER_AXIS * Gpu.PICK_STRIDE_BYTES,
      usage: Gpu.USAGE_UNIFORM | Gpu.USAGE_COPY_DST,
    });
    void this.watchForLoss_();
  }

  private async watchForLoss_(): Promise<void> {
    await this.device_.lost;
    this.failed_ = true;
    this.onFailure_();
  }

  /** Polled from the worker's event loop; claims a job from Rust whenever the GPU is idle. */
  public readonly pump_ = (): void => {
    if (this.busy_ || !this.backend_.gpuTakeJob()) return;
    this.busy_ = true;
    void this.runJob_().finally(() => {
      this.busy_ = false;
    });
  };

  private async runJob_(): Promise<void> {
    const { memory_: memory, backend_: backend } = this;
    const params = new Float64Array(memory.buffer, backend.gpuParamsPtr(), backend.gpuParamsLen()).slice();
    const spec = parseJob(params);
    const firstPass = spec.passes_[0];
    if (firstPass === undefined || this.failed_) {
      this.abandon_(firstPass?.index_ ?? 0, spec.startRow_);
      return;
    }
    try {
      await this.execute_(spec);
    } catch {
      this.failed_ = true;
      this.onFailure_();
      this.abandon_(firstPass.index_, spec.startRow_);
    }
  }

  /** Hands an unusable job back: cancelled if Rust asked, otherwise stopped at its start so the CPU can take it. */
  private abandon_(passIndex: number, row: number): void {
    if (this.backend_.gpuInterrupt() === Gpu.INTERRUPT_CANCEL) {
      this.backend_.gpuFinish(Gpu.OUTCOME_CANCELLED, 0, 0);
      return;
    }
    this.backend_.gpuFinish(Gpu.OUTCOME_STOPPED, passIndex, row);
  }

  private async execute_(spec: JobSpec): Promise<void> {
    const job = this.uploadJob_(spec);
    try {
      for (const [position, pass] of spec.passes_.entries()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- bands run strictly in order: each needs the previous staging
        const stop = await this.runPass_(job, pass, position === 0 ? spec.startRow_ : 0);
        if (stop !== undefined) {
          this.backend_.gpuFinish(stop.outcome_, pass.index_, stop.row_);
          return;
        }
      }
      this.backend_.gpuFinish(Gpu.OUTCOME_COMPLETE, 0, 0);
    } finally {
      job.orbit_.destroy();
      job.palette_.destroy();
    }
  }

  private uploadJob_(spec: JobSpec): JobResources {
    const { device_: device, memory_: memory } = this;
    const orbit = device.createBuffer({
      size: spec.orbitLen_ * 2 * Float32Array.BYTES_PER_ELEMENT,
      usage: Gpu.USAGE_STORAGE | Gpu.USAGE_COPY_DST,
    });
    device.queue.writeBuffer(orbit, 0, new Float32Array(memory.buffer, spec.orbitWord_ * 4, spec.orbitLen_ * 2).slice());
    const palette = device.createBuffer({
      size: spec.paletteLen_ * Uint32Array.BYTES_PER_ELEMENT,
      usage: Gpu.USAGE_STORAGE | Gpu.USAGE_COPY_DST,
    });
    device.queue.writeBuffer(palette, 0, new Uint32Array(memory.buffer, spec.paletteWord_ * 4, spec.paletteLen_).slice());
    return { spec_: spec, orbit_: orbit, palette_: palette };
  }

  private async runPass_(job: JobResources, pass: PassSpec, startRow: number): Promise<Stop | undefined> {
    const { spec_: spec } = job;
    this.uploadPicks_(pass.samples_);
    const maxCellRows = Math.max(1, Math.floor(MAX_BAND_PIXELS / (spec.rectWidth_ * pass.step_)));
    let row = startRow;
    while (row < spec.rectHeight_) {
      const flag = this.backend_.gpuInterrupt();
      if (flag !== 0) return this.stopFor_(flag, row);

      const rows = Math.min(this.cellRows_ * pass.step_, spec.rectHeight_ - row);
      const started = performance.now();
      // oxlint-disable-next-line eslint/no-await-in-loop -- bands run strictly in order: each needs the previous staging
      const stop = await this.runBand_(job, { pass_: pass, row_: row, rows_: rows });
      if (stop !== undefined) return stop;
      this.backend_.gpuReport(pass.index_, row, rows);
      this.cellRows_ = adaptRows(this.cellRows_, performance.now() - started, BAND_TARGET_MS, [1, maxCellRows]);
      row += rows;
    }
    return undefined;
  }

  private stopFor_(flag: number, row: number): Stop {
    return flag === Gpu.INTERRUPT_CANCEL
      ? { outcome_: Gpu.OUTCOME_CANCELLED, row_: 0 }
      : { outcome_: Gpu.OUTCOME_STOPPED, row_: row };
  }

  private uploadPicks_(samples: number): void {
    if (this.pickSamples_ === samples) return;
    this.device_.queue.writeBuffer(this.picks_, 0, packPicks(samples));
    this.pickSamples_ = samples;
  }

  private async runBand_(job: JobResources, band: BandSpec): Promise<Stop | undefined> {
    const { spec_: spec } = job;
    const { step_: step, samples_: samples } = band.pass_;
    const cells: [number, number] = [Math.ceil(spec.rectWidth_ / step), Math.ceil(band.rows_ / step)];
    const pixelBytes = spec.rectWidth_ * band.rows_ * BYTES_PER_PIXEL;
    const sums = this.sums_.ensure_(
      this.device_,
      cells[0] * cells[1] * SUM_BYTES_PER_CELL,
      Gpu.USAGE_STORAGE | Gpu.USAGE_COPY_DST,
    );
    const pixels = this.pixels_.ensure_(this.device_, pixelBytes, Gpu.USAGE_STORAGE | Gpu.USAGE_COPY_SRC);
    const staging = this.staging_.ensure_(this.device_, pixelBytes, Gpu.USAGE_MAP_READ | Gpu.USAGE_COPY_DST);
    this.device_.queue.writeBuffer(this.bandUniform_, 0, packBand(spec, band));
    const group = this.device_.createBindGroup({
      layout: this.groupLayout_,
      entries: [
        { binding: 0, resource: { buffer: this.bandUniform_ } },
        { binding: 1, resource: { buffer: job.orbit_ } },
        { binding: 2, resource: { buffer: job.palette_ } },
        { binding: 3, resource: { buffer: sums } },
        { binding: 4, resource: { buffer: pixels } },
      ],
    });

    const stop = await this.accumulateSamples_(group, [sums, samples * samples], cells, band.row_);
    if (stop !== undefined) return stop;
    await this.resolveBand_(group, cells, [pixels, staging], pixelBytes);
    this.copyBand_(spec, band, staging);
    return undefined;
  }

  /** Adds every sub-sample of the band into `sums`, in chunks small enough to stay responsive to cancel and split. */
  private async accumulateSamples_(
    group: object,
    [sums, total]: readonly [GpuBuffer, number],
    cells: readonly [number, number],
    row: number,
  ): Promise<Stop | undefined> {
    const pickGroup = this.device_.createBindGroup({
      layout: this.pickLayout_,
      entries: [{ binding: 0, resource: { buffer: this.picks_, size: 2 * Uint32Array.BYTES_PER_ELEMENT } }],
    });
    let first = 0;
    while (first < total) {
      const count = Math.min(this.chunk_, total - first);
      const encoder = this.device_.createCommandEncoder();
      if (first === 0) encoder.clearBuffer(sums);
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.accumulate_);
      pass.setBindGroup(0, group);
      for (let pick = first; pick < first + count; pick += 1) {
        pass.setBindGroup(1, pickGroup, [pick * Gpu.PICK_STRIDE_BYTES]);
        pass.dispatchWorkgroups(Math.ceil(cells[0] / Gpu.WORKGROUP_SIZE), Math.ceil(cells[1] / Gpu.WORKGROUP_SIZE));
      }
      pass.end();

      const started = performance.now();
      this.device_.queue.submit([encoder.finish()]);
      // oxlint-disable-next-line eslint/no-await-in-loop -- each chunk is timed and checked for cancel before the next
      await this.device_.queue.onSubmittedWorkDone();
      this.chunk_ = adaptRows(this.chunk_, performance.now() - started, CHUNK_TARGET_MS, [1, total]);
      first += count;

      const flag = this.backend_.gpuInterrupt();
      if (flag !== 0) return this.stopFor_(flag, row);
    }
    return undefined;
  }

  private async resolveBand_(
    group: object,
    cells: readonly [number, number],
    [pixels, staging]: readonly [GpuBuffer, GpuBuffer],
    pixelBytes: number,
  ): Promise<void> {
    const encoder = this.device_.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.resolve_);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(cells[0] / Gpu.WORKGROUP_SIZE), Math.ceil(cells[1] / Gpu.WORKGROUP_SIZE));
    pass.end();
    encoder.copyBufferToBuffer(pixels, 0, staging, 0, pixelBytes);
    this.device_.queue.submit([encoder.finish()]);
    await staging.mapAsync(Gpu.MAP_MODE_READ);
  }

  /** Copies the mapped band into its rows of the shared image, then releases the staging buffer. */
  private copyBand_(spec: JobSpec, band: BandSpec, staging: GpuBuffer): void {
    const pixels = new Uint32Array(staging.getMappedRange(), 0, spec.rectWidth_ * band.rows_);
    const image = new Uint32Array(this.memory_.buffer);
    for (let row = 0; row < band.rows_; row += 1) {
      const target = spec.imageWord_ + (spec.rectY_ + band.row_ + row) * spec.imageWidth_ + spec.rectX_;
      image.set(pixels.subarray(row * spec.rectWidth_, (row + 1) * spec.rectWidth_), target);
    }
    staging.unmap();
  }
}
