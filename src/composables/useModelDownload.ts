import type { FetchModelBytesOptions, ModelEntry } from '../type';

// Inactivity budget, not a cap on the total download time: the timer resets
// every time new bytes arrive, so a slow-but-alive connection is never killed
// just for taking a while. It only fires when the stream truly stalls.
const DEFAULT_TIMEOUT_MS = 100_000;

// Reachability probe budget. Short on purpose: a source that cannot answer a
// HEAD within this window does not deserve the 100 s download timeout first.
const PROBE_TIMEOUT_MS = 8_000;

// Reachability is a host-level property and rarely flips mid-session, so probe
// verdicts are cached per origin. The TTL keeps a stale verdict (e.g. a VPN
// toggled in between) from steering downloads forever.
const PROBE_CACHE_TTL_MS = 5 * 60_000;

const probeCache = new Map<string, { ok: boolean; at: number }>();

export async function fetchModelBytes(
  model: ModelEntry,
  opts: FetchModelBytesOptions = {},
): Promise<ArrayBuffer> {
  const { signal, onProgress, timeoutMs = DEFAULT_TIMEOUT_MS } = opts;
  const urls = [...new Set([model.url, ...(model.fallbackUrls ?? [])])];
  const ordered = await orderUrlsByReachability(urls, signal);
  if (signal?.aborted) throw new DOMException('Download aborted', 'AbortError');
  const errors: string[] = [];

  for (const url of ordered) {
    try {
      return await fetchBytesFromUrl(url, { signal, onProgress, timeoutMs });
    } catch (err) {
      if (signal?.aborted) throw new DOMException('Download aborted', 'AbortError');
      errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(`All ${urls.length} mirror(s) failed: ${errors.join('; ')}`);
}

/**
 * Puts sources the probe considers alive first, so a blocked host (e.g.
 * huggingface.co behind a firewall) is skipped instead of burning the download
 * timeout before the mirror gets its turn. When every probe fails the probe
 * has learned nothing usable, so the original order is kept and the download
 * attempts themselves surface the real error.
 */
async function orderUrlsByReachability(urls: string[], signal?: AbortSignal): Promise<string[]> {
  if (urls.length <= 1) return urls;

  const verdicts = await Promise.all(urls.map((url) => isSourceReachable(url, signal)));
  const reachable = urls.filter((_, i) => verdicts[i]);
  if (reachable.length === 0 || reachable.length === urls.length) return urls;
  return [...reachable, ...urls.filter((_, i) => !verdicts[i])];
}

/**
 * Resolves to `true` when the host behind `url` answers at the network level.
 * Uses a `no-cors` HEAD so the verdict depends only on reachability: CORS
 * headers and status codes are irrelevant, and the opaque response still
 * proves the source is alive. Any rejection (DNS, TCP, TLS, timeout) counts
 * as unreachable.
 */
async function isSourceReachable(url: string, signal?: AbortSignal): Promise<boolean> {
  const origin = new URL(url).origin;
  const cached = probeCache.get(origin);
  if (cached && Date.now() - cached.at < PROBE_CACHE_TTL_MS) return cached.ok;

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

  let ok = true;
  try {
    await fetch(url, { method: 'HEAD', mode: 'no-cors', signal: controller.signal });
  } catch {
    ok = false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }

  // A user abort says nothing about the host, so don't cache that verdict.
  if (ok || !signal?.aborted) {
    probeCache.set(origin, { ok, at: Date.now() });
  }
  return ok;
}

async function fetchBytesFromUrl(
  url: string,
  opts: { signal?: AbortSignal; onProgress?: (percent: number) => void; timeoutMs: number },
): Promise<ArrayBuffer> {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  let timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  const resetTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  };

  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

    const contentLength = Number(resp.headers.get('content-length')) || 0;
    const reader = resp.body!.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      resetTimer();
      chunks.push(value);
      received += value.length;
      if (contentLength > 0 && opts.onProgress) {
        opts.onProgress(Math.round((received / contentLength) * 100));
      }
    }

    const all = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      all.set(chunk, offset);
      offset += chunk.length;
    }
    return all.buffer;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}
