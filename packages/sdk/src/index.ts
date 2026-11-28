import { AsyncLocalStorage } from 'node:async_hooks';
import type { Flagsmith, Flags } from '@flagsmith/nodejs';

export type Cohort = 'control' | 'canary';

export interface TelemetryEvent {
  envKey: string;
  featureName: string;
  cohort: Cohort;
  identityId: string;
  statusCode: number;
  isError: boolean;
  latencyMs: number;
  createdAt: number;
}

export interface FlagSentinelClientOptions {
  sentinelUrl: string;
  envKey: string;
  timeoutMs?: number;
  maxQueueSize?: number;
  flushIntervalMs?: number;
  failureThreshold?: number;
  cooldownMs?: number;
  onCacheRefreshed?: (featureName?: string) => void;
}

export interface EvaluatedFeatureResult {
  enabled: boolean;
  value: string | number | boolean | null | undefined;
  cohort: Cohort;
  recordOutcome: (statusCode: number, latencyMs: number, isError?: boolean) => void;
}

interface RequestEvalContext {
  evaluations: Array<{ featureName: string; cohort: Cohort; identityId: string }>;
  startedAt: number;
}

export class FlagSentinelClient {
  private readonly sentinelUrl: string;
  private readonly envKey: string;
  private readonly timeoutMs: number;
  private readonly maxQueueSize: number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly onCacheRefreshed?: (featureName?: string) => void;

  private readonly queue: TelemetryEvent[] = [];
  private readonly als = new AsyncLocalStorage<RequestEvalContext>();
  private flushTimer?: NodeJS.Timeout;
  private sseAbort?: AbortController;
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;
  private flushing = false;

  constructor(opts: FlagSentinelClientOptions) {
    this.sentinelUrl = opts.sentinelUrl.replace(/\/+$/, '');
    this.envKey = opts.envKey;
    this.timeoutMs = opts.timeoutMs ?? 200;
    this.maxQueueSize = opts.maxQueueSize ?? 500;
    this.failureThreshold = opts.failureThreshold ?? 3;
    this.cooldownMs = opts.cooldownMs ?? 10_000;
    this.onCacheRefreshed = opts.onCacheRefreshed;

    const intervalMs = opts.flushIntervalMs ?? 1000;
    if (intervalMs > 0) {
      this.flushTimer = setInterval(() => {
        void this.flush();
      }, intervalMs);
      this.flushTimer.unref();
    }
  }

  runWithRequestContext<T>(fn: () => Promise<T>): Promise<T> {
    return this.als.run({ evaluations: [], startedAt: performance.now() }, fn);
  }

  /**
   * Evaluates a Flagsmith flag for an identity, resolves cohort ('canary' vs 'control'),
   * and returns a fail-open outcome recorder.
   */
  evaluateAndTrack(
    flags: Flags,
    featureName: string,
    identityId: string,
    canaryValue = 'canary'
  ): EvaluatedFeatureResult {
    const rawFlag = flags.getFlag(featureName) as {
      enabled: boolean;
      value: string | number | boolean | null | undefined;
      variant?: string;
    };

    const resolvedVariant = String(rawFlag.variant ?? rawFlag.value ?? '').toLowerCase();
    const cohort: Cohort =
      rawFlag.enabled && resolvedVariant === canaryValue.toLowerCase() ? 'canary' : 'control';

    const ctx = this.als.getStore();
    if (ctx) {
      ctx.evaluations.push({ featureName, cohort, identityId });
    }

    return {
      enabled: rawFlag.enabled,
      value: rawFlag.value,
      cohort,
      recordOutcome: (statusCode: number, latencyMs: number, isError?: boolean) => {
        this.enqueue({
          envKey: this.envKey,
          featureName,
          cohort,
          identityId,
          statusCode,
          isError: isError ?? statusCode >= 500,
          latencyMs,
          createdAt: Date.now(),
        });
      },
    };
  }

  recordRequestFromContext(statusCode: number, isError?: boolean): void {
    const ctx = this.als.getStore();
    if (!ctx || ctx.evaluations.length === 0) return;
    const latencyMs = Math.max(0, performance.now() - ctx.startedAt);
    const err = isError ?? statusCode >= 500;
    for (const ev of ctx.evaluations) {
      this.enqueue({
        envKey: this.envKey,
        featureName: ev.featureName,
        cohort: ev.cohort,
        identityId: ev.identityId,
        statusCode,
        isError: err,
        latencyMs,
        createdAt: Date.now(),
      });
    }
  }

  enqueue(event: TelemetryEvent): void {
    if (this.queue.length >= this.maxQueueSize) {
      this.queue.shift(); // drop oldest under backpressure
    }
    this.queue.push(event);
  }

  getQueueLength(): number {
    return this.queue.length;
  }

  isCircuitOpen(): boolean {
    return Date.now() < this.circuitOpenUntil;
  }

  async flush(): Promise<void> {
    if (this.flushing || this.queue.length === 0) return;
    if (Date.now() < this.circuitOpenUntil) return;

    this.flushing = true;
    const batch = this.queue.splice(0, 100);
    try {
      const res = await fetch(`${this.sentinelUrl}/api/v1/telemetry/ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: batch }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.consecutiveFailures = 0;
      this.circuitOpenUntil = 0;
    } catch {
      // Fail-open: re-queue failed batch (bounded) and open circuit after threshold
      for (let i = batch.length - 1; i >= 0; i--) {
        if (this.queue.length < this.maxQueueSize) {
          this.queue.unshift(batch[i]!);
        }
      }
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.failureThreshold) {
        this.circuitOpenUntil = Date.now() + this.cooldownMs;
      }
    } finally {
      this.flushing = false;
    }
  }

  /**
   * Subscribes to FlagSentinel's built-in SSE stream (/api/v1/stream) for SSE push refresh
   * instead of waiting up to 60s polling (1318–1630 ms, median 1394 ms across 10 runs) without Enterprise/Redis.
   */
  startRealtimeInvalidation(flagsmith: Pick<Flagsmith, 'updateEnvironment'>): void {
    this.sseAbort?.abort();
    const controller = new AbortController();
    this.sseAbort = controller;

    const connect = async (): Promise<void> => {
      let backoffMs = 500;
      while (!controller.signal.aborted) {
        try {
          const res = await fetch(`${this.sentinelUrl}/api/v1/stream`, {
            headers: { Accept: 'text/event-stream' },
            signal: controller.signal,
          });
          if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
          backoffMs = 500;
          try {
            await flagsmith.updateEnvironment();
          } catch {
            // Never crash host app on initial/reconnect cache refresh error
          }

          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';

          while (!controller.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split('\n\n');
            buffer = frames.pop() ?? '';
            for (const frame of frames) {
              if (frame.includes('event: flag:invalidated')) {
                try {
                  await flagsmith.updateEnvironment();
                  const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
                  const parsed = dataLine
                    ? (JSON.parse(dataLine.slice(5).trim()) as { featureName?: string })
                    : {};
                  this.onCacheRefreshed?.(parsed.featureName);
                } catch {
                  // Never crash host app on cache refresh error
                }
              }
            }
          }
        } catch {
          if (controller.signal.aborted) break;
          await new Promise((r) => setTimeout(r, backoffMs));
          backoffMs = Math.min(backoffMs * 2, 10_000);
        }
      }
    };

    void connect();
  }

  async close(): Promise<void> {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.sseAbort?.abort();
    await this.flush();
  }
}
