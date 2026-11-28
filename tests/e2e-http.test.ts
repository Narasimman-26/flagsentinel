import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../apps/server/src/config.js';
import { buildApp } from '../apps/server/src/app.js';

describe('End-to-end HTTP rollout + rollback flow against Flagsmith HTTP contract', () => {
  it('starts rollout at 10%, records fast-fail telemetry, reverts Flagsmith MV weight to 0%, and clears cooldown', async () => {
    let currentCanaryPercent = 0;

    const fakeFlagsmithServer = createServer((req, res) => {
      const url = req.url ?? '';
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Connection', 'close');

      if (url.startsWith('/health')) {
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (url.startsWith('/api/v1/projects/99/features/')) {
        res.end(
          JSON.stringify({
            results: [
              {
                id: 11,
                name: 'smart_discount_v2',
                type: 'MULTIVARIATE',
                multivariate_options: [
                  { id: 22, type: 'unicode', string_value: 'canary', key: 'canary', default_percentage_allocation: 0 },
                ],
              },
            ],
          })
        );
        return;
      }

      if (req.method === 'GET' && url.includes('/environments/env_e2e/featurestates/')) {
        const stateObj = {
          id: 33,
          feature: 11,
          environment: 1,
          enabled: true,
          feature_state_value: 'control',
          multivariate_feature_state_values: [
            { id: 44, multivariate_feature_option: 22, percentage_allocation: currentCanaryPercent },
          ],
        };
        res.end(url.endsWith('/33/') ? JSON.stringify(stateObj) : JSON.stringify({ results: [stateObj] }));
        return;
      }

      if ((req.method === 'PUT' || req.method === 'PATCH') && url.includes('/environments/env_e2e/featurestates/33/')) {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const parsed = JSON.parse(raw) as {
            multivariate_feature_state_values?: Array<{ percentage_allocation: number }>;
          };
          currentCanaryPercent = parsed.multivariate_feature_state_values?.[0]?.percentage_allocation ?? 0;
          res.end(
            JSON.stringify({
              id: 33,
              feature: 11,
              enabled: true,
              feature_state_value: 'control',
              multivariate_feature_state_values: [
                { id: 44, multivariate_feature_option: 22, percentage_allocation: currentCanaryPercent },
              ],
            })
          );
        });
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ detail: 'Not found' }));
    });

    await new Promise<void>((resolve) => fakeFlagsmithServer.listen(0, '127.0.0.1', resolve));
    const addr = fakeFlagsmithServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const config = loadConfig({
        SQLITE_PATH: ':memory:',
        FLAGSMITH_URL: baseUrl,
        FLAGSMITH_API_URL: `${baseUrl}/api/v1/`,
        FLAGSMITH_ADMIN_TOKEN: 'test-token',
        FLAGSMITH_SERVER_SDK_KEY: 'ser.test',
        FLAGSMITH_PROJECT_ID: '99',
        FLAGSMITH_ENV_KEY: 'env_e2e',
        FLAGSMITH_FEATURE_NAME: 'smart_discount_v2',
      });

      const { app, guardLoop } = await buildApp(config, { disableTimers: true });

      const startRes = await app.inject({
        method: 'POST',
        url: '/api/v1/rollouts/start',
        payload: { stages: [10, 25, 50, 100], holdSeconds: 15 },
      });
      expect(startRes.statusCode).toBe(200);
      expect(currentCanaryPercent).toBe(10);
      const rolloutId = startRes.json().rollout.id as number;

      // Inject 30 control OK + 9/10 canary 500s -> triggers immediate 1-tick fast-fail
      const events = [
        ...Array.from({ length: 30 }, (_, i) => ({
          envKey: 'env_e2e',
          featureName: 'smart_discount_v2',
          cohort: 'control',
          identityId: `c_${i}`,
          statusCode: 200,
          isError: false,
          latencyMs: 18,
        })),
        ...Array.from({ length: 10 }, (_, i) => ({
          envKey: 'env_e2e',
          featureName: 'smart_discount_v2',
          cohort: 'canary',
          identityId: `k_${i}`,
          statusCode: i < 9 ? 500 : 200,
          isError: i < 9,
          latencyMs: 140,
        })),
      ];

      await app.inject({
        method: 'POST',
        url: '/api/v1/telemetry/ingest',
        payload: { events },
      });

      await guardLoop.tickOnce();
      expect(currentCanaryPercent).toBe(0);

      const statusRes = await app.inject({ method: 'GET', url: '/api/v1/status' });
      expect(statusRes.statusCode).toBe(200);
      const statusJson = statusRes.json();
      expect(statusJson.rollout.status).toBe('ROLLED_BACK_COOLDOWN');
      expect(statusJson.liveFlagsmithPercent).toBe(0);
      expect(statusJson.incidents).toHaveLength(1);

      const clearRes = await app.inject({
        method: 'POST',
        url: `/api/v1/rollouts/${rolloutId}/clear-cooldown`,
      });
      expect(clearRes.statusCode).toBe(200);
      expect(clearRes.json().rollout.status).toBe('IDLE');

      await app.close();
    } finally {
      fakeFlagsmithServer.closeAllConnections?.();
      fakeFlagsmithServer.close();
    }
  });
});
