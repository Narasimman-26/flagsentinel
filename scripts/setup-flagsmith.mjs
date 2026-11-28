/**
 * 1-Command Idempotent Flagsmith OSS Bootstrap for FlagSentinel.
 * Usage:
 *   docker compose up -d
 *   pnpm setup:flagsmith
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const FLAGSMITH_URL = (process.env.FLAGSMITH_URL || 'http://localhost:8000').replace(/\/$/, '');
const API_URL = `${FLAGSMITH_URL}/api/v1/`;
const ADMIN_EMAIL = process.env.FLAGSMITH_DEMO_EMAIL || 'admin@flagsentinel.local';
const ADMIN_PASSWORD = process.env.FLAGSMITH_DEMO_PASSWORD || 'CanaryGuard#2026!';
const WEBHOOK_SECRET = process.env.FLAGSMITH_WEBHOOK_SECRET || 'flagsentinel-local-hmac-secret';
const FEATURE_NAME = 'smart_discount_v2';
const ENV_PATH = resolve(process.cwd(), '.env');

async function waitForHealth(timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${FLAGSMITH_URL}/health`, { signal: AbortSignal.timeout(2500) });
      if (res.ok) return;
    } catch {
      // keep polling
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Flagsmith at ${FLAGSMITH_URL} did not become healthy within ${timeoutMs / 1000}s`);
}

async function req(path, { method = 'GET', token, scheme = 'Token', body } = {}) {
  const url = `${API_URL}${path.replace(/^\/+/, '')}`;
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `${scheme} ${token}`;

  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { ok: res.ok, status: res.status, data };
}

function asList(data) {
  return Array.isArray(data) ? data : (data?.results ?? []);
}

async function main() {
  if (existsSync(ENV_PATH)) {
    const existing = readFileSync(ENV_PATH, 'utf8');
    if (/^FLAGSMITH_ADMIN_TOKEN=\S+/m.test(existing) && /^FLAGSMITH_ENV_KEY=\S+/m.test(existing)) {
      console.log('.env is already configured. Skipping bootstrap. Run `node scripts/verify-flagsmith.mjs` to verify.');
      return;
    }
  }

  console.log(`Waiting for Flagsmith at ${FLAGSMITH_URL}/health ...`);
  await waitForHealth();

  // 1. Login or register demo admin user
  let loginRes = await req('auth/login/', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  if (!loginRes.ok) {
    const regRes = await req('auth/users/', {
      method: 'POST',
      body: {
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
        first_name: 'Flag',
        last_name: 'Sentinel',
      },
    });
    if (!regRes.ok) {
      throw new Error(`Failed to register Flagsmith admin user (${regRes.status}): ${JSON.stringify(regRes.data)}`);
    }
    loginRes = await req('auth/login/', {
      method: 'POST',
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
  }
  const userToken = loginRes.data?.key;
  if (!userToken) throw new Error('Could not obtain Flagsmith user auth token');

  // 2. Ensure Organisation
  const orgsRes = await req('organisations/', { token: userToken });
  let org = asList(orgsRes.data)[0];
  if (!org) {
    const createdOrg = await req('organisations/', {
      method: 'POST',
      token: userToken,
      body: { name: 'FlagSentinelOrg' },
    });
    if (!createdOrg.ok) throw new Error(`Failed creating organisation: ${JSON.stringify(createdOrg.data)}`);
    org = createdOrg.data;
  }

  // 3. Create Master API Key
  const keyRes = await req(`organisations/${org.id}/master-api-keys/`, {
    method: 'POST',
    token: userToken,
    body: { name: `flagsentinel-key-${Date.now()}`, is_admin: true },
  });
  const masterKey = keyRes.data?.key;
  if (!masterKey) throw new Error(`Failed creating Master API Key: ${JSON.stringify(keyRes.data)}`);

  // 4. Ensure Project
  const projsRes = await req('projects/', { token: masterKey, scheme: 'Api-Key' });
  let project = asList(projsRes.data).find((p) => p.name === 'CartFlow') ?? asList(projsRes.data)[0];
  if (!project) {
    const createdProj = await req('projects/', {
      method: 'POST',
      token: masterKey,
      scheme: 'Api-Key',
      body: { name: 'CartFlow', organisation: org.id },
    });
    if (!createdProj.ok) throw new Error(`Failed creating project: ${JSON.stringify(createdProj.data)}`);
    project = createdProj.data;
  }

  // 5. Ensure Production Environment + Server SDK Key
  const envsRes = await req(`environments/?project=${project.id}`, { token: masterKey, scheme: 'Api-Key' });
  let env =
    asList(envsRes.data).find((e) => e.name.toLowerCase() === 'production') ?? asList(envsRes.data)[0];
  if (!env) {
    const createdEnv = await req('environments/', {
      method: 'POST',
      token: masterKey,
      scheme: 'Api-Key',
      body: { name: 'Production', project: project.id },
    });
    if (!createdEnv.ok) throw new Error(`Failed creating Production environment: ${JSON.stringify(createdEnv.data)}`);
    env = createdEnv.data;
  }

  const sdkKeysRes = await req(`environments/${env.api_key}/api-keys/`, {
    token: masterKey,
    scheme: 'Api-Key',
  });
  let serverSdkKey = asList(sdkKeysRes.data).find((k) => String(k.key).startsWith('ser.'))?.key;
  if (!serverSdkKey) {
    const createdKey = await req(`environments/${env.api_key}/api-keys/`, {
      method: 'POST',
      token: masterKey,
      scheme: 'Api-Key',
      body: { name: 'flagsentinel-server-sdk' },
    });
    serverSdkKey = createdKey.data?.key;
  }
  if (!serverSdkKey) throw new Error('Failed to create Flagsmith Server-Side SDK Key');

  // 6. Ensure Multivariate Feature smart_discount_v2
  const featsRes = await req(`projects/${project.id}/features/?search=${FEATURE_NAME}`, {
    token: masterKey,
    scheme: 'Api-Key',
  });
  let feature = asList(featsRes.data).find((f) => f.name === FEATURE_NAME);
  if (!feature) {
    const createdFeat = await req(`projects/${project.id}/features/`, {
      method: 'POST',
      token: masterKey,
      scheme: 'Api-Key',
      body: {
        name: FEATURE_NAME,
        type: 'MULTIVARIATE',
        initial_value: 'control',
        default_enabled: true,
        multivariate_options: [
          {
            type: 'unicode',
            string_value: 'canary',
            default_percentage_allocation: 0,
          },
        ],
      },
    });
    if (!createdFeat.ok) throw new Error(`Failed creating feature: ${JSON.stringify(createdFeat.data)}`);
    feature = createdFeat.data;
  }

  // 7. Ensure Org Webhook pointing to FlagSentinel
  const hooksRes = await req(`organisations/${org.id}/webhooks/`, {
    token: masterKey,
    scheme: 'Api-Key',
  });
  const targetHookUrl = 'http://host.docker.internal:4000/api/v1/webhooks/flagsmith';
  if (!asList(hooksRes.data).some((w) => w.url === targetHookUrl)) {
    await req(`organisations/${org.id}/webhooks/`, {
      method: 'POST',
      token: masterKey,
      scheme: 'Api-Key',
      body: { url: targetHookUrl, enabled: true, secret: WEBHOOK_SECRET },
    });
  }

  // 8. Ensure Feature Health Webhook Provider
  const fhRes = await req(`projects/${project.id}/feature-health/providers/`, {
    token: masterKey,
    scheme: 'Api-Key',
  });
  let fhWebhookUrl = asList(fhRes.data).find((p) => p.webhook_url)?.webhook_url || '';
  if (!fhWebhookUrl) {
    const PROVIDER_NAMES = ['Webhook', 'Sample'];
    for (const providerName of PROVIDER_NAMES) {
      const createdFh = await req(`projects/${project.id}/feature-health/providers/`, {
        method: 'POST',
        token: masterKey,
        scheme: 'Api-Key',
        body: { name: providerName },
      });
      if (createdFh.ok && createdFh.data?.webhook_url) {
        fhWebhookUrl = createdFh.data.webhook_url;
        break;
      }
    }
  }
  if (!fhWebhookUrl) {
    console.warn(
      'Feature Health webhook provider is unavailable on this Flagsmith instance; FlagSentinel will use the incident feed + audit log only.'
    );
  }

  const envContents = [
    'PORT=4000',
    'SQLITE_PATH=./flagsentinel.db',
    `FLAGSMITH_URL=${FLAGSMITH_URL}`,
    `FLAGSMITH_API_URL=${API_URL}`,
    `FLAGSMITH_ADMIN_TOKEN=${masterKey}`,
    `FLAGSMITH_SERVER_SDK_KEY=${serverSdkKey}`,
    `FLAGSMITH_PROJECT_ID=${project.id}`,
    `FLAGSMITH_ENV_KEY=${env.api_key}`,
    `FLAGSMITH_ENV_NAME=${env.name}`,
    `FLAGSMITH_FEATURE_NAME=${FEATURE_NAME}`,
    `FLAGSMITH_WEBHOOK_SECRET=${WEBHOOK_SECRET}`,
    'FLAGSMITH_ACTOR_EMAIL=',
    `FLAGSMITH_FEATURE_HEALTH_WEBHOOK_URL=${fhWebhookUrl}`,
    '',
  ].join('\n');

  writeFileSync(ENV_PATH, envContents, 'utf8');
  console.log('Flagsmith OSS bootstrapped and .env written successfully!');
  console.log(`  Admin Login: ${ADMIN_EMAIL} / ${ADMIN_PASSWORD}`);
  console.log(`  Project ID:  ${project.id} | Env Key: ${env.api_key} | Feature: ${FEATURE_NAME}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
