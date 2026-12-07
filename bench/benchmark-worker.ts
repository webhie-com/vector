// Bun Worker — runs concurrent fetch loops on its own event loop thread.
// Using raw fetch (no HttpClient wrapper) eliminates AbortController timer
// overhead, body-parse allocations, and object creation per request.

export interface WorkerConfig {
  baseUrl: string;
  concurrency: number;
  duration: number;
  endpoints: string[];
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  /**
   * Optional placeholder inside `body` replaced with a unique per-request token
   * (`${workerId ?? 0}_${seq}`) to force cache misses without affecting default runs.
   */
  uniqueToken?: string;
  /** Optional worker index used to disambiguate `uniqueToken` across workers. */
  workerId?: number;
}

declare const self: {
  onmessage: ((event: MessageEvent<WorkerConfig>) => Promise<void>) | null;
  postMessage: (message: WorkerResult) => void;
};

export interface WorkerResult {
  total: number;
  success: number;
  failed: number;
  responseTimes: number[];
  elapsedMs: number;
}

self.onmessage = async (event: MessageEvent<WorkerConfig>) => {
  const { baseUrl, concurrency, duration, endpoints, method, body, headers, uniqueToken, workerId } = event.data;

  const hasCustomInit = method !== undefined || body !== undefined || headers !== undefined;
  const resolvedMethod = method ?? 'GET';
  const staticInit: RequestInit | undefined = hasCustomInit
    ? {
        method: resolvedMethod,
        ...(headers !== undefined ? { headers } : {}),
        ...(body !== undefined ? { body } : {}),
      }
    : undefined;

  const hasUniqueTemplate =
    uniqueToken !== undefined && uniqueToken.length > 0 && body !== undefined && body.includes(uniqueToken);
  const templateParts = hasUniqueTemplate && body !== undefined && uniqueToken ? body.split(uniqueToken) : null;
  const workerTag = `${workerId ?? 0}_`;

  const responseTimes: number[] = [];
  let total = 0;
  let success = 0;
  let failed = 0;
  let running = true;

  const runStart = performance.now();
  const stopTimer = setTimeout(() => {
    running = false;
  }, duration);

  let i = 0;
  const loops = Array.from({ length: concurrency }, async () => {
    while (running) {
      const seq = i++;
      const url = `${baseUrl}${endpoints[seq % endpoints.length]}`;
      const start = performance.now();
      try {
        let res: Response;
        if (templateParts !== null) {
          const uniqueBody = templateParts.join(`${workerTag}${seq}`);
          res = await fetch(url, {
            method: resolvedMethod,
            ...(headers !== undefined ? { headers } : {}),
            body: uniqueBody,
          });
        } else if (staticInit !== undefined) {
          res = await fetch(url, staticInit);
        } else {
          res = await fetch(url);
        }
        // Drain the body so the connection returns to the pool promptly,
        // but skip full parsing — we only need status and timing.
        await res.arrayBuffer();
        responseTimes.push(Math.round((performance.now() - start) * 1000) / 1000);
        if (res.status >= 200 && res.status < 400) success++;
        else failed++;
        total++;
      } catch {
        failed++;
        total++;
      }
    }
  });

  await Promise.all(loops);
  clearTimeout(stopTimer);
  const elapsedMs = performance.now() - runStart;

  self.postMessage({ total, success, failed, responseTimes, elapsedMs } satisfies WorkerResult);
};
