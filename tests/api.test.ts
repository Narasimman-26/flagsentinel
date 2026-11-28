import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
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

  it('returns 502 Flagsmith unreachable on /api/v1/rollouts/start when Flagsmith has a network failure', async () => {
    const netApp = await buildApp(
      loadConfig({
        SQLITE_PATH: ':memory:',
        FLAGSMITH_URL: 'http://127.0.0.1:59998',
        FLAGSMITH_API_URL: 'http://127.0.0.1:59998/api/v1/',
        FLAGSMITH_ADMIN_TOKEN: 'test-token',
        FLAGSMITH_SERVER_SDK_KEY: 'ser.test',
        FLAGSMITH_PROJECT_ID: '1',
        FLAGSMITH_ENV_KEY: 'env_local',
        FLAGSMITH_FEATURE_NAME: 'smart_discount_v2',
      }),
      { disableTimers: true }
    );
    const netRes = await netApp.app.inject({ method: 'POST', url: '/api/v1/rollouts/start', payload: {} });
    expect(netRes.statusCode).toBe(502);
    expect(netRes.json().error).toBe('Flagsmith unreachable');
    await netApp.app.close();
  });

  it('returns 401/403 with rejected the admin token when Flagsmith rejects auth on /api/v1/rollouts/start', async () => {
    let statusToReturn = 401;
    const mockFs = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Connection', 'close');
      res.statusCode = statusToReturn;
      res.end(JSON.stringify({ detail: 'Invalid token' }));
    });
    await new Promise<void>((resolve) => mockFs.listen(0, '127.0.0.1', resolve));
    const port = (mockFs.address() as { port: number }).port;
    const apiApp = await buildApp(
      loadConfig({
        SQLITE_PATH: ':memory:',
        FLAGSMITH_URL: `http://127.0.0.1:${port}`,
        FLAGSMITH_API_URL: `http://127.0.0.1:${port}/api/v1/`,
        FLAGSMITH_ADMIN_TOKEN: 'bad-token',
        FLAGSMITH_SERVER_SDK_KEY: 'ser.test',
        FLAGSMITH_PROJECT_ID: '1',
        FLAGSMITH_ENV_KEY: 'env_local',
        FLAGSMITH_FEATURE_NAME: 'smart_discount_v2',
      }),
      { disableTimers: true }
    );

    try {
      const r401 = await apiApp.app.inject({ method: 'POST', url: '/api/v1/rollouts/start', payload: {} });
      expect(r401.statusCode).toBe(401);
      expect(r401.json().error).toContain('rejected the admin token');

      statusToReturn = 403;
      const r403 = await apiApp.app.inject({ method: 'POST', url: '/api/v1/rollouts/start', payload: {} });
      expect(r403.statusCode).toBe(403);
      expect(r403.json().error).toContain('rejected the admin token');
    } finally {
      await apiApp.app.close();
      mockFs.closeAllConnections?.();
      mockFs.close();
    }
  });

  it('returns 404 when feature or project is not found on /api/v1/rollouts/start', async () => {
    const mockFs = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Connection', 'close');
      res.statusCode = 404;
      res.end(JSON.stringify({ detail: 'Not found' }));
    });
    await new Promise<void>((resolve) => mockFs.listen(0, '127.0.0.1', resolve));
    const port = (mockFs.address() as { port: number }).port;
    const apiApp = await buildApp(
      loadConfig({
        SQLITE_PATH: ':memory:',
        FLAGSMITH_URL: `http://127.0.0.1:${port}`,
        FLAGSMITH_API_URL: `http://127.0.0.1:${port}/api/v1/`,
        FLAGSMITH_ADMIN_TOKEN: 'test-token',
        FLAGSMITH_SERVER_SDK_KEY: 'ser.test',
        FLAGSMITH_PROJECT_ID: '999',
        FLAGSMITH_ENV_KEY: 'env_local',
        FLAGSMITH_FEATURE_NAME: 'smart_discount_v2',
      }),
      { disableTimers: true }
    );

    try {
      const r404 = await apiApp.app.inject({ method: 'POST', url: '/api/v1/rollouts/start', payload: {} });
      expect(r404.statusCode).toBe(404);
      expect(r404.json().error).toBe('Feature or project not found');
    } finally {
      await apiApp.app.close();
      mockFs.closeAllConnections?.();
      mockFs.close();
    }
  });

  it('passes through upstream 400 body on /api/v1/rollouts/start', async () => {
    const upstreamErr = JSON.stringify({ multivariate_feature_state_values: ['Invalid allocation sum'] });
    const mockFs = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Connection', 'close');
      res.statusCode = 400;
      res.end(upstreamErr);
    });
    await new Promise<void>((resolve) => mockFs.listen(0, '127.0.0.1', resolve));
    const port = (mockFs.address() as { port: number }).port;
    const apiApp = await buildApp(
      loadConfig({
        SQLITE_PATH: ':memory:',
        FLAGSMITH_URL: `http://127.0.0.1:${port}`,
        FLAGSMITH_API_URL: `http://127.0.0.1:${port}/api/v1/`,
        FLAGSMITH_ADMIN_TOKEN: 'test-token',
        FLAGSMITH_SERVER_SDK_KEY: 'ser.test',
        FLAGSMITH_PROJECT_ID: '1',
        FLAGSMITH_ENV_KEY: 'env_local',
        FLAGSMITH_FEATURE_NAME: 'smart_discount_v2',
      }),
      { disableTimers: true }
    );

    try {
      const r400 = await apiApp.app.inject({ method: 'POST', url: '/api/v1/rollouts/start', payload: {} });
      expect(r400.statusCode).toBe(400);
      expect(r400.json().error).toBe(upstreamErr);
    } finally {
      await apiApp.app.close();
      mockFs.closeAllConnections?.();
      mockFs.close();
    }
  });
});
