/**
 * Measures end-to-end rollback recovery latency from POST /api/v1/rollouts/:id/rollback
 * until Flagsmith reaches 0% and the canary cohort stops receiving new requests.
 *
 * Usage:
 *   node scripts/measure-recovery.mjs
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const envPath = resolve(process.cwd(), '.env');
if (existsSync(envPath)) process.loadEnvFile(envPath);

const host = process.env.HOST || '127.0.0.1';
const port = process.env.PORT || '4000';
const baseUrl = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;

async function getStatus() {
  const res = await fetch(`${baseUrl}/api/v1/status`);
  if (!res.ok) throw new Error(`GET /api/v1/status failed (${res.status})`);
  return res.json();
}

async function main() {
  let status = await getStatus();
  if (!status.simulator?.running) {
    await fetch(`${baseUrl}/api/demo/simulator`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ running: true, rps: 20 }),
    });
  }

  let rolloutId = status.rollout?.id;
  if (!status.rollout || status.rollout.status !== 'RUNNING') {
    if (status.rollout && ['ROLLED_BACK_COOLDOWN', 'ROLLBACK_FAILED', 'PROMOTED', 'PAUSED'].includes(status.rollout.status)) {
      await fetch(`${baseUrl}/api/v1/rollouts/${status.rollout.id}/clear-cooldown`, { method: 'POST' });
    }
    const startRes = await fetch(`${baseUrl}/api/v1/rollouts/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stages: [10, 25, 50, 100], holdSeconds: 15 }),
    });
    if (!startRes.ok) {
      throw new Error(`Could not start rollout (${startRes.status}): ${await startRes.text()}`);
    }
    rolloutId = (await startRes.json()).rollout.id;
    await new Promise((r) => setTimeout(r, 1000));
  }

  status = await getStatus();
  const baselineCanaryTotal = status.windowMetrics?.canary?.total ?? 0;

  const t0 = performance.now();
  const rbRes = await fetch(`${baseUrl}/api/v1/rollouts/${rolloutId}/rollback`, { method: 'POST' });
  if (!rbRes.ok) throw new Error(`Rollback failed (${rbRes.status}): ${await rbRes.text()}`);

  let lastCanaryTotal = baselineCanaryTotal;
  let lastCanaryChangeMs = t0;
  let splitZeroMs = null;

  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const cur = await getStatus();
    const now = performance.now();
    if (cur.liveFlagsmithPercent === 0 && splitZeroMs === null) {
      splitZeroMs = now - t0;
    }
    const curCanaryTotal = cur.windowMetrics?.canary?.total ?? 0;
    if (curCanaryTotal > lastCanaryTotal) {
      lastCanaryTotal = curCanaryTotal;
      lastCanaryChangeMs = now;
    }
    if (cur.liveFlagsmithPercent === 0 && now - lastCanaryChangeMs >= 600) {
      console.log(`Rollback API + Flagsmith 0%: ${Math.round(splitZeroMs ?? (now - t0))} ms`);
      console.log(`Canary traffic quiesced (no new canary events): ${Math.round(lastCanaryChangeMs - t0)} ms`);
      return;
    }
  }

  console.log(`Timed out waiting for canary quiescence. Flagsmith 0% observed at: ${splitZeroMs ? Math.round(splitZeroMs) + ' ms' : 'never'}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
