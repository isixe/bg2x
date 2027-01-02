/// <reference lib="webworker" />

import * as ort from 'onnxruntime-web';
import type { ModelLoadStage, WorkerMessage } from '../type';
import { getMaxSessionThreads } from '../config/concurrency';

// numThreads > 1 deadlocks InferenceSession.create() forever under Electron's
// app:// (Emscripten pthread pool race, microsoft/onnxruntime#26858): A/B tested
// 8 threads => stuck, 1 thread => loads. Browsers keep full multithreading.
const isElectron = typeof navigator !== 'undefined' && navigator.userAgent.includes('Electron');
ort.env.wasm.numThreads = isElectron ? 1 : getMaxSessionThreads();
// Fail wasm backend init instead of hanging forever (0 = no timeout).
ort.env.wasm.initTimeout = 30_000;
console.log(
  `[worker] init numThreads=${ort.env.wasm.numThreads} electron=${isElectron} isolated=${typeof self !== 'undefined' && self.crossOriginIsolated}`,
);

// ── Tiling ────────────────────────────────────────────────────────────────────
// The whole image used to go through a single tensor, which blows past the
// wasm32 int32 tensor limits (SafeIntOnOverflow in safeint.h) for anything
// bigger than ~0.5MP and pins the GPU with a huge allocation. We now run the
// network over overlapping tiles and blend them back, so each inference stays
// small and safe regardless of input size. Tile edges are kept on a multiple of
// 64 (the granularity Swin2SR needs) so tiles stay aligned; the overlap is
// feathered so the seams are invisible. Small networks override the default tile
// size via their model entry — a larger tile shrinks the re-computed border.
const DEFAULT_TILE_SIZE = 256;
// Swin2SR only accepts sizes on this granularity; the tile edge must stay a multiple.
const TILE_SIZE_GRANULARITY = 64;
const MAX_TILE_SIZE = 1024;
// 16px of source overlap is enough for the feathered blend to hide seams while
// roughly halving the re-computed border pixels versus a 32px overlap
// ((256/240)² ≈ 1.14 vs (256/224)² ≈ 1.31 → ~13% fewer pixels overall).
const TILE_OVERLAP = 16;

/**
 * Snap a requested tile edge to a size the networks accept. Anything missing or
 * non-finite keeps the default; the result is always a multiple of
 * TILE_SIZE_GRANULARITY and bounded so one tile's buffers cannot exhaust memory.
 */
function normalizeTileSize(size?: number): number {
  if (size == null || !Number.isFinite(size)) return DEFAULT_TILE_SIZE;
  const snapped = Math.round(size / TILE_SIZE_GRANULARITY) * TILE_SIZE_GRANULARITY;
  return Math.min(MAX_TILE_SIZE, Math.max(TILE_SIZE_GRANULARITY, snapped));
}

// Rebuild the session on CPU if a single tile's inference does not settle in
// this window — guards against a dead GPU kernel / lost device that would
// otherwise leave the promise pending forever.
const INFER_TIMEOUT_MS = 300_000;
// Warm-up runs the exact tile shape once before real work; keep it bounded too,
// otherwise a dead GPU kernel wedges model loading until the main-thread timeout.
const GPU_WARMUP_TIMEOUT_MS = 60_000;
const WASM_WARMUP_TIMEOUT_MS = 60_000;

// The stitched native output is one RGBA buffer plus a canvas. Beyond these
// bounds browsers either refuse the canvas or OOM, so fail with a clear message
// instead of a cryptic runtime crash.
const MAX_OUTPUT_DIMENSION = 16_384;
const MAX_OUTPUT_PIXELS = 200_000_000;

class AbortError extends Error {
  constructor() {
    super('Processing aborted');
    this.name = 'AbortError';
  }
}

class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimeoutError';
  }
}

/** A backend corruption we cannot recover from in place — the pool rebuilds the worker and retries. */
const FATAL_PATTERN =
  /memory access out of bounds|cannot enlarge memory|out of memory|allocation failed|RangeError|Aborted|RuntimeError|Assertion failed|OOM/i;

let session: ort.InferenceSession | null = null;
let currentModelId: string | null = null;
let currentGpu = false;
/** Source used to build the current session; kept so we can rebuild it on CPU if GPU inference fails. */
let currentSource: string | ArrayBuffer | Uint8Array | null = null;

/** Thread count the current session was built with; ORT reads it only at build time. */
let sessionThreads = isElectron ? 1 : getMaxSessionThreads();
/** Tile edge used by warm-up and every job until a `load-model` says otherwise. */
let currentTileSize = DEFAULT_TILE_SIZE;
/** User's GPU intent, independent of whether the live session actually runs on GPU. */
let wantsGpu = true;
/** Channels-last is only a win on some graphs, so the model registry opts in. */
let gpuPreferredLayout: 'NCHW' | 'NHWC' | undefined;
let wasmExecutionMode: 'sequential' | 'parallel' | undefined;
let gpuInferTimeoutMs: number | null = null;
/** A thread/EP change arrived while a session exists; rebuild it at the next task boundary. */
let sessionStale = false;

/** Set by an `abort` message; checked between tiles so cancellation is prompt. */
let abortRequested = false;
/** True while a job is running, so a device-loss callback does not pull the session out from under it. */
let processing = false;

/**
 * Messages arrive as macrotasks, so an `abort` queued while a tile run blocks
 * this thread is only dispatched after that run returns — yielding once per tile
 * lets it land before the next tile starts instead of a tile later.
 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Id of the job in flight, echoed in every reply so stale results can be dropped. */
let currentJobId: number | null = null;

/** Serialises inference so a replacement job never runs while the cancelled one unwinds. */
let jobChain: Promise<void> = Promise.resolve();

/** ORT WASM binary shared by the pool (fetched once) instead of one fetch per worker. */
let providedWasmBuffer: SharedArrayBuffer | ArrayBuffer | null = null;
let wasmBinaryApplied = false;
/** Model bytes shared by the pool, keyed by model id — a view over the pool's SAB, not a copy. */
const providedModelBuffers = new Map<string, Uint8Array>();

type GpuDeviceLike = {
  lost: Promise<{ reason?: string; message?: string }>;
  destroy?: () => void;
};
/** Memoised adapter probe; failures are not cached because they can be transient. */
let adapterProbe: Promise<boolean> | null = null;
/**
 * Devices we already attached a `lost` watcher to. ORT 1.24.3 creates its own
 * default GPUDevice with the instance feature (`TimedWaitAny`) its native EP
 * needs; creating/injecting a user GPUDevice hits `Failed to wait for the
 * operation:3` on the first GPU sync because that imported instance lacks it.
 * We read the ORT-owned device back from `ort.env.webgpu.device` instead.
 */
const watchedGpuDevices = new WeakSet<GpuDeviceLike>();
/** The ORT-owned device backing the live GPU session, if any. */
let activeGpuDevice: GpuDeviceLike | null = null;
/** GPU is skipped until reset when an adapter is missing or this model's GPU session failed. */
let gpuFailed = false;
let gpuFailedModelId: string | null = null;
/**
 * After the ORT-owned default device is lost or destroyed, this worker stops
 * attempting GPU sessions; the pool rebuilds workers before re-enabling GPU.
 */
let gpuDeviceUnusable = false;

const workerScope = self as unknown as { name?: string };
// ORT derives its wasm thread pool from this same module: each pthread worker
// re-runs this file and must keep its own internal `onmessage` handshake, so only
// the pool-facing instance (named anything but `em-pthread…`) installs the router.
const isOrtPthreadWorker = workerScope.name?.startsWith('em-pthread') ?? false;

if (!isOrtPthreadWorker) {
  self.onmessage = async (e: MessageEvent<WorkerMessage>) => {
    const message = e.data;

    switch (message.type) {
      case 'load-model':
        await loadModel(
          message.payload.modelId,
          message.payload.modelData,
          message.payload.gpu ?? false,
          message.payload.numThreads,
          message.payload.warmup ?? false,
          message.payload.tileSize,
          message.payload.preferredLayout,
          message.payload.gpuProbeTimeoutMs,
          message.payload.wasmExecutionMode,
        );
        break;
      case 'process': {
        const payload = message.payload;
        jobChain = jobChain.then(() => processImage(payload));
        await jobChain;
        break;
      }
      case 'configure-worker':
        configureWorker(message.payload.numThreads, message.payload.gpu);
        break;
      case 'abort':
        abortRequested = true;
        break;
      case 'provide-wasm':
        providedWasmBuffer = message.payload.buffer;
        applyProvidedWasmBinary();
        break;
      case 'provide-model':
        providedModelBuffers.set(message.payload.modelId, new Uint8Array(message.payload.buffer));
        break;
    }
  };
}

/** Copy the pool-shared WASM bytes into the regular ArrayBuffer ORT needs at compile time. */
function applyProvidedWasmBinary() {
  if (wasmBinaryApplied || !providedWasmBuffer) return;
  wasmBinaryApplied = true;
  const wasmEnv = ort.env.wasm as unknown as { wasmBinary?: ArrayBuffer };
  if (providedWasmBuffer instanceof ArrayBuffer) {
    wasmEnv.wasmBinary = providedWasmBuffer;
    return;
  }
  const bytes = new Uint8Array(providedWasmBuffer.byteLength);
  bytes.set(new Uint8Array(providedWasmBuffer));
  wasmEnv.wasmBinary = bytes.buffer;
}

function resetAdapterProbe() {
  adapterProbe = null;
}

function getOrtGpuDevice(): GpuDeviceLike | null {
  const env = ort.env.webgpu as unknown as { device?: GpuDeviceLike | null };
  return env.device ?? null;
}

function clearOrtGpuDevice(device?: GpuDeviceLike | null) {
  const env = ort.env.webgpu as unknown as { device?: GpuDeviceLike | null };
  if (!device || env.device === device) env.device = undefined;
  if (!device || activeGpuDevice === device) activeGpuDevice = null;
}

/**
 * Abort a run that may still be pending on the ORT-owned device. Destroying the
 * device is a last resort: ORT's default WebGPU context can retain broken state,
 * so this worker stops trying GPU and the pool replaces it when GPU is retried.
 */
function destroyGpuDevice() {
  const device = activeGpuDevice ?? getOrtGpuDevice();
  clearOrtGpuDevice(device);
  activeGpuDevice = null;
  gpuDeviceUnusable = true;
  if (!device?.destroy) return;
  try {
    device.destroy();
  } catch {
    /* device already gone */
  }
}

function gpuUnavailableReason(): string {
  const hasGpuApi = typeof navigator !== 'undefined' && 'gpu' in navigator;
  return hasGpuApi
    ? 'WebGPU adapter or device unavailable'
    : 'WebGPU needs a secure context (localhost or HTTPS)';
}

async function probeWebGpuAdapter(): Promise<boolean> {
  if (adapterProbe) return adapterProbe;
  const probe = (async () => {
    try {
      const gpu = (
        navigator as unknown as {
          gpu?: { requestAdapter(): Promise<unknown> };
        }
      ).gpu;
      if (!gpu) return false;
      return (await gpu.requestAdapter()) != null;
    } catch {
      return false;
    }
  })();
  adapterProbe = probe;
  const available = await probe;
  if (!available && adapterProbe === probe) adapterProbe = null;
  return available;
}

/** Degrade to WASM the moment the GPU device ORT is using is lost. */
function watchGpuDeviceLoss(device: GpuDeviceLike) {
  if (watchedGpuDevices.has(device)) return;
  watchedGpuDevices.add(device);
  void device.lost
    .then(async (info) => {
      // Ignore devices we deliberately released or destroyed.
      if (activeGpuDevice !== device) return;
      clearOrtGpuDevice(device);
      activeGpuDevice = null;
      gpuDeviceUnusable = true;
      resetAdapterProbe();
      const lostModelId = currentModelId;
      const reason = info?.message ?? info?.reason ?? 'unknown';
      if (!gpuFailed) {
        gpuFailed = true;
        gpuFailedModelId = lostModelId;
        postGpuStatus(false, `GPU device lost: ${reason}`, true);
      }
      // Leave the session alone while a tile is running: its failure path needs
      // currentSource/currentGpu to rebuild on WASM and retry the tile.
      if (!processing) await releaseSession();
    })
    .catch(() => {
      /* device.lost itself should not reject; nothing more to watch */
    });
}

/** Watch the default device ORT creates for a fresh WebGPU session. */
function watchOrtGpuDevice() {
  const device = getOrtGpuDevice();
  if (!device) return;
  activeGpuDevice = device;
  watchGpuDeviceLoss(device);
}

function postGpuStatus(active: boolean, reason?: string, permanent = false) {
  if (!active && reason) console.warn(`[worker] gpu inactive: ${reason}`);
  self.postMessage({
    type: 'gpu-status',
    payload: { active, reason, permanent: permanent || undefined },
  });
}

async function releaseSessionInstance(target: ort.InferenceSession | null) {
  if (!target) return;
  try {
    await target.release();
  } catch {
    /* session already gone */
  }
}

async function releaseSession(clearSource = true) {
  const previous = session;
  session = null;
  currentGpu = false;
  clearOrtGpuDevice();
  if (clearSource) {
    currentModelId = null;
    currentSource = null;
  }
  await releaseSessionInstance(previous);
}

/**
 * Apply a new thread budget and/or GPU intent. ORT bakes `numThreads` into a
 * session at creation, so a change only takes effect after a rebuild; we flag
 * the live session stale and rebuild from the cached source at the next task
 * boundary instead of re-transferring the model just to change the thread count.
 */
function configureWorker(numThreads: number, gpu?: boolean) {
  if (gpu !== undefined && gpu !== wantsGpu) {
    wantsGpu = gpu;
    // Re-enabling GPU is an explicit user intent: give the adapter another chance.
    if (gpu) {
      gpuFailed = false;
      gpuFailedModelId = null;
      resetAdapterProbe();
    }
    if (session) sessionStale = true;
  }
  const clamped = Math.max(1, Math.min(getMaxSessionThreads(), Math.floor(numThreads)));
  if (clamped === sessionThreads) return;
  sessionThreads = clamped;
  if (!isElectron) ort.env.wasm.numThreads = clamped;
  if (session) sessionStale = true;
}

/**
 * Rebuild the live session from the cached source so a pending thread/GPU
 * change lands. The old session is released first: on WebGPU holding two
 * sessions on the same device can keep the old allocations alive and make the
 * replacement fail to allocate.
 */
async function applyPendingThreadChange() {
  if (!sessionStale) return;
  sessionStale = false;
  const source = currentSource;
  const modelId = currentModelId;
  if (!source || !modelId) return;

  const wantGpu = wantsGpu && !gpuFailed && !gpuDeviceUnusable;
  await releaseSession(false);

  let rebuilt: Awaited<ReturnType<typeof createSession>> | null = null;
  let rebuiltGpu = false;
  try {
    if (wantGpu) {
      try {
        rebuilt = await createSession(source, true);
        rebuiltGpu = true;
      } catch (gpuError) {
        console.warn(`[worker] gpu rebuild failed, falling back to wasm: ${gpuError}`);
        clearOrtGpuDevice();
        gpuFailed = true;
        gpuFailedModelId = modelId;
        postGpuStatus(false, String(gpuError));
      }
    }
    if (!rebuilt) {
      clearOrtGpuDevice();
      rebuilt = await createSession(source, false);
      rebuiltGpu = false;
    }
  } catch (error) {
    sessionStale = true;
    throw error;
  }

  session = rebuilt;
  currentSource = source;
  currentModelId = modelId;
  currentGpu = rebuiltGpu;
  if (rebuiltGpu) postGpuStatus(true);
}

function postProgress(
  progress: number,
  status: string,
  tile?: { done: number; total: number },
  stage?: ModelLoadStage,
) {
  self.postMessage({
    type: 'progress',
    payload: { progress, status, jobId: currentJobId, tile, stage },
  });
}

async function createSession(source: string | ArrayBuffer | Uint8Array, gpu: boolean) {
  if (gpu && gpuDeviceUnusable) {
    throw new Error('WebGPU device is unavailable after a previous failure');
  }
  let executionProviders: ort.InferenceSession.SessionOptions['executionProviders'];
  if (gpu) {
    // Do NOT pass a `device` here on ORT 1.24.3: its user-device import path
    // creates a wgpu instance without `TimedWaitAny`, so the native WebGPU EP
    // fails its first sync with "Failed to wait for the operation:3". Letting
    // ORT own the device also lets us watch it through `ort.env.webgpu.device`.
    // ORT 1.24.3 native defaults to NHWC when `preferredLayout` is omitted, which
    // turns graphs with dynamic H/W (e.g. realesr-general-x4v3) into NHWC via
    // layout transformation; its Resize path then trips allocation reuse with
    // mismatched shapes during warmup. Always send the option explicitly so
    // models without `webgpuLayout` keep the documented NCHW default.
    const provider: { name: 'webgpu'; preferredLayout: 'NCHW' | 'NHWC' } = {
      name: 'webgpu',
      preferredLayout: gpuPreferredLayout ?? 'NCHW',
    };
    // Let unsupported nodes fall through to WASM instead of failing the whole
    // GPU session. The native WebGPU EP supports this partition fallback.
    executionProviders = [provider, 'wasm'];
  } else {
    executionProviders = ['wasm'];
  }
  const options: ort.InferenceSession.SessionOptions = {
    executionProviders,
    graphOptimizationLevel: 'all',
    preferredOutputLocation: 'cpu',
    executionMode: gpu ? 'sequential' : wasmExecutionMode,
  };

  const created =
    typeof source === 'string'
      ? await ort.InferenceSession.create(source, options)
      : // Pass a shared-backed view straight through: only a raw ArrayBuffer needs wrapping.
        await ort.InferenceSession.create(
          source instanceof Uint8Array ? source : new Uint8Array(source),
          options,
        );
  if (gpu) watchOrtGpuDevice();
  return created;
}

/**
 * A freshly created session has not compiled its kernels or materialised its
 * memory arenas yet, so its first run pays that cost on top of a real tile.
 * Burning one dummy tile while the pool is still idle makes the first real tile
 * run at steady-state speed. Bounded so a dead GPU kernel fails warm-up instead
 * of blocking model load until the main-thread timeout.
 */
async function warmupSession(
  target: Awaited<ReturnType<typeof createSession>>,
  tileSize: number,
  gpu: boolean,
) {
  const input = new ort.Tensor('float32', new Float32Array(3 * tileSize * tileSize), [
    1,
    3,
    tileSize,
    tileSize,
  ]);
  const timeoutMs = gpu ? (gpuInferTimeoutMs ?? GPU_WARMUP_TIMEOUT_MS) : WASM_WARMUP_TIMEOUT_MS;
  const run = target.run({ [target.inputNames[0]]: input });
  // Only dispose once the underlying run actually settles: on a timeout it may
  // still be reading the input buffer.
  void run.then(
    () => (input as unknown as { dispose?: () => void }).dispose?.(),
    () => (input as unknown as { dispose?: () => void }).dispose?.(),
  );
  await withTimeout(run, timeoutMs, 'Model warmup');
}

async function loadModel(
  modelId: string,
  modelData?: ArrayBuffer,
  gpu = false,
  numThreads?: number,
  warmup = false,
  tileSize?: number,
  preferredLayout?: 'NCHW' | 'NHWC',
  gpuProbeTimeoutMs?: number,
  executionMode?: 'sequential' | 'parallel',
) {
  try {
    // Each worker in the pool gets its slice of the CPU so N concurrent
    // workers do not each grab every core and oversubscribe the machine.
    if (numThreads != null) configureWorker(numThreads, gpu);
    wantsGpu = gpu;
    gpuPreferredLayout = preferredLayout;
    gpuInferTimeoutMs = gpuProbeTimeoutMs ?? null;
    wasmExecutionMode = executionMode;
    // A compiled session is bound to one input shape, so a tile-size change must
    // rebuild instead of reusing a session sized for the old tile.
    const desiredTileSize = tileSize != null ? normalizeTileSize(tileSize) : currentTileSize;

    // A different model gets a fresh GPU verdict; only this model's failure sticks.
    if (gpuFailedModelId && gpuFailedModelId !== modelId) {
      gpuFailed = false;
      gpuFailedModelId = null;
    }

    const stale = sessionStale;
    sessionStale = false;
    // Desired backend after honouring this model's sticky GPU verdict, so an
    // existing WASM fallback session is reused instead of rebuilt on every load.
    const desiredGpu = gpu && !gpuFailed;
    if (
      !stale &&
      session &&
      currentModelId === modelId &&
      currentGpu === desiredGpu &&
      currentTileSize === desiredTileSize
    ) {
      if (gpu && !currentGpu) postGpuStatus(false, 'WebGPU unavailable for this model');
      self.postMessage({ type: 'model-loaded', payload: { modelId, gpu: currentGpu } });
      return;
    }

    currentTileSize = desiredTileSize;

    // Release the previous session before creating its replacement: keeping the
    // old WebGPU session alive doubles VRAM during a model/layout switch and is
    // a common cause of the next session failing to allocate.
    if (session) await releaseSession();

    postProgress(0, 'Loading model...', undefined, 'session');

    const source = providedModelBuffers.get(modelId) ?? modelData;
    if (!source) throw new Error('No model data available');

    // Honour the GPU intent only when a WebGPU adapter/device is present and
    // this model has not already failed on it; otherwise build straight on WASM.
    let effectiveGpu = gpu;
    if (effectiveGpu) {
      if (gpuFailed) {
        effectiveGpu = false;
        postGpuStatus(false, 'WebGPU unavailable for this model');
      } else if (gpuDeviceUnusable) {
        effectiveGpu = false;
        gpuFailed = true;
        gpuFailedModelId = modelId;
        postGpuStatus(false, 'WebGPU device is unavailable after a previous failure', true);
      } else {
        const available = await probeWebGpuAdapter();
        if (!available) {
          effectiveGpu = false;
          gpuFailed = true;
          gpuFailedModelId = modelId;
          postGpuStatus(false, gpuUnavailableReason(), true);
        }
      }
    }

    applyProvidedWasmBinary();

    const t0 = performance.now();
    console.log(`[worker] createSession start gpu=${effectiveGpu} bytes=${source.byteLength}`);

    try {
      session = await createSession(source, effectiveGpu);
    } catch (gpuError) {
      console.warn(`[worker] gpu session failed (${(performance.now() - t0) | 0}ms): ${gpuError}`);
      if (!effectiveGpu) throw gpuError;
      postProgress(0, 'Loading model...', undefined, 'fallback');
      clearOrtGpuDevice();
      effectiveGpu = false;
      gpuFailed = true;
      gpuFailedModelId = modelId;
      postGpuStatus(false, String(gpuError));
      session = await createSession(source, false);
    }

    if (!effectiveGpu) clearOrtGpuDevice();

    currentSource = source;
    currentModelId = modelId;
    currentGpu = effectiveGpu;

    if (warmup && session) {
      try {
        await warmupSession(session, currentTileSize, effectiveGpu);
      } catch (warmError) {
        console.warn(`[worker] warmup failed: ${warmError}`);
        if (effectiveGpu) {
          const failed = session;
          session = null;
          // Only a timed-out warm-up still has work pending on the device. A
          // normal rejection has already settled, so keep the ORT-owned device
          // alive for another model instead of poisoning the shared context.
          const timedOut = warmError instanceof TimeoutError;
          if (timedOut) destroyGpuDevice();
          else clearOrtGpuDevice();
          await releaseSessionInstance(failed);
          effectiveGpu = false;
          currentGpu = false;
          gpuFailed = true;
          gpuFailedModelId = modelId;
          postGpuStatus(false, `GPU warmup failed: ${warmError}`, timedOut || gpuDeviceUnusable);
          postProgress(0, 'Loading model...', undefined, 'fallback');
          session = await createSession(source, false);
          try {
            await warmupSession(session, currentTileSize, false);
          } catch (wasmWarmError) {
            console.warn(`[worker] wasm warmup failed: ${wasmWarmError}`);
          }
        }
      }
    }

    if (effectiveGpu) postGpuStatus(true);

    console.log(
      `[worker] model loaded in ${(performance.now() - t0).toFixed(0)}ms gpu=${effectiveGpu}`,
    );
    self.postMessage({
      type: 'model-loaded',
      payload: { modelId, gpu: effectiveGpu },
    });
  } catch (error) {
    console.error(`[worker] model load failed: ${error}`);
    self.postMessage({
      type: 'error',
      payload: {
        message: `Failed to load model: ${error}`,
        fatal: FATAL_PATTERN.test(String(error)),
      },
    });
  }
}

function assertOutputSize(w: number, h: number) {
  if (w > MAX_OUTPUT_DIMENSION || h > MAX_OUTPUT_DIMENSION || w * h > MAX_OUTPUT_PIXELS) {
    throw new Error(
      `Image too large: output would be ${w}×${h}px, exceeding the ` +
        `${MAX_OUTPUT_DIMENSION}px / ${Math.round(MAX_OUTPUT_PIXELS / 1_000_000)}MP limit`,
    );
  }
}

async function processImage(payload: {
  jobId: number;
  imageData: ImageData;
  alpha?: Uint8ClampedArray;
  width: number;
  height: number;
  scale: number;
  targetScale?: number;
}) {
  const { imageData, width, height, scale } = payload;
  const targetScale = payload.targetScale ?? scale;
  // Tracks the run in flight so an early exit (abort or a throwing tile) can
  // neutralise its rejection instead of leaving an unhandled promise behind.
  let pending: Promise<Float32Array> | undefined;

  currentJobId = payload.jobId;
  abortRequested = false;
  processing = true;
  try {
    await applyPendingThreadChange();
    if (abortRequested) throw new AbortError();
    if (!session) {
      throw new Error('Model not loaded');
    }

    // When the requested output is smaller than the model's native scale, shrink
    // each tile right after inference and blend in that smaller space instead of
    // stitching a full native-size image and resampling it at the very end. The
    // stitched buffer shrinks by (scale / targetScale)² — e.g. 4× for 4x→2x.
    const rawFactor = scale / targetScale;
    const downsample = targetScale < scale && Number.isInteger(rawFactor);
    const blendScale = downsample ? targetScale : scale;
    const blendW = width * blendScale;
    const blendH = height * blendScale;
    const outW = width * targetScale;
    const outH = height * targetScale;
    assertOutputSize(blendW, blendH);
    if (outW !== blendW || outH !== blendH) assertOutputSize(outW, outH);

    postProgress(5, 'Preprocessing...');

    const outData = new Uint8ClampedArray(blendW * blendH * 4);
    const alphaPlane = payload.alpha
      ? scaleAlpha(payload.alpha, width, height, blendW, blendH)
      : null;

    const inputName = session.inputNames[0];
    const outputName = session.outputNames[0];

    const tileSize = currentTileSize;
    const tileStep = tileSize - TILE_OVERLAP;

    const tilesX = Math.max(1, Math.ceil((width - TILE_OVERLAP) / tileStep));
    const tilesY = Math.max(1, Math.ceil((height - TILE_OVERLAP) / tileStep));

    // Row-major tile order. The feathered blend is order-dependent (earlier tiles
    // carry full weight, later ones ramp in), so this list is the single source of
    // ordering for both inference and blending.
    const tiles: Array<{ x0: number; y0: number; tx: number; ty: number }> = [];
    for (let ty = 0; ty < tilesY; ty++) {
      for (let tx = 0; tx < tilesX; tx++) {
        tiles.push({ x0: tx * tileStep, y0: ty * tileStep, tx, ty });
      }
    }
    const totalTiles = tiles.length;

    // Two input buffers: the pixel packing for the next tile runs while the GPU is
    // still busy with the current one, instead of the CPU idling between runs.
    // onnxruntime-web forbids concurrent run() on a single session (the run stack
    // is not re-entrant), so exactly one run is ever in flight.
    const buffers = [
      new Float32Array(3 * tileSize * tileSize),
      new Float32Array(3 * tileSize * tileSize),
    ];
    // Per-axis blend weights: tile 0 is full-weight, later tiles ramp in. Built
    // once per job and shared by every tile instead of reallocated per tile.
    const weights = buildBlendWeights(blendScale, tileSize);

    let done = 0;
    let inferMs = 0;
    let cpuMs = 0;

    /** Queue tile `index`, optionally reusing a buffer already packed by the caller. */
    const startTile = (index: number, alreadyPacked = false): Promise<Float32Array> => {
      const buffer = buffers[index % 2];
      const { x0, y0 } = tiles[index];
      const refill = () => extractTile(imageData, x0, y0, buffer, tileSize);
      if (!alreadyPacked) refill();
      const tensor = new ort.Tensor('float32', buffer, [1, 3, tileSize, tileSize]);
      return runWithFallback(inputName, outputName, tensor, refill, (ms) => {
        inferMs += ms;
      });
    };

    const jobStart = performance.now();
    pending = startTile(0);

    for (let i = 0; i < totalTiles; i++) {
      const { x0, y0, tx, ty } = tiles[i];

      postProgress(
        10 + Math.round((done / totalTiles) * 70),
        `Running inference... (${done + 1}/${totalTiles})`,
        { done, total: totalTiles },
      );

      const packStart = performance.now();
      if (i + 1 < totalTiles) {
        // Packed one run ahead so this CPU work hides behind the in-flight GPU pass.
        extractTile(imageData, tiles[i + 1].x0, tiles[i + 1].y0, buffers[(i + 1) % 2], tileSize);
      }
      cpuMs += performance.now() - packStart;

      const tileOut = await pending;
      if (abortRequested) throw new AbortError();

      const blendStart = performance.now();
      const tileData = downsample ? downsampleTile(tileOut, tileSize * scale, rawFactor) : tileOut;
      const ax = tx === 0 ? weights.full : weights.ramp;
      const ay = ty === 0 ? weights.full : weights.ramp;
      blendTile(
        outData,
        tileData,
        x0,
        y0,
        blendW,
        blendH,
        blendScale,
        ax,
        ay,
        alphaPlane,
        tileSize,
      );
      cpuMs += performance.now() - blendStart;

      done++;

      if (i + 1 < totalTiles) {
        await yieldToEventLoop();
        if (abortRequested) throw new AbortError();
        pending = startTile(i + 1, true);
      }
    }

    console.log(
      `[worker] tiles=${totalTiles} ep=${currentGpu ? 'webgpu' : 'wasm'} ` +
        `inference=${inferMs | 0}ms cpu=${cpuMs | 0}ms wall=${(performance.now() - jobStart) | 0}ms`,
    );

    if (abortRequested) throw new AbortError();

    postProgress(85, 'Postprocessing...');

    const stitchedImageData = new ImageData(outData, blendW, blendH);
    let resultCanvas: OffscreenCanvas | HTMLCanvasElement = new OffscreenCanvas(blendW, blendH);
    resultCanvas.getContext('2d')!.putImageData(stitchedImageData, 0, 0);

    if (outW !== blendW || outH !== blendH) {
      const scaledCanvas = new OffscreenCanvas(outW, outH);
      const scaledCtx = scaledCanvas.getContext('2d')!;
      scaledCtx.imageSmoothingEnabled = true;
      scaledCtx.imageSmoothingQuality = 'high';
      scaledCtx.drawImage(resultCanvas, 0, 0, outW, outH);
      resultCanvas = scaledCanvas;
    }

    postProgress(92, 'Creating result...');

    const blob = await resultCanvas.convertToBlob({ type: 'image/png' });
    const resultUrl = URL.createObjectURL(blob);

    self.postMessage({
      type: 'complete',
      payload: {
        resultUrl,
        size: { width: outW, height: outH },
        jobId: currentJobId,
      },
    });
  } catch (error) {
    pending?.catch(() => undefined);
    if (error instanceof AbortError) {
      self.postMessage({
        type: 'aborted',
        payload: { message: 'Processing cancelled', jobId: currentJobId },
      });
    } else {
      self.postMessage({
        type: 'error',
        payload: {
          message: `Processing failed: ${error}`,
          jobId: currentJobId,
          fatal: FATAL_PATTERN.test(String(error)),
        },
      });
    }
  } finally {
    processing = false;
    abortRequested = false;
  }
}

/** Reject if `promise` does not settle within `ms` (used to fence dead GPU runs). */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new TimeoutError(`${label} timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Run one tile. If the active session is on GPU and the run throws or fails to
 * settle (lost device / stuck kernel), retry once on a fresh GPU session when
 * the failure looks transient, then rebuild on WASM and retry the same tile so
 * the job still finishes.
 */
async function runWithFallback(
  inputName: string,
  outputName: string,
  tensor: ort.Tensor,
  refill: () => void,
  onRun?: (ms: number) => void,
): Promise<Float32Array> {
  try {
    const results = await timedRun(inputName, tensor, onRun);
    return results[outputName].data as Float32Array;
  } catch (error) {
    if (abortRequested) throw new AbortError();
    if (!currentGpu || !currentSource) throw error;

    const source = currentSource;
    const modelId = currentModelId;
    let lastError: unknown = error;
    let timedOut = error instanceof TimeoutError;
    let abandonedGpuSession: ort.InferenceSession | null = null;

    // A thrown error can be transient (one bad allocation/shader); rebuild a
    // fresh GPU session and retry the tile once. Timeouts usually mean a
    // deterministic stall for this graph, and a lost device has no GPU left,
    // so both go straight to the CPU fallback.
    if (!timedOut && !gpuFailed && !gpuDeviceUnusable && getOrtGpuDevice()) {
      const old = session;
      session = null;
      await releaseSessionInstance(old);
      let candidate: Awaited<ReturnType<typeof createSession>> | null = null;
      try {
        candidate = await createSession(source, true);
        session = candidate;
        currentGpu = true;
        refill();
        const retry = await timedRun(inputName, tensor, onRun);
        return retry[outputName].data as Float32Array;
      } catch (retryError) {
        if (session === candidate) session = null;
        abandonedGpuSession = candidate;
        const retryTimedOut = retryError instanceof TimeoutError;
        if (retryTimedOut) timedOut = true;
        if (abortRequested) {
          currentGpu = false;
          if (retryTimedOut) destroyGpuDevice();
          else clearOrtGpuDevice();
          await releaseSessionInstance(candidate);
          throw new AbortError();
        }
        lastError = retryError;
        console.warn(`[worker] gpu tile retry failed: ${retryError}`);
      }
    }

    const permanentFailure = timedOut || gpuDeviceUnusable;
    self.postMessage({
      type: 'gpu-fallback',
      payload: {
        message: `GPU inference failed, falling back to CPU: ${lastError}`,
        permanent: permanentFailure || undefined,
      },
    });
    postProgress(10, 'GPU failed, retrying on CPU...');

    const failed = session ?? abandonedGpuSession;
    session = null;
    currentGpu = false;
    // Destroying the device first breaks any still-pending GPU run (e.g. after
    // a timeout) so it cannot hold resources alongside the new WASM session. A
    // plain rejection has already settled, so keep the ORT-owned device alive
    // for another model instead of poisoning the shared context.
    if (timedOut) destroyGpuDevice();
    else clearOrtGpuDevice();
    await releaseSessionInstance(failed);
    gpuFailed = true;
    gpuFailedModelId = modelId;

    session = await createSession(source, false);
    currentSource = source;
    currentModelId = modelId;
    currentGpu = false;

    // The aborted GPU run may have partially written to the shared buffer.
    refill();
    const retry = await timedRun(inputName, tensor, onRun);
    return retry[outputName].data as Float32Array;
  }
}

async function timedRun(inputName: string, tensor: ort.Tensor, onRun?: (ms: number) => void) {
  const start = performance.now();
  const timeoutMs = currentGpu ? (gpuInferTimeoutMs ?? INFER_TIMEOUT_MS) : INFER_TIMEOUT_MS;
  try {
    return await withTimeout(session!.run({ [inputName]: tensor }), timeoutMs, 'Inference');
  } finally {
    onRun?.(performance.now() - start);
  }
}

/** Copy the tileSize² window at (x0, y0) into `out`, replicating edge pixels. */
function extractTile(
  imageData: ImageData,
  x0: number,
  y0: number,
  out: Float32Array,
  tileSize: number,
) {
  const { data, width, height } = imageData;
  const plane = tileSize * tileSize;
  const inv = 1 / 255;

  // Interior tiles never read outside the image, so skip the per-pixel clamp.
  if (x0 + tileSize <= width && y0 + tileSize <= height) {
    for (let ly = 0; ly < tileSize; ly++) {
      let si = ((y0 + ly) * width + x0) * 4;
      let di = ly * tileSize;
      const diEnd = di + tileSize;
      for (; di < diEnd; di++, si += 4) {
        out[di] = data[si] * inv;
        out[plane + di] = data[si + 1] * inv;
        out[2 * plane + di] = data[si + 2] * inv;
      }
    }
    return;
  }

  for (let ly = 0; ly < tileSize; ly++) {
    const sy = Math.min(height - 1, Math.max(0, y0 + ly));
    const rowBase = sy * width;
    const outRow = ly * tileSize;
    for (let lx = 0; lx < tileSize; lx++) {
      const sx = Math.min(width - 1, Math.max(0, x0 + lx));
      const si = (rowBase + sx) * 4;
      const di = outRow + lx;
      out[di] = data[si] * inv;
      out[plane + di] = data[si + 1] * inv;
      out[2 * plane + di] = data[si + 2] * inv;
    }
  }
}

/**
 * Precompute the per-axis blend weights once per job. Only two profiles exist:
 * the first tile on an axis contributes fully (`full`), every later tile ramps
 * linearly across the overlap (`ramp`). Both axes share the same profile.
 */
function buildBlendWeights(blendScale: number, tileSize: number) {
  const ow = tileSize * blendScale;
  const overlap = TILE_OVERLAP * blendScale;
  const full = new Float32Array(ow).fill(1);
  const ramp = new Float32Array(ow);
  for (let o = 0; o < ow; o++) {
    ramp[o] = Math.min(1, o / overlap);
  }
  return { full, ramp };
}

/** Box-filter one tile's RGB planes from (ow×ow) down to (ow/factor)². */
function downsampleTile(src: Float32Array, ow: number, factor: number): Float32Array {
  const owT = ow / factor;
  const planeSrc = ow * ow;
  const planeDst = owT * owT;
  const dst = new Float32Array(3 * planeDst);
  const inv = 1 / (factor * factor);

  for (let y = 0; y < owT; y++) {
    const sy0 = y * factor;
    for (let x = 0; x < owT; x++) {
      const sx0 = x * factor;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < factor; dy++) {
        let si = (sy0 + dy) * ow + sx0;
        for (let dx = 0; dx < factor; dx++, si++) {
          r += src[si];
          g += src[planeSrc + si];
          b += src[2 * planeSrc + si];
        }
      }
      const di = y * owT + x;
      dst[di] = r * inv;
      dst[planeDst + di] = g * inv;
      dst[2 * planeDst + di] = b * inv;
    }
  }
  return dst;
}

/**
 * Resample the source alpha onto the blend buffer's pixel grid. The mask is
 * painted over white and read back from the alpha channel so the browser
 * interpolates it in premultiplied space; a grayscale RGB image would drag black
 * into every reduced-alpha pixel instead.
 */
function scaleAlpha(
  alpha: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8ClampedArray {
  if (srcW === dstW && srcH === dstH) return alpha;

  const source = new ImageData(srcW, srcH);
  for (let i = 0, p = 0; i < alpha.length; i++, p += 4) {
    source.data[p] = 255;
    source.data[p + 1] = 255;
    source.data[p + 2] = 255;
    source.data[p + 3] = alpha[i];
  }

  const srcCanvas = new OffscreenCanvas(srcW, srcH);
  srcCanvas.getContext('2d')!.putImageData(source, 0, 0);
  const dstCanvas = new OffscreenCanvas(dstW, dstH);
  const ctx = dstCanvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(srcCanvas, 0, 0, dstW, dstH);

  const scaled = ctx.getImageData(0, 0, dstW, dstH).data;
  const out = new Uint8ClampedArray(dstW * dstH);
  for (let i = 0, p = 3; i < out.length; i++, p += 4) out[i] = scaled[p];
  return out;
}

/**
 * Blend a tile's network output into the final buffer. Where tiles overlap the
 * contribution is feathered back in (linear ramp across TILE_OVERLAP), the first
 * tile along each axis always contributing fully. `ax`/`ay` are the precomputed
 * per-axis weights; `blendScale` maps source pixels to the destination buffer,
 * which is the native scale unless the output was downsampled first. `alphaPlane`
 * carries the source alpha resampled into the same destination space; without it
 * every pixel is written fully opaque.
 */
function blendTile(
  out: Uint8ClampedArray,
  tile: Float32Array,
  x0: number,
  y0: number,
  destW: number,
  destH: number,
  blendScale: number,
  ax: Float32Array,
  ay: Float32Array,
  alphaPlane: Uint8ClampedArray | null,
  tileSize: number,
) {
  const ow = tileSize * blendScale;
  const plane = ow * ow;
  const baseX = x0 * blendScale;
  const baseY = y0 * blendScale;

  for (let oy = 0; oy < ow; oy++) {
    const gy = baseY + oy;
    if (gy >= destH) break;
    const aY = ay[oy];
    const tileRow = oy * ow;
    for (let ox = 0; ox < ow; ox++) {
      const gx = baseX + ox;
      if (gx >= destW) break;

      const ti = tileRow + ox;
      const r = tile[ti] * 255;
      const g = tile[plane + ti] * 255;
      const b = tile[2 * plane + ti] * 255;
      const di = (gy * destW + gx) * 4;

      const a = aY * ax[ox];
      if (a >= 1) {
        out[di] = r;
        out[di + 1] = g;
        out[di + 2] = b;
      } else {
        const inv = 1 - a;
        out[di] = out[di] * inv + r * a;
        out[di + 1] = out[di + 1] * inv + g * a;
        out[di + 2] = out[di + 2] * inv + b * a;
      }
      out[di + 3] = alphaPlane ? alphaPlane[gy * destW + gx] : 255;
    }
  }
}
