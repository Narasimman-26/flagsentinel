import type { AuditEventRecord, TimeSeriesBucket } from '../types';

interface TelemetryChartProps {
  series: TimeSeriesBucket[];
  auditEvents: AuditEventRecord[];
}

export function TelemetryChart({ series, auditEvents }: TelemetryChartProps) {
  const width = 760;
  const height = 220;
  const padLeft = 44;
  const padRight = 16;
  const padTop = 16;
  const padBottom = 28;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  if (series.length === 0) {
    return (
      <div className="flex h-[220px] items-center justify-center rounded-lg border border-slate-700/70 bg-[#0F172A]/60 text-sm text-slate-400">
        Start the CartFlow traffic simulator to stream Control vs Canary telemetry.
      </div>
    );
  }

  const minTs = series[0]!.bucketTs;
  const maxTs = Math.max(series[series.length - 1]!.bucketTs, minTs + 4000);

  const points = series.map((b) => {
    const controlPct = b.controlTotal > 0 ? (b.controlErrors / b.controlTotal) * 100 : 0;
    const canaryPct = b.canaryTotal > 0 ? (b.canaryErrors / b.canaryTotal) * 100 : 0;
    return { ts: b.bucketTs, controlPct, canaryPct };
  });

  const maxY = Math.max(
    10,
    ...points.map((p) => Math.max(p.controlPct, p.canaryPct))
  );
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
  const canaryStroke = lastCanaryPct >= 10 ? '#EF4444' : '#22C55E';

  const visibleAudits = auditEvents.filter((a) => a.received_at >= minTs && a.received_at <= maxTs + 4000);

  const yTicks = [0, yCeiling * 0.5, yCeiling];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
        <div className="flex items-center gap-4">
          <span className="inline-flex items-center gap-2">
            <span className="inline-block h-0.5 w-5 bg-slate-400" />
            <span>Control Error % (solid)</span>
          </span>
          <span className="inline-flex items-center gap-2">
            <span
              className="inline-block h-0.5 w-5 border-t-2 border-dashed"
              style={{ borderColor: canaryStroke }}
            />
            <span>Canary Error % (dashed)</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-2 w-2 rotate-45 bg-amber-400" />
            <span>Flagsmith Audit Pin</span>
          </span>
        </div>
        <span className="font-mono-num text-slate-400">
          {series.length} buckets (3m window)
        </span>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full overflow-visible rounded-lg border border-slate-700/70 bg-[#0F172A]/70"
        role="img"
        aria-label="Real-time Control versus Canary error percentage time-series chart"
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
                stroke="#334155"
                strokeDasharray="2 3"
                strokeWidth="1"
              />
              <text
                x={padLeft - 8}
                y={y + 4}
                textAnchor="end"
                className="fill-slate-400 text-[10px]"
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
                stroke="#F59E0B"
                strokeDasharray="3 3"
                strokeWidth="1.2"
              />
              <rect
                x={x - 3}
                y={padTop - 3}
                width="6"
                height="6"
                transform={`rotate(45 ${x} ${padTop})`}
                fill="#F59E0B"
              />
              <text
                x={Math.min(x + 6, width - 90)}
                y={padTop + 10}
                className="fill-amber-300 text-[10px]"
                style={{ fontFamily: 'JetBrains Mono, monospace' }}
              >
                {ev.actor_label}
              </text>
            </g>
          );
        })}

        <path d={controlPath} fill="none" stroke="#94A3B8" strokeWidth="2" />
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
          className="fill-slate-500 text-[10px]"
          style={{ fontFamily: 'JetBrains Mono, monospace' }}
        >
          {new Date(minTs).toLocaleTimeString()}
        </text>
        <text
          x={width - padRight}
          y={height - 8}
          textAnchor="end"
          className="fill-slate-500 text-[10px]"
          style={{ fontFamily: 'JetBrains Mono, monospace' }}
        >
          {new Date(maxTs).toLocaleTimeString()}
        </text>
      </svg>
    </div>
  );
}
