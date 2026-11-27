import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../apps/server/src/config.js';
import { buildApp } from '../apps/server/src/app.js';

describe('FlagSentinel Fastify API', () => {
  it('ingests telemetry and enforces HMAC verification + time-window self-mutation labeling on Flagsmith webhook', async () => {
    const secret = 'test-webhook-secret';
    const config = loadConfig({
      SQLITE_PATH: ':memory:',
      FLAGSMITH_WEBHOOK_SECRET: secret,
      FLAGSMITH_ENV_KEY: 'env_local',
      FLAGSMITH_FEATURE_NAME: 'smart_discount_v2',
    });

    const { app, repo } = await buildApp(config, { disableTimers: true });

    const ingestRes = await app.inject({
      method: 'POST',
      url: '/api/v1/telemetry/ingest',
      payload: {
        events: [
          {
            envKey: 'env_local',
            featureName: 'smart_discount_v2',
            cohort: 'canary',
            identityId: 'shopper_001',
            statusCode: 500,
            isError: true,
            latencyMs: 120,
          },
        ],
      },
    });
    expect(ingestRes.statusCode).toBe(200);
    expect(ingestRes.json()).toEqual({ accepted: 1 });

    const webhookBody = JSON.stringify({
      event_type: 'AUDIT_LOG_CREATED',
      data: {
        created_date: '2026-11-27T15:00:00Z',
        log: 'Feature smart_discount_v2 updated',
        author: null,
        related_object_type: 'FEATURE_STATE',
      },
    });

    // Reject missing/invalid signature
    const badRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/flagsmith',
      headers: { 'content-type': 'application/json', 'x-flagsmith-signature': 'deadbeef' },
      payload: webhookBody,
    });
    expect(badRes.statusCode).toBe(401);

    // Valid signature with recent FlagSentinel rollout -> labels actorLabel = 'FlagSentinel'
    repo.createRollout({
      envKey: 'env_local',
      featureName: 'smart_discount_v2',
      featureId: 1,
      featureStateId: 2,
      canaryOptionId: 3,
      stages: [10, 25, 50, 100],
      holdSeconds: 15,
    });

    const sig = createHmac('sha256', secret).update(webhookBody).digest('hex');
    const okRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/flagsmith',
      headers: { 'content-type': 'application/json', 'x-flagsmith-signature': sig },
      payload: webhookBody,
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json().actorLabel).toBe('FlagSentinel');

    await app.close();
  });
});
