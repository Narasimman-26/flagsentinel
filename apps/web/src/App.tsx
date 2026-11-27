import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Pause,
  Play,
  RotateCcw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import { TelemetryChart } from './components/TelemetryChart';
import type { SentinelStatusResponse } from './types';

function formatRate(errors: number, total: number): string {
  if (total === 0) return '0.0%';
  return `${((errors / total) * 100).toFixed(1)}%`;
}

function StatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    RUNNING: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300',
    PROMOTED: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300',
    ROLLED_BACK_COOLDOWN: 'border-red-500/40 bg-red-500/10 text-red-300',
    ROLLBACK_FAILED: 'border-red-500/50 bg-red-500/20 text-red-200',
    IDLE: 'border-slate-600 bg-slate-800/80 text-slate-300',
  };
  return (
    <span
      className={`font-mono-num inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${
        styles[status] ?? 'border-slate-600 bg-slate-800 text-slate-300'
      }`}
    >
      {status}
    </span>
  );
}

export function App() {
  const [data, setData] = useState<SentinelStatusResponse | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/status');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as SentinelStatusResponse;
      setData(json);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to reach FlagSentinel API');
    }
  }, []);

  useEffect(() => {
    void fetchStatus();
    const timer = setInterval(() => void fetchStatus(), 2000);
    const es = new EventSource('/api/v1/stream');
    es.addEventListener('state:update', () => void fetchStatus());
    es.addEventListener('flag:invalidated', () => void fetchStatus());
    return () => {
      clearInterval(timer);
      es.close();
    };
  }, [fetchStatus]);

  async function postJson(url: string, body: unknown, actionKey: string) {
    setBusyAction(actionKey);
    setErrorMsg(null);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(payload.error ?? `Request failed (${res.status})`);
      }
      await fetchStatus();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  const rollout = data?.rollout ?? null;
  const stages: number[] = rollout ? (JSON.parse(rollout.stages_json) as number[]) : [10, 25, 50, 100];
  const control = data?.windowMetrics.control ?? { total: 0, errors: 0 };
  const canary = data?.windowMetrics.canary ?? { total: 0, errors: 0 };
  const isInfraSuppressed = rollout?.last_verdict === 'INFRA_FAULT_SUPPRESSED';
  const canStart = !rollout || rollout.status === 'IDLE' || rollout.status === 'PROMOTED';
  const canRollback = rollout?.status === 'RUNNING' || rollout?.status === 'ROLLBACK_FAILED';
  const canClearCooldown =
    rollout && ['ROLLED_BACK_COOLDOWN', 'ROLLBACK_FAILED', 'PROMOTED', 'PAUSED'].includes(rollout.status);

  return (
    <div className="min-h-screen bg-[#0F172A] text-[#F8FAFC]">
      <header className="border-b border-slate-800 bg-[#0F172A]/95">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-4 px-6 py-3.5">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-700 bg-[#1B2336] text-emerald-400">
              <Shield className="h-4 w-4" strokeWidth={1.6} />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-base font-semibold tracking-tight text-slate-50">
                  FlagSentinel
                </h1>
                <span className="font-mono-num rounded border border-slate-700 bg-[#1B2336] px-2 py-0.5 text-xs text-slate-300">
                  {data?.featureName ?? 'smart_discount_v2'} · {data?.envName ?? 'Production'}
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Guarded canary rollouts and sub-second SSE invalidation for self-hosted Flagsmith
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <span className="font-mono-num inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-[#1B2336] px-2.5 py-1.5 text-xs text-slate-300">
              <Zap className="h-3.5 w-3.5 text-emerald-400" strokeWidth={1.6} />
              SSE Cache Refreshes: {data?.simulator.cacheRefreshCount ?? 0}
            </span>

            <span
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium ${
                data?.flagsmithReachable
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  data?.flagsmithReachable ? 'bg-emerald-400' : 'bg-amber-400'
                }`}
              />
              {data?.flagsmithReachable ? 'Flagsmith Connected' : 'Flagsmith Offline / Pending'}
            </span>

            <a
              href={data?.flagsmithUrl ?? 'http://localhost:8000'}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-slate-700 bg-[#1B2336] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-slate-500 hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-200"
            >
              Flagsmith UI
              <ExternalLink className="h-3.5 w-3.5 text-slate-400" strokeWidth={1.6} />
            </a>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1440px] space-y-5 px-6 py-6">
        {data && !data.configured && (
          <div className="flex items-start gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" strokeWidth={1.6} />
            <div>
              <p className="font-medium text-amber-100">
                Flagsmith credentials not configured yet
              </p>
              <p className="mt-0.5 text-xs text-amber-200/80">
                Start Flagsmith via <code className="font-mono-num">docker compose up -d</code>, create project{' '}
                <code className="font-mono-num">CartFlow</code> and multivariate flag{' '}
                <code className="font-mono-num">smart_discount_v2</code> at{' '}
                <code className="font-mono-num">http://localhost:8000</code>, then copy keys into{' '}
                <code className="font-mono-num">.env</code> and restart FlagSentinel.
              </p>
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="flex items-center justify-between rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-2.5 text-xs text-red-200">
            <span>{errorMsg}</span>
            <button
              type="button"
              onClick={() => setErrorMsg(null)}
              className="cursor-pointer font-medium text-red-300 underline hover:text-red-100"
            >
              Dismiss
            </button>
          </div>
        )}

        {isInfraSuppressed && (
          <div className="flex items-center gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">
            <ShieldCheck className="h-4 w-4 shrink-0 text-amber-400" strokeWidth={1.6} />
            <span>
              <strong>Shared Infrastructure Outage Detected — Flag Not Guilty:</strong> Both Control and Canary
              error rates spiked equally. Rollback suppressed automatically.
            </span>
          </div>
        )}

        {/* Top Metric Strip */}
        <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-slate-700/70 bg-[#1B2336] p-4">
            <p className="text-xs font-medium text-slate-400">Live Flagsmith Split</p>
            <div className="mt-2 flex items-baseline justify-between">
              <span className="font-mono-num text-2xl font-semibold text-slate-50">
                {data?.liveFlagsmithPercent ?? rollout?.current_percent ?? 0}%
              </span>
              <StatusBadge status={rollout?.status ?? 'IDLE'} />
            </div>
            <p className="mt-1 text-xs text-slate-400">Canary variation traffic weight</p>
          </div>

          <div className="rounded-xl border border-slate-700/70 bg-[#1B2336] p-4">
            <p className="text-xs font-medium text-slate-400">Control Error Rate (60s)</p>
            <div className="mt-2 flex items-baseline justify-between">
              <span className="font-mono-num text-2xl font-semibold text-slate-100">
                {formatRate(control.errors, control.total)}
              </span>
              <span className="font-mono-num text-xs text-slate-400">
                {control.errors}/{control.total} reqs
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-400">Baseline comparison cohort</p>
          </div>

          <div className="rounded-xl border border-slate-700/70 bg-[#1B2336] p-4">
            <p className="text-xs font-medium text-slate-400">Canary Error Rate (60s)</p>
            <div className="mt-2 flex items-baseline justify-between">
              <span
                className={`font-mono-num text-2xl font-semibold ${
                  canary.total > 0 && canary.errors / canary.total >= 0.1
                    ? 'text-red-400'
                    : 'text-emerald-400'
                }`}
              >
                {formatRate(canary.errors, canary.total)}
              </span>
              <span className="font-mono-num text-xs text-slate-400">
                {canary.errors}/{canary.total} reqs
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-400">Treatment variation cohort</p>
          </div>

          <div className="rounded-xl border border-slate-700/70 bg-[#1B2336] p-4">
            <p className="text-xs font-medium text-slate-400">Guard Verdict</p>
            <div className="mt-2 flex items-center gap-2">
              {rollout?.status === 'ROLLED_BACK_COOLDOWN' ? (
                <ShieldAlert className="h-5 w-5 text-red-400" strokeWidth={1.6} />
              ) : (
                <CheckCircle2 className="h-5 w-5 text-emerald-400" strokeWidth={1.6} />
              )}
              <span className="font-mono-num truncate text-sm font-medium text-slate-100">
                {rollout?.last_verdict ?? 'IDLE'}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              Breach counter: {rollout?.consecutive_breach_ticks ?? 0}/2 ticks
            </p>
          </div>
        </section>

        {/* Main Split: Left Simulator Controls | Right Telemetry & Incidents */}
        <section className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          <div className="space-y-5 lg:col-span-4">
            {/* Guarded Rollout Controls */}
            <div className="rounded-xl border border-slate-700/70 bg-[#1B2336] p-5">
              <h2 className="text-sm font-semibold text-slate-100">Guarded Rollout Controls</h2>
              <p className="mt-1 text-xs text-slate-400">
                Promotes 10% to 100% in 15s hold stages when Canary matches Control health.
              </p>

              <div className="mt-4 flex flex-col gap-2.5">
                <button
                  type="button"
                  disabled={!canStart || !data?.configured || busyAction !== null}
                  onClick={() =>
                    void postJson('/api/v1/rollouts/start', { stages: [10, 25, 50, 100], holdSeconds: 15 }, 'start')
                  }
                  className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-lg bg-[#22C55E] px-4 py-2.5 text-sm font-medium text-[#0F172A] transition-colors hover:bg-emerald-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-200 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Play className="h-4 w-4" strokeWidth={1.8} />
                  Start Guarded Rollout (10% to 100%)
                </button>

                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    disabled={!canRollback || busyAction !== null}
                    onClick={() => rollout && void postJson(`/api/v1/rollouts/${rollout.id}/rollback`, {}, 'rollback')}
                    className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs font-medium text-red-200 transition-colors hover:bg-red-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-300 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ShieldAlert className="h-4 w-4" strokeWidth={1.6} />
                    Rollback Now
                  </button>

                  <button
                    type="button"
                    disabled={!canClearCooldown || busyAction !== null}
                    onClick={() =>
                      rollout && void postJson(`/api/v1/rollouts/${rollout.id}/clear-cooldown`, {}, 'cooldown')
                    }
                    className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-slate-600 bg-[#272F42] px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-300 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <RotateCcw className="h-4 w-4" strokeWidth={1.6} />
                    Clear Cooldown
                  </button>
                </div>
              </div>
            </div>

            {/* CartFlow Simulator & Chaos Panel */}
            <div className="rounded-xl border border-slate-700/70 bg-[#1B2336] p-5">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-slate-100">CartFlow Traffic Simulator</h2>
                  <p className="mt-0.5 text-xs text-slate-400">
                    250 persistent shopper IDs via @flagsmith/nodejs
                  </p>
                </div>
                <button
                  type="button"
                  disabled={!data?.configured || busyAction !== null}
                  onClick={() =>
                    void postJson(
                      '/api/demo/simulator',
                      { running: !(data?.simulator.running ?? false) },
                      'sim-toggle'
                    )
                  }
                  className={`inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-200 disabled:cursor-not-allowed disabled:opacity-40 ${
                    data?.simulator.running
                      ? 'border-amber-500/40 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20'
                      : 'border-slate-600 bg-[#272F42] text-slate-100 hover:bg-slate-700'
                  }`}
                >
                  {data?.simulator.running ? (
                    <>
                      <Pause className="h-3.5 w-3.5" strokeWidth={1.6} />
                      Pause
                    </>
                  ) : (
                    <>
                      <Play className="h-3.5 w-3.5" strokeWidth={1.6} />
                      Start Traffic
                    </>
                  )}
                </button>
              </div>

              <div className="mt-4 space-y-4">
                <div>
                  <div className="flex items-center justify-between text-xs">
                    <label htmlFor="rps-slider" className="font-medium text-slate-300">
                      Request Rate (RPS)
                    </label>
                    <span className="font-mono-num text-slate-200">{data?.simulator.rps ?? 20} req/s</span>
                  </div>
                  <input
                    id="rps-slider"
                    type="range"
                    min={10}
                    max={40}
                    step={5}
                    value={data?.simulator.rps ?? 20}
                    onChange={(e) =>
                      void postJson('/api/demo/simulator', { rps: Number(e.target.value) }, 'rps')
                    }
                    className="mt-2 w-full accent-emerald-500"
                  />
                </div>

                <div className="space-y-2 border-t border-slate-700/70 pt-3">
                  <label className="flex cursor-pointer items-center justify-between rounded-lg border border-slate-700/70 bg-[#0F172A]/60 px-3 py-2.5 text-xs">
                    <span>
                      <span className="block font-medium text-slate-200">Inject Canary Bug</span>
                      <span className="text-slate-400">Triggers 500 errors only for canary cohort</span>
                    </span>
                    <input
                      type="checkbox"
                      checked={data?.simulator.canaryBugEnabled ?? false}
                      onChange={(e) =>
                        void postJson(
                          '/api/demo/simulator',
                          { canaryBugEnabled: e.target.checked },
                          'canary-bug'
                        )
                      }
                      className="h-4 w-4 accent-red-500"
                    />
                  </label>

                  <label className="flex cursor-pointer items-center justify-between rounded-lg border border-slate-700/70 bg-[#0F172A]/60 px-3 py-2.5 text-xs">
                    <span>
                      <span className="block font-medium text-slate-200">Simulate Global DB Outage</span>
                      <span className="text-slate-400">Fails Control &amp; Canary equally (Flag Not Guilty)</span>
                    </span>
                    <input
                      type="checkbox"
                      checked={data?.simulator.globalOutageEnabled ?? false}
                      onChange={(e) =>
                        void postJson(
                          '/api/demo/simulator',
                          { globalOutageEnabled: e.target.checked },
                          'global-outage'
                        )
                      }
                      className="h-4 w-4 accent-amber-500"
                    />
                  </label>
                </div>
              </div>

              {/* Compact Live Checkout Feed */}
              <div className="mt-4 border-t border-slate-700/70 pt-3">
                <div className="mb-2 flex items-center justify-between text-xs text-slate-400">
                  <span className="inline-flex items-center gap-1.5 font-medium text-slate-300">
                    <Activity className="h-3.5 w-3.5" strokeWidth={1.6} />
                    Live CartFlow Requests
                  </span>
                  <span className="font-mono-num">Latest 6</span>
                </div>
                <div className="space-y-1.5">
                  {(data?.recentLogs ?? []).slice(0, 6).map((log, idx) => (
                    <div
                      key={`${log.ts}-${log.identityId}-${idx}`}
                      className="font-mono-num flex items-center justify-between rounded border border-slate-800 bg-[#0F172A]/60 px-2.5 py-1.5 text-[11px]"
                    >
                      <span className="text-slate-300">{log.identityId}</span>
                      <span
                        className={
                          log.cohort === 'canary' ? 'text-emerald-300' : 'text-slate-400'
                        }
                      >
                        {log.cohort}
                      </span>
                      <span
                        className={log.statusCode >= 500 ? 'text-red-400' : 'text-emerald-400'}
                      >
                        {log.statusCode} · {log.latencyMs}ms
                      </span>
                    </div>
                  ))}
                  {(!data || data.recentLogs.length === 0) && (
                    <p className="py-2 text-xs text-slate-500">No checkout traffic recorded yet.</p>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Right Main Column: Stepper + Hero Chart + Incidents/Audit */}
          <div className="space-y-5 lg:col-span-8">
            <div className="rounded-xl border border-slate-700/70 bg-[#1B2336] p-5">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-100">
                    Canary Stage Progression &amp; Error Telemetry
                  </h2>
                  <p className="text-xs text-slate-400">
                    Current stage samples: Control {data?.stageMetrics.control.total ?? 0}/20 · Canary{' '}
                    {data?.stageMetrics.canary.total ?? 0}/20
                  </p>
                </div>

                <div className="flex items-center gap-1.5">
                  {stages.map((pct, idx) => {
                    const active =
                      rollout &&
                      rollout.status === 'RUNNING' &&
                      rollout.current_stage_index === idx;
                    const done =
                      rollout &&
                      (rollout.status === 'PROMOTED' ||
                        (rollout.status === 'RUNNING' && rollout.current_stage_index > idx));
                    return (
                      <div
                        key={pct}
                        className={`font-mono-num rounded-md border px-2.5 py-1 text-xs font-medium ${
                          active
                            ? 'border-emerald-400 bg-emerald-500/15 text-emerald-200'
                            : done
                              ? 'border-slate-600 bg-slate-700/60 text-slate-200'
                              : 'border-slate-700/70 bg-[#0F172A]/60 text-slate-500'
                        }`}
                      >
                        {pct}%
                      </div>
                    );
                  })}
                </div>
              </div>

              <TelemetryChart
                series={data?.series ?? []}
                auditEvents={data?.auditEvents ?? []}
              />
            </div>

            {/* Incidents & Flagsmith Audit Feed */}
            <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
              <div className="rounded-xl border border-slate-700/70 bg-[#1B2336] p-5">
                <h3 className="text-sm font-semibold text-slate-100">Auto-Rollback Incidents</h3>
                <div className="mt-3 space-y-2.5">
                  {(data?.incidents ?? []).map((inc) => (
                    <div
                      key={inc.id}
                      className="rounded-lg border border-slate-700/70 bg-[#0F172A]/60 p-3 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono-num font-medium text-red-300">
                          {inc.trigger_type} · {inc.before_percent}% → {inc.after_percent}%
                        </span>
                        <span className="font-mono-num text-slate-400">
                          {new Date(inc.created_at).toLocaleTimeString()}
                        </span>
                      </div>
                      <p className="mt-1.5 text-slate-300">{inc.summary}</p>
                    </div>
                  ))}
                  {(!data || data.incidents.length === 0) && (
                    <p className="py-3 text-xs text-slate-500">No rollback incidents triggered.</p>
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-slate-700/70 bg-[#1B2336] p-5">
                <h3 className="text-sm font-semibold text-slate-100">Flagsmith Webhook &amp; Audit Feed</h3>
                <div className="mt-3 space-y-2.5">
                  {(data?.auditEvents ?? []).slice(0, 8).map((ev) => (
                    <div
                      key={ev.id}
                      className="rounded-lg border border-slate-700/70 bg-[#0F172A]/60 p-3 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`font-mono-num rounded border px-1.5 py-0.5 text-[11px] ${
                            ev.actor_label === 'FlagSentinel'
                              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                              : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                          }`}
                        >
                          {ev.actor_label}
                        </span>
                        <span className="font-mono-num text-slate-400">
                          {new Date(ev.received_at).toLocaleTimeString()}
                        </span>
                      </div>
                      <p className="mt-1.5 text-slate-300">{ev.log_text}</p>
                    </div>
                  ))}
                  {(!data || data.auditEvents.length === 0) && (
                    <p className="py-3 text-xs text-slate-500">
                      Waiting for Flagsmith audit or flag-update webhooks.
                    </p>
                  )}
                </div>
              </div>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}

export default App;
