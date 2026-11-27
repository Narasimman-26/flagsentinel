/**
 * Phase 1 Live Flagsmith Verification Script.
 * Run after starting Self-Hosted Flagsmith (:8000) and filling .env:
 *   node scripts/verify-flagsmith.mjs
 */
import { config as loadDotenv } from 'dotenv';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const envPath = resolve(process.cwd(), '.env');
if (existsSync(envPath)) loadDotenv({ path: envPath });

const apiUrl = (process.env.FLAGSMITH_API_URL || 'http://localhost:8000/api/v1/').replace(/\/?$/, '/');
const token = process.env.FLAGSMITH_ADMIN_TOKEN || '';
const projectId = process.env.FLAGSMITH_PROJECT_ID || '';
const envKey = process.env.FLAGSMITH_ENV_KEY || '';
const featureName = process.env.FLAGSMITH_FEATURE_NAME || 'smart_discount_v2';

if (!token || !projectId || !envKey) {
  console.error('Missing FLAGSMITH_ADMIN_TOKEN, FLAGSMITH_PROJECT_ID, or FLAGSMITH_ENV_KEY in .env');
  process.exit(1);
}

async function call(path, init = {}) {
  const res = await fetch(`${apiUrl}${path.replace(/^\/+/, '')}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Api-Key ${token}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, ok: res.ok, data: json };
}

console.log(`1) Checking Flagsmith project ${projectId} feature "${featureName}"...`);
const featRes = await call(`projects/${projectId}/features/?search=${encodeURIComponent(featureName)}`);
console.log('   Status:', featRes.status);
if (!featRes.ok) {
  console.error('   Failed:', featRes.data);
  process.exit(1);
}
const features = Array.isArray(featRes.data) ? featRes.data : featRes.data?.results || [];
const feat = features.find((f) => f.name.toLowerCase() === featureName.toLowerCase());
console.log('   Found feature:', feat ? { id: feat.id, type: feat.type, mv_options: feat.multivariate_options } : null);

console.log(`2) Checking environment ${envKey} featurestates...`);
const fsRes = await call(`environments/${envKey}/featurestates/?feature_name=${encodeURIComponent(featureName)}`);
console.log('   Status:', fsRes.status);
const fsList = Array.isArray(fsRes.data) ? fsRes.data : fsRes.data?.results || [];
console.log('   FeatureState:', fsList[0]);

console.log('3) Checking Feature Health providers endpoint...');
const fhRes = await call(`projects/${projectId}/feature-health/providers/`);
console.log('   Status:', fhRes.status, 'Data:', fhRes.data);
