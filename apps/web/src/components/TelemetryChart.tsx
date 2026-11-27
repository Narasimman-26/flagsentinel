import type { AuditEventRecord, TimeSeriesBucket } from '../types';

interface TelemetryChartProps {
  series: TimeSeriesBucket[];
  auditEvents: AuditEventRecord[];
}

export function TelemetryChart({ series, auditEvents }: TelemetryChartProps) {
  const width = 780;
  const height = 240;
  const padLeft = 42;
  const padRight = 16;
  const padTop = 18;
  const padBottom = 28;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  if (series.length === 0) {
    return (
      <div className="flex h-[240px] items-center justify-center rounded-md border border-zinc-200 bg-white text-sm text-zinc-500">
        Start CartFlow traffic to record Control vs Canary error rates.
      </div>
    );
  }

  const minTs = series[0]!.bucketTs;
  const maxTs = Math.max(series[series.length - 1]!.bucketTs, minTs + 4000);

  const points = series.map((b) => ({
    ts: b.bucketTs,
    controlPct: b.controlTotal > 0 ? (b.controlErrors / b.controlTotal) * 100 : 0,
    canaryPct: b.canaryTotal > 0 ? (b.canaryErrors / b.canaryTotal) * 100 : 0,
  }));

  const maxY = Math.max(10, ...points.map((p) => Math.max(p.controlPct, p.canaryPct)));
  const yCeiling = Math.min(100, Math.ceil(maxY / 10) * 10);

  const toX = (ts: number) => padLeft + ((ts - minTs) / (maxTs - minTs)) * plotW;
  const toY = (pct: number) => padTop + plotH - (Math.min(pct, yCeiling) / yCeiling) * plotH;

  const controlPath = points
    .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${toX(p.ts).toFixed(1)} ${toY(p.controlPct).toFixed(1)}`)
    .join(' ');

  const canaryPath = points
    .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${toX(p.ts).toFixed(1)} ${toY(p.canaryPct).toFixed(1)}`)
    .join(' ');

  const lastCanaryPct = points[points.length - 1]?.canaryPct ?? 0;
  const canaryStroke = lastCanaryPct >= 10 ? '#DC2626' : '#16A34A';
  const visibleAudits = auditEvents.filter((a) => a.received_at >= minTs && a.received_at <= maxTs + 4000);
  const yTicks = [0, yCeiling * 0.5, yCeiling];

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-600">
        <div className="flex items-center gap-5">
          <span className="inline-flex items-center gap-2">
            <span className="inline-block h-0.5 w-5 bg-zinc-900" />
            <span>Control error %</span>
          </span>
          <span className="inline-flex items-center gap-2">
            <span
              className="inline-block h-0.5 w-5 border-t-2 border-dashed"
              style={{ borderColor: canaryStroke }}
            />
            <span>Canary error %</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-2 w-2 bg-amber-600" />
            <span>Audit event</span>
          </span>
        </div>
        <span className="font-mono-num text-zinc-500">
          {series.length} buckets · 3m window
        </span>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full rounded-md border border-zinc-200 bg-white"
        role="img"
        aria-label="Control versus Canary error percentage over time"
      >
        {yTicks.map((val) => {
          const y = toY(val);
          return (
            <g key={val}>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={y}
                y2={y}
                stroke="#F4F4F5"
                strokeWidth="1"
              />
              <text
                x={padLeft - 8}
                y={y + 4}
                textAnchor="end"
                className="fill-zinc-500 text-[10px]"
                style={{ fontFamily: 'JetBrains Mono, monospace' }}
              >
                {Math.round(val)}%
              </text>
            </g>
          );
        })}

        {visibleAudits.map((ev) => {
          const x = toX(ev.received_at);
          return (
            <g key={ev.id}>
              <line
                x1={x}
                x2={x}
                y1={padTop}
                y2={padTop + plotH}
                stroke="#D97706"
                strokeDasharray="3 3"
                strokeWidth="1.2"
              />
              <rect x={x - 2.5} y={padTop - 2.5} width="5" height="5" fill="#D97706" />
              <text
                x={Math.min(x + 6, width - 90)}
                y={padTop + 10}
                className="fill-amber-700 text-[10px]"
                style={{ fontFamily: 'JetBrains Mono, monospace' }}
              >
                {ev.actor_label}
              </text>
            </g>
          );
        })}

        <path d={controlPath} fill="none" stroke="#18181B" strokeWidth="1.8" />
        <path
          d={canaryPath}
          fill="none"
          stroke={canaryStroke}
          strokeWidth="2.2"
          strokeDasharray="6 3"
        />

        <text
          x={padLeft}
          y={height - 8}
          className="fill-zinc-400 text-[10px]"
          style={{ fontFamily: 'JetBrains Mono, monospace' }}
        >
          {new Date(minTs).toLocaleTimeString()}
        </text>
        <text
          x={width - padRight}
          y={height - 8}
          textAnchor="end"
          className="fill-zinc-400 text-[10px]"
          style={{ fontFamily: 'JetBrains Mono, monospace' }}
        >
          {new Date(maxTs).toLocaleTimeString()}
        </text>
      </svg>
    </div>
  );
}
