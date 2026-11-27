import { describe, expect, it } from 'vitest';
import { FlagSentinelClient } from '../packages/sdk/src/index.js';

describe('FlagSentinelClient fail-open resilience', () => {
  it('never throws or blocks when FlagSentinel server is unreachable and trips circuit breaker', async () => {
    const client = new FlagSentinelClient({
      sentinelUrl: 'http://127.0.0.1:59999', // closed port
      envKey: 'env_test',
      timeoutMs: 100,
      flushIntervalMs: 0,
      failureThreshold: 2,
      cooldownMs: 5000,
    });

    for (let i = 0; i < 3; i++) {
      client.enqueue({
        envKey: 'env_test',
        featureName: 'smart_discount_v2',
        cohort: 'canary',
        identityId: `shopper_${i}`,
        statusCode: 200,
        isError: false,
        latencyMs: 12,
        createdAt: Date.now(),
      });
    }

    const start = performance.now();
    await client.flush();
    await client.flush();
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(1000);
    expect(client.isCircuitOpen()).toBe(true);
    await client.close();
  });

  it('bounds queue by dropping oldest events under backpressure', async () => {
    const client = new FlagSentinelClient({
      sentinelUrl: 'http://127.0.0.1:59999',
      envKey: 'env_test',
      maxQueueSize: 5,
      flushIntervalMs: 0,
    });

    for (let i = 0; i < 12; i++) {
      client.enqueue({
        envKey: 'env_test',
        featureName: 'smart_discount_v2',
        cohort: 'control',
        identityId: `shopper_${i}`,
        statusCode: 200,
        isError: false,
        latencyMs: 10,
        createdAt: Date.now(),
      });
    }

    expect(client.getQueueLength()).toBe(5);
    await client.close();
  });
});
