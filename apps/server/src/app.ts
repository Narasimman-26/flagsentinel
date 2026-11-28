import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { AppConfig } from './config.js';
import { SentinelRepository } from './db/repository.js';
import { openDatabase } from './db/schema.js';
import { GuardLoopService } from './engine/guard-loop.js';
import { FlagsmithApiError, FlagsmithManagementClient } from './flagsmith/management-client.js';
import { verifyFlagsmithSignature } from './flagsmith/webhook-auth.js';
import { CartFlowDemoService } from './demo/cartflow.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const ingestSchema = z.object({
  events: z
    .array(
      z.object({
        envKey: z.string().min(1),
        featureName: z.string().min(1),
        cohort: z.string().min(1),
        identityId: z.string().min(1),
        statusCode: z.number().int(),
        isError: z.boolean(),
        latencyMs: z.number().nonnegative(),
        createdAt: z.number().optional(),
      })
    )
    .max(500),
});

const startRolloutSchema = z.object({
  stages: z.array(z.number().int().min(1).max(100)).min(1).default([10, 25, 50, 100]),
  holdSeconds: z.number().int().min(5).max(300).default(15),
});

const simulatorPatchSchema = z.object({
  running: z.boolean().optional(),
  rps: z.number().min(1).max(100).optional(),
  canaryBugEnabled: z.boolean().optional(),
  globalOutageEnabled: z.boolean().optional(),
});

export interface ServerContext {
  app: FastifyInstance;
  repo: SentinelRepository;
  guardLoop: GuardLoopService;
  demo: CartFlowDemoService;
  flagsmithClient: FlagsmithManagementClient;
}

export async function buildApp(config: AppConfig, opts?: { disableTimers?: boolean }): Promise<ServerContext> {
  if (!config.FLAGSMITH_WEBHOOK_SECRET) {
    console.warn(
      '[FlagSentinel] FLAGSMITH_WEBHOOK_SECRET is empty; incoming Flagsmith webhook signatures are NOT verified.'
    );
  }
  const db = openDatabase(config.SQLITE_PATH);
  const repo = new SentinelRepository(db);
  const flagsmithClient = new FlagsmithManagementClient({
    apiUrl: config.FLAGSMITH_API_URL,
    token: config.FLAGSMITH_ADMIN_TOKEN,
  });

  const sseClients = new Set<FastifyReply>();
  const broadcastSse = (eventName: string, data: unknown) => {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const reply of sseClients) {
      try {
        reply.raw.write(payload);
      } catch {
        sseClients.delete(reply);
      }
    }
  };

  const guardLoop = new GuardLoopService({
    repo,
    flagsmith: flagsmithClient,
    envName: config.FLAGSMITH_ENV_NAME,
    featureHealthWebhookUrl: config.FLAGSMITH_FEATURE_HEALTH_WEBHOOK_URL,
    listeners: {
      onInvalidate: (featureName, reason) => {
        broadcastSse('flag:invalidated', { featureName, reason, ts: Date.now() });
      },
      onUpdate: () => {
        broadcastSse('state:update', { ts: Date.now() });
      },
    },
  });

  const demo = new CartFlowDemoService(config);
  if (!opts?.disableTimers) {
    demo.init();
    guardLoop.start();
  }

  const app = Fastify({ logger: false });
  await app.register(cors, { origin: true });

  // Preserve raw Buffer for exact HMAC-SHA256 webhook signature verification
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    (req as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    try {
      const text = (body as Buffer).toString('utf8');
      done(null, text.length ? JSON.parse(text) : {});
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.get('/healthz', async () => {
    const flagsmithReachable = await flagsmithClient.checkHealth();
    const configured = Boolean(
      config.FLAGSMITH_ADMIN_TOKEN &&
        config.FLAGSMITH_SERVER_SDK_KEY &&
        config.FLAGSMITH_PROJECT_ID &&
        config.FLAGSMITH_ENV_KEY
    );
    return { ok: true, flagsmithReachable, configured };
  });

  app.get('/api/v1/stream', async (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    reply.raw.write(`event: connected\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
    sseClients.add(reply);

    const keepalive = setInterval(() => {
      try {
        reply.raw.write(': keepalive\n\n');
      } catch {
        clearInterval(keepalive);
        sseClients.delete(reply);
      }
    }, 15_000);

    req.raw.on('close', () => {
      clearInterval(keepalive);
      sseClients.delete(reply);
    });
    return reply;
  });

  app.post('/api/v1/telemetry/ingest', async (req, reply) => {
    const parsed = ingestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid telemetry payload', details: parsed.error.flatten() });
    }
    const active = repo.getActiveOrCooldownRollout(config.FLAGSMITH_ENV_KEY, config.FLAGSMITH_FEATURE_NAME);
    repo.insertTelemetryBatch(
      parsed.data.events.map((e) => ({
        ...e,
        rolloutId: active?.id ?? null,
      }))
    );
    return { accepted: parsed.data.events.length };
  });

  app.get('/api/v1/status', async () => {
    const now = Date.now();
    const featureName = config.FLAGSMITH_FEATURE_NAME;
    const configured = Boolean(
      config.FLAGSMITH_ADMIN_TOKEN &&
        config.FLAGSMITH_SERVER_SDK_KEY &&
        config.FLAGSMITH_PROJECT_ID &&
        config.FLAGSMITH_ENV_KEY
    );

    const activeOrLatest =
      repo.getActiveOrCooldownRollout(config.FLAGSMITH_ENV_KEY, featureName) ??
      repo.getLatestRollout(config.FLAGSMITH_ENV_KEY, featureName);

    let liveFlagsmithPercent: number | null = null;
    let flagsmithReachable = false;
    if (configured) {
      try {
        const fsState = await flagsmithClient.getEnvironmentFeatureState(
          config.FLAGSMITH_ENV_KEY,
          featureName
        );
        flagsmithReachable = true;
        const mv = fsState?.multivariate_feature_state_values?.[0];
        liveFlagsmithPercent = mv ? mv.percentage_allocation : 0;
      } catch {
        flagsmithReachable = false;
      }
    }

    const windowMetrics = repo.queryCohortMetrics(featureName, now - 60_000);
    const stageMetrics = activeOrLatest
      ? repo.queryCohortMetrics(featureName, activeOrLatest.stage_started_at)
      : windowMetrics;

    return {
      configured,
      flagsmithReachable,
      flagsmithUrl: config.FLAGSMITH_URL,
      featureName,
      envName: config.FLAGSMITH_ENV_NAME,
      liveFlagsmithPercent,
      rollout: activeOrLatest,
      windowMetrics,
      stageMetrics,
      series: repo.queryTimeSeries(featureName, now - 180_000, 4000),
      incidents: repo.listIncidents(20),
      auditEvents: repo.listAuditEvents(now - 3_600_000, 30),
      simulator: demo.getState(),
      recentLogs: demo.getRecentLogs(),
    };
  });

  app.post('/api/v1/rollouts/start', async (req, reply) => {
    const parsed = startRolloutSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid rollout options' });
    }
    if (!config.FLAGSMITH_ADMIN_TOKEN || !config.FLAGSMITH_PROJECT_ID || !config.FLAGSMITH_ENV_KEY) {
      return reply.code(400).send({ error: 'Flagsmith credentials missing in .env' });
    }

    return guardLoop.withFeatureLock(
      config.FLAGSMITH_ENV_KEY,
      config.FLAGSMITH_FEATURE_NAME,
      async () => {
        const existing = repo.getActiveOrCooldownRollout(
          config.FLAGSMITH_ENV_KEY,
          config.FLAGSMITH_FEATURE_NAME
        );
        if (existing) {
          return reply.code(409).send({
            error: `Rollout already in status ${existing.status}. Clear cooldown before starting a new rollout.`,
          });
        }

        const sendFlagsmithError = (err: unknown) => {
          if (err instanceof FlagsmithApiError) {
            if (err.status === 401 || err.status === 403) {
              return reply.code(err.status).send({ error: 'Flagsmith rejected the admin token' });
            }
            if (err.status === 404) {
              return reply.code(404).send({ error: 'Feature or project not found' });
            }
            if (err.status === 400) {
              return reply.code(400).send({ error: err.body || 'Invalid Flagsmith request' });
            }
            return reply.code(err.status).send({ error: err.message });
          }
          return reply.code(502).send({ error: 'Flagsmith unreachable' });
        };

        let feature;
        let fsState;
        try {
          feature = await flagsmithClient.getProjectFeature(
            config.FLAGSMITH_PROJECT_ID,
            config.FLAGSMITH_FEATURE_NAME
          );
        } catch (err) {
          return sendFlagsmithError(err);
        }
        if (!feature) {
          return reply.code(404).send({
            error: `Feature "${config.FLAGSMITH_FEATURE_NAME}" not found in Flagsmith project ${config.FLAGSMITH_PROJECT_ID}`,
          });
        }
        const canaryOption =
          feature.multivariate_options.find(
            (o) =>
              o.key?.toLowerCase() === 'canary' || o.string_value?.toLowerCase() === 'canary'
          ) ?? feature.multivariate_options[0];
        if (!canaryOption) {
          return reply.code(400).send({
            error: `Feature "${config.FLAGSMITH_FEATURE_NAME}" has no multivariate option for canary.`,
          });
        }

        try {
          fsState = await flagsmithClient.getEnvironmentFeatureState(
            config.FLAGSMITH_ENV_KEY,
            config.FLAGSMITH_FEATURE_NAME
          );
        } catch (err) {
          return sendFlagsmithError(err);
        }
        if (!fsState) {
          return reply.code(404).send({ error: 'Environment feature state not found in Flagsmith' });
        }

        const initialPercent = parsed.data.stages[0]!;
        try {
          await flagsmithClient.setCanaryPercentage({
            envKey: config.FLAGSMITH_ENV_KEY,
            featureStateId: fsState.id,
            canaryOptionId: canaryOption.id,
            canaryPercent: initialPercent,
          });
        } catch (err) {
          return sendFlagsmithError(err);
        }

        const rollout = repo.createRollout({
          envKey: config.FLAGSMITH_ENV_KEY,
          featureName: config.FLAGSMITH_FEATURE_NAME,
          featureId: feature.id,
          featureStateId: fsState.id,
          canaryOptionId: canaryOption.id,
          stages: parsed.data.stages,
          holdSeconds: parsed.data.holdSeconds,
        });

        broadcastSse('flag:invalidated', {
          featureName: config.FLAGSMITH_FEATURE_NAME,
          reason: `Started rollout at ${initialPercent}%`,
          ts: Date.now(),
        });
        broadcastSse('state:update', { ts: Date.now() });
        return { rollout };
      }
    );
  });

  app.post('/api/v1/rollouts/:id/rollback', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rollout = repo.getRolloutById(id);
    if (!rollout) return reply.code(404).send({ error: 'Rollout not found' });

    const ok = await guardLoop.withFeatureLock(rollout.env_key, rollout.feature_name, () =>
      guardLoop.executeRollback(rollout, 'MANUAL', 'Manual emergency rollback triggered from operator console')
    );
    return { ok, rollout: repo.getRolloutById(id) };
  });

  app.post('/api/v1/rollouts/:id/clear-cooldown', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rollout = repo.getRolloutById(id);
    if (!rollout) return reply.code(404).send({ error: 'Rollout not found' });

    return guardLoop.withFeatureLock(rollout.env_key, rollout.feature_name, async () => {
      const changed = repo.atomicTransition(
        id,
        ['ROLLED_BACK_COOLDOWN', 'ROLLBACK_FAILED', 'PAUSED', 'PROMOTED'],
        { status: 'IDLE', consecutive_breach_ticks: 0, last_verdict: 'COOLDOWN_CLEARED' }
      );
      if (!changed) {
        return reply.code(409).send({ error: `Cannot clear cooldown from status ${rollout.status}` });
      }
      broadcastSse('state:update', { ts: Date.now() });
      return { ok: true, rollout: repo.getRolloutById(id) };
    });
  });

  app.post('/api/v1/webhooks/flagsmith', async (req, reply) => {
    const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody ?? JSON.stringify(req.body ?? {});
    if (config.FLAGSMITH_WEBHOOK_SECRET) {
      const sig = req.headers['x-flagsmith-signature'] as string | undefined;
      if (!verifyFlagsmithSignature(rawBody, sig, config.FLAGSMITH_WEBHOOK_SECRET)) {
        return reply.code(401).send({ error: 'Invalid X-Flagsmith-Signature' });
      }
    }

    const body = (req.body ?? {}) as {
      event_type?: string;
      data?: {
        created_date?: string;
        timestamp?: string;
        log?: string;
        changed_by?: string;
        author?: { email?: string | null } | null;
        environment?: { name?: string | null } | null;
        related_object_type?: string;
        new_state?: { feature?: { name?: string }; environment?: { name?: string } };
      };
    };

    const data = body.data ?? {};
    const eventType = body.event_type ?? 'FLAG_EVENT';
    const authorEmail = data.author?.email ?? data.changed_by ?? null;
    const featureName = data.new_state?.feature?.name ?? config.FLAGSMITH_FEATURE_NAME;
    const lastMutationAt = repo.getLastMutationAt(featureName);
    const withinSelfWindow = lastMutationAt !== null && Date.now() - lastMutationAt <= 5000;
    const matchesActorEmail =
      Boolean(config.FLAGSMITH_ACTOR_EMAIL) &&
      authorEmail?.toLowerCase() === config.FLAGSMITH_ACTOR_EMAIL.toLowerCase();
    const isMasterKeyActor = (authorEmail ?? '').toLowerCase().startsWith('flagsentinel-key');
    const isSelfMutation = matchesActorEmail || withinSelfWindow || isMasterKeyActor;

    const actorLabel = isSelfMutation ? 'FlagSentinel' : (authorEmail ?? 'Flagsmith UI');

    // Flagsmith emits both FLAG_UPDATED and AUDIT_LOG_CREATED for each mutation;
    // skip inserting an audit row for FLAG_UPDATED (AUDIT_LOG_CREATED carries it),
    // while still broadcasting SSE invalidation if the change came from outside FlagSentinel.
    if (eventType === 'FLAG_UPDATED') {
      if (!isSelfMutation) {
        broadcastSse('flag:invalidated', {
          featureName,
          reason: `External Flagsmith update by ${actorLabel}`,
          ts: Date.now(),
        });
      }
      return { received: true, deduplicated: true, actorLabel };
    }

    const logText =
      data.log ??
      (eventType === 'FLAG_UPDATED'
        ? `Flag updated (${featureName})`
        : `Flagsmith webhook event (${eventType})`);

    const saved = repo.insertAuditEvent({
      flagsmithCreatedAt: data.created_date ?? data.timestamp ?? new Date().toISOString(),
      logText,
      actorLabel,
      authorEmail,
      environmentName: data.environment?.name ?? data.new_state?.environment?.name ?? null,
      featureName,
      relatedObjectType: data.related_object_type ?? eventType,
      rawJson: typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8'),
    });

    // If a manual change occurred inside Flagsmith UI, push SSE push refresh instead of waiting up to 60s polling (~1.3s measured end-to-end on local Docker)
    if (actorLabel !== 'FlagSentinel') {
      broadcastSse('flag:invalidated', {
        featureName,
        reason: `External Flagsmith update by ${actorLabel}`,
        ts: Date.now(),
      });
    }
    broadcastSse('state:update', { ts: Date.now() });
    return { received: true, id: saved.id, actorLabel };
  });

  app.post('/api/demo/checkout', async (req, reply) => {
    const body = (req.body ?? {}) as { identityId?: string };
    const id = body.identityId ?? `shopper_${String(Math.floor(Math.random() * 250) + 1).padStart(3, '0')}`;
    try {
      const result = await demo.executeCheckout(id);
      return reply.code(result.statusCode).send(result);
    } catch (err) {
      return reply.code(503).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/demo/simulator', async (req, reply) => {
    const parsed = simulatorPatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid simulator config' });
    }
    const nextState = demo.updateSimulator(parsed.data);
    broadcastSse('state:update', { ts: Date.now() });
    return { simulator: nextState };
  });

  const webDist = resolve(__dirname, '../../web/dist');
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/' });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url === '/healthz') {
        return reply.code(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return { app, repo, guardLoop, demo, flagsmithClient };
}
