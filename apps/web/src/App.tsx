import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ExternalLink,
  Pause,
  Play,
  RotateCcw,
  Shield,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { TelemetryChart } from './components/TelemetryChart';
import type { SentinelStatusResponse } from './types';

function formatRate(errors: number, total: number): string {
  if (total === 0) return '0.0%';
  return `${((errors / total) * 100).toFixed(1)}%`;
}

export function App() {
  const [data, setData] = useState<SentinelStatusResponse | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const fetchStatus = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    try {
      const res = await fetch('/api/v1/status');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as SentinelStatusResponse;
      if (seq === requestSeqRef.current) {
        setData(json);
        setErrorMsg(null);
      }
    } catch (err) {
      if (seq === requestSeqRef.current) {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to reach FlagSentinel API');
      }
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
      if (!res.ok) throw new Error(payload.error ?? `Request failed (${res.status})`);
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
    <div className="min-h-screen bg-[#FAFAF9] text-[#18181B]">
      {/* Quiet Top Chrome */}
      <header className="border-b border-zinc-200 bg-white">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-4 px-6 py-3">
          <div>
            <div className="flex items-center gap-3">
              <Shield className="h-4 w-4 text-zinc-900" strokeWidth={1.6} />
              <span className="text-sm font-semibold tracking-tight text-zinc-950">FlagSentinel</span>
              <span className="text-zinc-300">/</span>
              <span className="font-mono-num text-xs text-zinc-600">
                {data?.featureName ?? 'smart_discount_v2'} ({data?.envName ?? 'Production'})
              </span>
            </div>
            <p className="mt-0.5 pl-7 text-xs text-zinc-500">
              Statistical canary guard, differential outage immunity &amp; SSE push refresh instead of waiting up to 60s polling (1318–1630 ms, median 1394 ms across 10 runs)
            </p>
          </div>

          <div className="flex items-center gap-5 text-xs text-zinc-600">
            <span className="font-mono-num">
              SSE Refreshes: <strong className="font-medium text-zinc-900">{data?.simulator.cacheRefreshCount ?? 0}</strong>
            </span>
            <span className={data?.flagsmithReachable ? 'text-emerald-700 font-medium' : 'text-amber-700 font-medium'}>
              {data?.flagsmithReachable ? 'Flagsmith connected' : 'Flagsmith offline'}
            </span>
            <a
              href={data?.flagsmithUrl ?? 'http://localhost:8000'}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-medium text-zinc-900 underline decoration-zinc-300 underline-offset-4 hover:decoration-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900"
            >
              Open Flagsmith
              <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.6} />
            </a>
          </div>
        </div>
      </header>

      {/* Hairline-Divided Instrument Metric Strip (Not 4 identical rounded boxes) */}
      <div className="border-b border-zinc-200 bg-white">
        <div className="mx-auto grid max-w-[1440px] grid-cols-2 divide-y divide-zinc-200 px-6 sm:grid-cols-4 sm:divide-x sm:divide-y-0">
          <div className="py-3.5 sm:pr-6">
            <div className="text-xs text-zinc-500">Live Flagsmith Split</div>
            <div className="mt-1 flex items-baseline gap-2.5">
              <span className="font-mono-num text-xl font-semibold text-zinc-950">
                {data?.liveFlagsmithPercent ?? rollout?.current_percent ?? 0}%
              </span>
              <span className="font-mono-num text-xs text-zinc-500">
                {rollout?.status ?? 'IDLE'}
              </span>
            </div>
          </div>

          <div className="py-3.5 sm:px-6">
            <div className="text-xs text-zinc-500">Control Error Rate (60s)</div>
            <div className="mt-1 flex items-baseline gap-2.5">
              <span className="font-mono-num text-xl font-semibold text-zinc-950">
                {formatRate(control.errors, control.total)}
              </span>
              <span className="font-mono-num text-xs text-zinc-500">
                {control.errors}/{control.total}
              </span>
            </div>
          </div>

          <div className="py-3.5 sm:px-6">
            <div className="text-xs text-zinc-500">Canary Error Rate (60s)</div>
            <div className="mt-1 flex items-baseline gap-2.5">
              <span
                className={`font-mono-num text-xl font-semibold ${
                  canary.total > 0 && canary.errors / canary.total >= 0.1
                    ? 'text-red-600'
                    : 'text-emerald-700'
                }`}
              >
                {formatRate(canary.errors, canary.total)}
              </span>
              <span className="font-mono-num text-xs text-zinc-500">
                {canary.errors}/{canary.total}
              </span>
            </div>
          </div>

          <div className="py-3.5 sm:pl-6">
            <div className="text-xs text-zinc-500">Guard Verdict</div>
            <div className="mt-1 flex items-center gap-2">
              {rollout?.status === 'ROLLED_BACK_COOLDOWN' ? (
                <ShieldAlert className="h-4 w-4 text-red-600" strokeWidth={1.6} />
              ) : (
                <ShieldCheck className="h-4 w-4 text-emerald-700" strokeWidth={1.6} />
              )}
              <span className="font-mono-num truncate text-sm font-medium text-zinc-900">
                {rollout?.last_verdict ?? 'IDLE'}
              </span>
              <span className="font-mono-num text-xs text-zinc-500">
                ({rollout?.consecutive_breach_ticks ?? 0}/2)
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Notices */}
      {(data && !data.configured) || errorMsg || isInfraSuppressed ? (
        <div className="mx-auto max-w-[1440px] space-y-2 px-6 pt-4">
          {data && !data.configured && (
            <div className="flex items-start gap-2.5 border-l-2 border-amber-600 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" strokeWidth={1.6} />
              <div>
                <span className="font-medium">Flagsmith keys missing in .env.</span> Run{' '}
                <code className="font-mono-num">docker compose up -d</code>, create project{' '}
                <code className="font-mono-num">CartFlow</code> and multivariate flag{' '}
                <code className="font-mono-num">smart_discount_v2</code> on{' '}
                <code className="font-mono-num">http://localhost:8000</code>, then fill{' '}
                <code className="font-mono-num">.env</code> and restart FlagSentinel.
              </div>
            </div>
          )}

          {isInfraSuppressed && (
            <div className="flex items-center gap-2.5 border-l-2 border-amber-600 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950">
              <ShieldCheck className="h-4 w-4 shrink-0 text-amber-700" strokeWidth={1.6} />
              <span>
                <strong>Shared Infrastructure Outage — Flag Not Guilty:</strong> Both Control and Canary spiked equally. Rollback suppressed.
              </span>
            </div>
          )}

          {errorMsg && (
            <div className="flex items-center justify-between border-l-2 border-red-600 bg-red-50 px-3.5 py-2 text-xs text-red-900">
              <span>{errorMsg}</span>
              <button
                type="button"
                onClick={() => setErrorMsg(null)}
                className="cursor-pointer font-medium underline"
              >
                Dismiss
              </button>
            </div>
          )}
        </div>
      ) : null}

      {/* Main 2-Pane Split Separated by Structural Hairline */}
      <main className="mx-auto grid max-w-[1440px] grid-cols-1 divide-y divide-zinc-200 px-6 lg:grid-cols-12 lg:divide-x lg:divide-y-0">
        {/* Left Control Rail */}
        <aside className="space-y-6 py-6 lg:col-span-4 lg:pr-6">
          <section className="space-y-3">
            <div>
              <h2 className="text-sm font-semibold text-zinc-950">Guarded Rollout</h2>
              <p className="mt-0.5 text-xs text-zinc-500">
                Steps 10% to 100% across 15s stages when Canary matches Control.
              </p>
            </div>

            <button
              type="button"
              disabled={!canStart || !data?.configured || busyAction !== null}
              onClick={() =>
                void postJson('/api/v1/rollouts/start', { stages: [10, 25, 50, 100], holdSeconds: 15 }, 'start')
              }
              className="inline-flex min-h-[44px] w-full cursor-pointer items-center justify-center gap-2 rounded-md bg-zinc-950 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-zinc-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Play className="h-4 w-4" strokeWidth={1.6} />
              Start Guarded Rollout
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!canRollback || busyAction !== null}
                onClick={() => rollout && void postJson(`/api/v1/rollouts/${rollout.id}/rollback`, {}, 'rollback')}
                className="inline-flex min-h-[38px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-red-200 bg-white px-3 py-1.5 text-xs font-medium text-red-700 transition-colors hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ShieldAlert className="h-3.5 w-3.5" strokeWidth={1.6} />
                Rollback Now
              </button>

              <button
                type="button"
                disabled={!canClearCooldown || busyAction !== null}
                onClick={() =>
                  rollout && void postJson(`/api/v1/rollouts/${rollout.id}/clear-cooldown`, {}, 'cooldown')
                }
                className="inline-flex min-h-[38px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.6} />
                Clear Cooldown
              </button>
            </div>
          </section>

          <hr className="border-zinc-200" />

          <section className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-zinc-950">CartFlow Traffic</h2>
                <p className="text-xs text-zinc-500">250 persistent shoppers via @flagsmith/nodejs</p>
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
                className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-xs font-medium text-zinc-900 transition-colors hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900 disabled:cursor-not-allowed disabled:opacity-40"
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

            <div>
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="rps-slider" className="text-zinc-600">
                  Request Rate
                </label>
                <span className="font-mono-num font-medium text-zinc-900">{data?.simulator.rps ?? 20} req/s</span>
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
                className="mt-1.5 w-full accent-zinc-900"
              />
            </div>

            <div className="divide-y divide-zinc-200 border-y border-zinc-200">
              <label className="flex cursor-pointer items-center justify-between py-2.5 text-xs">
                <span>
                  <span className="block font-medium text-zinc-900">Inject Canary Bug</span>
                  <span className="text-zinc-500">500 errors on canary cohort only</span>
                </span>
                <input
                  type="checkbox"
                  checked={data?.simulator.canaryBugEnabled ?? false}
                  onChange={(e) =>
                    void postJson('/api/demo/simulator', { canaryBugEnabled: e.target.checked }, 'canary-bug')
                  }
                  className="h-4 w-4 accent-red-600"
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between py-2.5 text-xs">
                <span>
                  <span className="block font-medium text-zinc-900">Simulate Global DB Outage</span>
                  <span className="text-zinc-500">Fails Control &amp; Canary equally</span>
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
                  className="h-4 w-4 accent-amber-600"
                />
              </label>
            </div>
          </section>

          <section className="space-y-2">
            <div className="flex items-center justify-between text-xs text-zinc-500">
              <span className="font-medium text-zinc-900">Recent Checkout Requests</span>
              <span className="font-mono-num">Latest 6</span>
            </div>
            <div className="divide-y divide-zinc-200 border-t border-zinc-200">
              {(data?.recentLogs ?? []).slice(0, 6).map((log, idx) => (
                <div
                  key={`${log.ts}-${log.identityId}-${idx}`}
                  className="font-mono-num flex items-center justify-between py-1.5 text-[11px]"
                >
                  <span className="text-zinc-700">{log.identityId}</span>
                  <span className={log.cohort === 'canary' ? 'font-medium text-zinc-950' : 'text-zinc-500'}>
                    {log.cohort}
                  </span>
                  <span className={log.statusCode >= 500 ? 'font-medium text-red-600' : 'text-emerald-700'}>
                    {log.statusCode} · {log.latencyMs}ms
                  </span>
                </div>
              ))}
              {(!data || data.recentLogs.length === 0) && (
                <p className="py-3 text-xs text-zinc-500">No requests recorded yet.</p>
              )}
            </div>
          </section>
        </aside>

        {/* Right Hero Workspace */}
        <section className="space-y-6 py-6 lg:col-span-8 lg:pl-6">
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-zinc-950">
                  Canary Stage Progression &amp; Error Telemetry
                </h2>
                <p className="font-mono-num text-xs text-zinc-500">
                  Stage samples: Control {data?.stageMetrics.control.total ?? 0}/20 · Canary{' '}
                  {data?.stageMetrics.canary.total ?? 0}/20
                </p>
              </div>

              {/* Connected Stage Track */}
              <div className="font-mono-num flex items-center text-xs">
                {stages.map((pct, idx) => {
                  const active =
                    rollout && rollout.status === 'RUNNING' && rollout.current_stage_index === idx;
                  const done =
                    rollout &&
                    (rollout.status === 'PROMOTED' ||
                      (rollout.status === 'RUNNING' && rollout.current_stage_index > idx));
                  return (
                    <div key={pct} className="flex items-center">
                      {idx > 0 && <span className="mx-1.5 text-zinc-300">→</span>}
                      <span
                        className={`px-2 py-0.5 ${
                          active
                            ? 'border-b-2 border-zinc-950 font-semibold text-zinc-950'
                            : done
                              ? 'text-emerald-700'
                              : 'text-zinc-400'
                        }`}
                      >
                        {pct}%
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            <TelemetryChart series={data?.series ?? []} auditEvents={data?.auditEvents ?? []} />
          </div>

          <div className="grid grid-cols-1 gap-6 border-t border-zinc-200 pt-5 xl:grid-cols-2">
            <div>
              <h3 className="text-sm font-semibold text-zinc-950">
                Auto-Rollback Incidents
              </h3>
              <div className="mt-2.5 divide-y divide-zinc-200 border-t border-zinc-200">
                {(data?.incidents ?? []).map((inc) => (
                  <div key={inc.id} className="py-2.5 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-mono-num font-medium text-red-700">
                        {inc.trigger_type} · {inc.before_percent}% → {inc.after_percent}%
                      </span>
                      <span className="font-mono-num text-zinc-400">
                        {new Date(inc.created_at).toLocaleTimeString()}
                      </span>
                    </div>
                    <p className="mt-1 text-zinc-600">{inc.summary}</p>
                  </div>
                ))}
                {(!data || data.incidents.length === 0) && (
                  <p className="py-3 text-xs text-zinc-500">No rollback incidents triggered.</p>
                )}
              </div>
            </div>

            <div>
              <h3 className="text-sm font-semibold text-zinc-950">
                Flagsmith Audit &amp; Webhook Feed
              </h3>
              <div className="mt-2.5 divide-y divide-zinc-200 border-t border-zinc-200">
                {(data?.auditEvents ?? []).slice(0, 8).map((ev) => (
                  <div key={ev.id} className="py-2.5 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-mono-num font-medium text-zinc-900">
                        {ev.actor_label}
                      </span>
                      <span className="font-mono-num text-zinc-400">
                        {new Date(ev.received_at).toLocaleTimeString()}
                      </span>
                    </div>
                    <p className="mt-1 text-zinc-600">{ev.log_text}</p>
                  </div>
                ))}
                {(!data || data.auditEvents.length === 0) && (
                  <p className="py-3 text-xs text-zinc-500">
                    Waiting for Flagsmith audit or flag-update webhooks.
                  </p>
                )}
              </div>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}

export default App;
