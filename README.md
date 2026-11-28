# FlagSentinel

**Guarded Canary Rollouts, Outage Immunity, and SSE Push Refresh instead of waiting up to 60s polling (1318–1630 ms, median 1394 ms across 10 runs on local Docker) for Self-Hosted Open-Source Flagsmith.**

![FlagSentinel Live Dashboard](docs/dashboard-live.png)

Flagsmith Open Source lets teams toggle flags and split multivariate traffic, while real-time SSE flag updates require Flagsmith Enterprise (plus a separate SSE service and Redis) and automated metric-driven rollback is left to custom scripts. **FlagSentinel** sits beside self-hosted Flagsmith OSS to add:

1. **Statistical Guarded Rollouts (`10% -> 25% -> 50% -> 100%`):** Automatically promotes healthy stages using current-stage sample isolation (`stage_started_at`).
2. **1-Tick Fast-Fail & 2-Tick Z-Test Protection:** Halts catastrophic crashes immediately (`canary >= 8`, `>= 40%` error, `>= 25%` excess lift) while requiring 2 consecutive ticks for statistical Z-test regressions so random single-request noise never causes false rollbacks.
3. **"Flag Not Guilty" Global Outage Immunity:** Compares Canary against Control error rates. When shared infrastructure fails and both cohorts spike equally, FlagSentinel suppresses rollback instead of blaming an innocent feature flag.
4. **SSE Push Refresh on OSS Flagsmith:** FlagSentinel hosts its own lightweight `/api/v1/stream` SSE endpoint and `@flagsentinel/sdk` calls `@flagsmith/nodejs`'s `updateEnvironment()` immediately on rollback or manual Flagsmith edits — delivering SSE push refresh instead of waiting up to 60s polling (1318–1630 ms, median 1394 ms across 10 runs on local Docker) without Enterprise or Redis.
5. **Native Flagsmith Feature Health Reporting:** Posts Feature Health events (`UNHEALTHY` on auto-rollback, `HEALTHY` on full promotion) when the Feature Health webhook provider is available in your Flagsmith instance.

---

## Architecture

```mermaid
sequenceDiagram
  autonumber
  participant App as CartFlow App (@flagsmith/nodejs + @flagsentinel/sdk)
  participant FS as Self-Hosted Flagsmith OSS (:8000)
  participant Sent as FlagSentinel Control Plane (:4000)

  App->>Sent: Async cohort telemetry (control vs canary, 200ms timeout fail-open)
  Sent->>Sent: Guard Loop (1-tick Fast-Fail / 2-tick Z-test / Outage Immunity)
  Sent->>FS: PUT /api/v1/environments/{key}/featurestates/{id}/ (0%..100%)
  Sent->>FS: POST Feature Health Webhook (when provider is available)
  Sent-->>App: SSE /api/v1/stream (flag:invalidated -> SSE push refresh instead of waiting up to 60s polling, 1318–1630 ms measured)
  FS-->>Sent: HMAC-SHA256 Webhook on manual Flagsmith UI edits
```

---

## Quickstart (3 Commands for Judges & Reviewers)

### Prerequisites
- **Docker** (Docker Desktop on Windows/Mac, or Docker Engine on Linux/WSL)
- **Node.js `>= 22.13`** (tested on `v24.19.0` with built-in `node:sqlite` without flags)
- **pnpm** (tested on `12.18.0`)

### Option A: 1-Command Automated Bootstrap (Recommended)
```bash
docker compose up -d
pnpm install && pnpm setup:flagsmith
pnpm build && pnpm --filter @flagsentinel/server start
```
`pnpm setup:flagsmith` waits for Flagsmith `:8000/health`, creates the demo org/project (`CartFlow`), creates the multivariate flag `smart_discount_v2`, configures the HMAC webhook + Feature Health provider, and writes `.env` automatically.

Open **http://localhost:4000** and **http://localhost:8000** (demo login: `admin@flagsentinel.local` / `CanaryGuard#2026!`).

---

## Manual Setup (Custom Flagsmith Project)

### Step 1: Start Self-Hosted Flagsmith OSS (Docker)
```bash
docker compose up -d
```
Wait ~20–30 seconds for Postgres migrations to complete, then open **http://localhost:8000**.

### Step 2: Create Flagsmith Project & Multivariate Flag (2 mins in Flagsmith UI)
1. Register your local Flagsmith account on **http://localhost:8000** and create an Organisation + Project (e.g. `CartFlow`).
2. Inside the `Production` environment, create a **Multivariate** feature flag named `smart_discount_v2`:
   - Default (Control) value: `control` (enabled)
   - Multivariate option: string value `canary`, default allocation `0%`
3. Grab three values from Flagsmith UI:
   - **Project ID** (from URL `/project/<id>/...`)
   - **Environment Key** (client environment key from Environment Settings)
   - **Server-Side SDK Key** (`ser.*` from Environment -> SDK Keys -> Server-Side)
   - **Organisation Master API Key** (from Organisation Settings -> API Keys)

### Step 3: Configure `.env`
```bash
cp .env.example .env
```
Fill `FLAGSMITH_ADMIN_TOKEN`, `FLAGSMITH_SERVER_SDK_KEY`, `FLAGSMITH_PROJECT_ID`, and `FLAGSMITH_ENV_KEY` in `.env`.

### Step 4: Connect Flagsmith Organisation Webhook & Feature Health (Optional)
An **Organisation webhook is required for the audit feed** (`AUDIT_LOG_CREATED` events; Environment-only webhooks do not carry audit logs). In Flagsmith UI -> **Organisation Settings -> Webhooks**, add:
- URL: `http://host.docker.internal:4000/api/v1/webhooks/flagsmith`
- Secret: match `FLAGSMITH_WEBHOOK_SECRET` in `.env`

In Flagsmith UI -> Project Settings -> Feature Health -> create a **Sample / Webhook (custom)** provider and copy its generated `webhook_url` into `FLAGSMITH_FEATURE_HEALTH_WEBHOOK_URL` in `.env`. FlagSentinel posts `UNHEALTHY` on auto-rollback and `HEALTHY` on 100% promotion when the Feature Health webhook provider is available in your Flagsmith instance.

You can verify your Flagsmith connection anytime before starting the server:
```bash
node scripts/verify-flagsmith.mjs
```

### Step 5: Install & Run FlagSentinel
```bash
pnpm install
pnpm build
pnpm --filter @flagsentinel/server start
```
Open **http://localhost:4000** (or run `pnpm dev` and open `http://localhost:5173` during development):
1. Click **Start Traffic** (20 RPS default, 250 persistent shopper IDs).
2. Click **Start Guarded Rollout (10% to 100%)**.
3. Toggle **Inject Canary Bug** -> watch Canary errors spike -> FlagSentinel auto-reverts Flagsmith to `0%` and refreshes `@flagsmith/nodejs` via SSE!
4. Click **Clear Cooldown**, toggle **Simulate Global DB Outage**, and start a rollout -> watch FlagSentinel suppress rollback with **"Shared Infrastructure Outage — Flag Not Guilty"**.

---

## Using `@flagsentinel/sdk` in Your Own Node Service

```ts
import { Flagsmith } from '@flagsmith/nodejs';
import { FlagSentinelClient } from '@flagsentinel/sdk';

const flagsmith = new Flagsmith({
  environmentKey: process.env.FLAGSMITH_SERVER_SDK_KEY!,
  apiUrl: process.env.FLAGSMITH_API_URL!,
  enableLocalEvaluation: true,
});

const sentinel = new FlagSentinelClient({
  sentinelUrl: 'http://localhost:4000',
  envKey: process.env.FLAGSMITH_ENV_KEY!,
});
sentinel.startRealtimeInvalidation(flagsmith);

// Inside your route handler:
const flags = await flagsmith.getIdentityFlags(userId);
const decision = sentinel.evaluateAndTrack(flags, 'smart_discount_v2', userId);
// ... run business logic ...
decision.recordOutcome(statusCode, latencyMs);
```

---

## Verification Commands
```bash
pnpm test       # Vitest unit, statistical, HMAC, guard-loop & SDK resilience suites
pnpm typecheck  # Strict TypeScript check across SDK, server, and web
pnpm build      # Production build (SDK + server + Vite Tailwind CSS bundle)
```

> **Security note:** FlagSentinel is configured as a local hackathon demo (`HOST=127.0.0.1` by default); mutating control-plane endpoints (`/api/v1/rollouts/*`, `/api/demo/*`) are unauthenticated. Do not expose port `4000` directly to untrusted networks without adding authentication middleware.

---

## Screenshots

### Healthy Rollout → PROMOTED
![Healthy Rollout PROMOTED](docs/qa/healthy-promoted.png)

### Canary Bug → Auto-Rollback with Incident
![Rollback Incident](docs/qa/rollback-incident.png)

### Global Outage → Flag Not Guilty
![Flag Not Guilty](docs/qa/flag-not-guilty.png)

### Feature Health Badge (Flagsmith UI)
![Feature Health Unhealthy](docs/qa/feature-health.png)

---

## Demo in 3 Minutes

> **Exact click order — follow step by step, including the 20-second wait.**

### Setup (once)
```bash
docker compose up -d
pnpm install && pnpm setup:flagsmith
pnpm build && pnpm --filter @flagsentinel/server start
```
Open **http://localhost:4000**.

### Demo A — Healthy Rollout (65 seconds)
1. Click **Start Traffic** → verify "20 req/s" appears in the header.
2. Click **Start Guarded Rollout** → stage shows `10%`.
3. Watch stages auto-advance: `10% → 25% → 50% → 100%` (each holds ~15 s).
4. Status banner turns **PROMOTED** — zero incidents, Feature Health shows `HEALTHY`.

### Demo B — Canary Bug Auto-Rollback (20 seconds)
1. Click **Clear Cooldown** → status returns to idle.
2. Click **Start Guarded Rollout** → stage shows `10%`.
3. After ~5 s, check **Inject Canary Bug**.
4. Watch canary errors spike → FlagSentinel rolls back Flagsmith to `0%` within ~10 s.
5. An incident row appears. Open **http://localhost:8000**, navigate to your Production environment → multivariate option shows `0%`.

### Demo C — Global Outage "Flag Not Guilty" (20-second wait is mandatory)
1. Click **Clear Cooldown** → idle.
2. Click **Start Guarded Rollout** → stage shows `10%`.
3. Check **Simulate Global DB Outage** (both cohorts now error at ~35%).
4. **Wait 20 seconds** (the guard loop needs 2 ticks of statistical evidence).
5. Uncheck **Simulate Global DB Outage**.
6. Status stays **RUNNING** — verdict label reads **"Shared Infrastructure Outage — Flag Not Guilty"**. No rollback.

---

## Known Limitations

| Limitation | Detail |
|---|---|
| **Unauthenticated local endpoints** | `/api/v1/rollouts/*` and `/api/demo/*` have no auth. Bind only to `127.0.0.1` (default). |
| **Feature Health is a Flagsmith Beta feature** | The Feature Health UI and webhook provider may not be present in all self-hosted Flagsmith versions. FlagSentinel falls back to the incident feed and audit log when unavailable. |
| **Single multivariate flag** | Designed for one multivariate flag (`smart_discount_v2`) with two options (control / canary). Boolean flags and multi-flag rollouts are not supported. |
| **Port 8000 must be free** | Flagsmith's Docker service binds `0.0.0.0:8000`. The setup script will fail if another process occupies that port. |
| **SQLite single-process** | FlagSentinel uses `node:sqlite` (Node.js built-in). Horizontal scaling requires swapping to a shared database. |

---

## License

[MIT](LICENSE) © 2026 Narasimman P
