import type { DatabaseSync } from 'node:sqlite';
import type { CohortMetrics } from '../engine/statistics.js';

export type RolloutStatus =
  | 'IDLE'
  | 'RUNNING'
  | 'PAUSED'
  | 'PROMOTED'
  | 'ROLLING_BACK'
  | 'ROLLBACK_FAILED'
  | 'ROLLED_BACK_COOLDOWN';

export interface RolloutRecord {
  id: number;
  env_key: string;
  feature_name: string;
  feature_id: number;
  feature_state_id: number;
  canary_option_id: number;
  stages_json: string;
  current_stage_index: number;
  current_percent: number;
  hold_seconds: number;
  status: RolloutStatus;
  consecutive_breach_ticks: number;
  last_verdict: string;
  version: number;
  last_mutation_at: number | null;
  stage_started_at: number;
  created_at: number;
  updated_at: number;
}

export interface TelemetryEventInput {
  rolloutId?: number | null;
  envKey: string;
  featureName: string;
  cohort: 'control' | 'canary' | string;
  identityId: string;
  statusCode: number;
  isError: boolean;
  latencyMs: number;
  createdAt?: number;
}

export interface TimeSeriesBucket {
  bucketTs: number;
  controlTotal: number;
  controlErrors: number;
  canaryTotal: number;
  canaryErrors: number;
  controlAvgLatencyMs: number;
  canaryAvgLatencyMs: number;
}

export interface IncidentRecord {
  id: number;
  rollout_id: number | null;
  env_key: string;
  feature_name: string;
  trigger_type: string;
  rollback_status: string;
  summary: string;
  stats_json: string;
  before_percent: number;
  after_percent: number;
  created_at: number;
}

export interface AuditEventRecord {
  id: number;
  flagsmith_created_at: string;
  log_text: string;
  actor_label: string;
  author_email: string | null;
  environment_name: string | null;
  feature_name: string | null;
  related_object_type: string;
  raw_json: string;
  received_at: number;
}

export class SentinelRepository {
  constructor(private readonly db: DatabaseSync) {}

  insertTelemetryBatch(events: TelemetryEventInput[]): void {
    if (events.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO telemetry_events
        (rollout_id, env_key, feature_name, cohort, identity_id, status_code, is_error, latency_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.db.exec('BEGIN');
    try {
      const now = Date.now();
      for (const ev of events) {
        stmt.run(
          ev.rolloutId ?? null,
          ev.envKey,
          ev.featureName,
          ev.cohort,
          ev.identityId,
          ev.statusCode,
          ev.isError ? 1 : 0,
          ev.latencyMs,
          ev.createdAt ?? now
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  queryCohortMetrics(
    featureName: string,
    sinceMs: number
  ): { control: CohortMetrics; canary: CohortMetrics } {
    const rows = this.db
      .prepare(
        `
        SELECT cohort, COUNT(*) as total, COALESCE(SUM(is_error), 0) as errors
        FROM telemetry_events
        WHERE feature_name = ? AND created_at >= ?
        GROUP BY cohort
      `
      )
      .all(featureName, sinceMs) as Array<{ cohort: string; total: number; errors: number }>;

    const control: CohortMetrics = { total: 0, errors: 0 };
    const canary: CohortMetrics = { total: 0, errors: 0 };

    for (const row of rows) {
      if (row.cohort === 'canary') {
        canary.total = Number(row.total);
        canary.errors = Number(row.errors);
      } else {
        control.total += Number(row.total);
        control.errors += Number(row.errors);
      }
    }
    return { control, canary };
  }

  queryTimeSeries(featureName: string, sinceMs: number, bucketMs = 4000): TimeSeriesBucket[] {
    const rows = this.db
      .prepare(
        `
        SELECT
          CAST(created_at / ? AS INTEGER) * ? AS bucket_ts,
          cohort,
          COUNT(*) AS total,
          COALESCE(SUM(is_error), 0) AS errors,
          COALESCE(AVG(latency_ms), 0) AS avg_latency
        FROM telemetry_events
        WHERE feature_name = ? AND created_at >= ?
        GROUP BY bucket_ts, cohort
        ORDER BY bucket_ts ASC
      `
      )
      .all(bucketMs, bucketMs, featureName, sinceMs) as Array<{
      bucket_ts: number;
      cohort: string;
      total: number;
      errors: number;
      avg_latency: number;
    }>;

    const map = new Map<number, TimeSeriesBucket>();
    for (const r of rows) {
      const ts = Number(r.bucket_ts);
      let b = map.get(ts);
      if (!b) {
        b = {
          bucketTs: ts,
          controlTotal: 0,
          controlErrors: 0,
          canaryTotal: 0,
          canaryErrors: 0,
          controlAvgLatencyMs: 0,
          canaryAvgLatencyMs: 0,
        };
        map.set(ts, b);
      }
      if (r.cohort === 'canary') {
        b.canaryTotal = Number(r.total);
        b.canaryErrors = Number(r.errors);
        b.canaryAvgLatencyMs = Math.round(Number(r.avg_latency));
      } else {
        b.controlTotal += Number(r.total);
        b.controlErrors += Number(r.errors);
        b.controlAvgLatencyMs = Math.round(Number(r.avg_latency));
      }
    }
    return [...map.values()].sort((a, b) => a.bucketTs - b.bucketTs);
  }

  pruneOldTelemetry(olderThanMs: number): void {
    this.db.prepare(`DELETE FROM telemetry_events WHERE created_at < ?`).run(olderThanMs);
  }

  createRollout(input: {
    envKey: string;
    featureName: string;
    featureId: number;
    featureStateId: number;
    canaryOptionId: number;
    stages: number[];
    holdSeconds: number;
  }): RolloutRecord {
    const now = Date.now();
    const initialPercent = input.stages[0] ?? 10;
    const res = this.db
      .prepare(
        `
        INSERT INTO rollouts (
          env_key, feature_name, feature_id, feature_state_id, canary_option_id,
          stages_json, current_stage_index, current_percent, hold_seconds,
          status, consecutive_breach_ticks, last_verdict, version,
          last_mutation_at, stage_started_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 'RUNNING', 0, 'INITIALIZING', 1, ?, ?, ?, ?)
      `
      )
      .run(
        input.envKey,
        input.featureName,
        input.featureId,
        input.featureStateId,
        input.canaryOptionId,
        JSON.stringify(input.stages),
        initialPercent,
        input.holdSeconds,
        now,
        now,
        now,
        now
      );

    return this.getRolloutById(Number(res.lastInsertRowid))!;
  }

  getRolloutById(id: number): RolloutRecord | null {
    const row = this.db.prepare(`SELECT * FROM rollouts WHERE id = ?`).get(id) as
      | RolloutRecord
      | undefined;
    return row ?? null;
  }

  getActiveOrCooldownRollout(envKey: string, featureName: string): RolloutRecord | null {
    const row = this.db
      .prepare(
        `
        SELECT * FROM rollouts
        WHERE env_key = ? AND feature_name = ?
          AND status IN ('RUNNING', 'PAUSED', 'ROLLING_BACK', 'ROLLBACK_FAILED', 'ROLLED_BACK_COOLDOWN')
        ORDER BY id DESC LIMIT 1
      `
      )
      .get(envKey, featureName) as RolloutRecord | undefined;
    return row ?? null;
  }

  getLatestRollout(envKey: string, featureName: string): RolloutRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM rollouts WHERE env_key = ? AND feature_name = ? ORDER BY id DESC LIMIT 1`
      )
      .get(envKey, featureName) as RolloutRecord | undefined;
    return row ?? null;
  }

  listRunningOrRecoveringRollouts(): RolloutRecord[] {
    return this.db
      .prepare(`SELECT * FROM rollouts WHERE status IN ('RUNNING', 'ROLLBACK_FAILED') ORDER BY id ASC`)
      .all() as unknown as RolloutRecord[];
  }

  atomicTransition(
    id: number,
    expectedStatuses: RolloutStatus[],
    updates: {
      status?: RolloutStatus;
      current_stage_index?: number;
      current_percent?: number;
      consecutive_breach_ticks?: number;
      last_verdict?: string;
      last_mutation_at?: number | null;
      stage_started_at?: number;
    }
  ): boolean {
    const now = Date.now();
    const placeholders = expectedStatuses.map(() => '?').join(', ');
    const setClauses: string[] = ['updated_at = ?', 'version = version + 1'];
    const params: Array<string | number | null> = [now];

    if (updates.status !== undefined) {
      setClauses.push('status = ?');
      params.push(updates.status);
    }
    if (updates.current_stage_index !== undefined) {
      setClauses.push('current_stage_index = ?');
      params.push(updates.current_stage_index);
    }
    if (updates.current_percent !== undefined) {
      setClauses.push('current_percent = ?');
      params.push(updates.current_percent);
    }
    if (updates.consecutive_breach_ticks !== undefined) {
      setClauses.push('consecutive_breach_ticks = ?');
      params.push(updates.consecutive_breach_ticks);
    }
    if (updates.last_verdict !== undefined) {
      setClauses.push('last_verdict = ?');
      params.push(updates.last_verdict);
    }
    if (updates.last_mutation_at !== undefined) {
      setClauses.push('last_mutation_at = ?');
      params.push(updates.last_mutation_at);
    }
    if (updates.stage_started_at !== undefined) {
      setClauses.push('stage_started_at = ?');
      params.push(updates.stage_started_at);
    }

    params.push(id, ...expectedStatuses);

    const res = this.db
      .prepare(
        `UPDATE rollouts SET ${setClauses.join(', ')} WHERE id = ? AND status IN (${placeholders})`
      )
      .run(...params);

    return Number(res.changes) === 1;
  }

  getLastMutationAt(featureName: string): number | null {
    const row = this.db
      .prepare(
        `SELECT MAX(last_mutation_at) as ts FROM rollouts WHERE feature_name = ?`
      )
      .get(featureName) as { ts: number | null } | undefined;
    return row?.ts ?? null;
  }

  insertIncident(input: {
    rolloutId: number | null;
    envKey: string;
    featureName: string;
    triggerType: string;
    rollbackStatus: string;
    summary: string;
    stats: unknown;
    beforePercent: number;
    afterPercent: number;
  }): IncidentRecord {
    const now = Date.now();
    const res = this.db
      .prepare(
        `
        INSERT INTO incidents
          (rollout_id, env_key, feature_name, trigger_type, rollback_status, summary, stats_json, before_percent, after_percent, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      )
      .run(
        input.rolloutId,
        input.envKey,
        input.featureName,
        input.triggerType,
        input.rollbackStatus,
        input.summary,
        JSON.stringify(input.stats),
        input.beforePercent,
        input.afterPercent,
        now
      );

    return this.db
      .prepare(`SELECT * FROM incidents WHERE id = ?`)
      .get(Number(res.lastInsertRowid)) as unknown as IncidentRecord;
  }

  listIncidents(limit = 30): IncidentRecord[] {
    return this.db
      .prepare(`SELECT * FROM incidents ORDER BY id DESC LIMIT ?`)
      .all(limit) as unknown as IncidentRecord[];
  }

  insertAuditEvent(input: {
    flagsmithCreatedAt: string;
    logText: string;
    actorLabel: string;
    authorEmail: string | null;
    environmentName: string | null;
    featureName: string | null;
    relatedObjectType: string;
    rawJson: string;
  }): AuditEventRecord {
    const now = Date.now();
    const res = this.db
      .prepare(
        `
        INSERT INTO audit_events
          (flagsmith_created_at, log_text, actor_label, author_email, environment_name, feature_name, related_object_type, raw_json, received_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      )
      .run(
        input.flagsmithCreatedAt,
        input.logText,
        input.actorLabel,
        input.authorEmail,
        input.environmentName,
        input.featureName,
        input.relatedObjectType,
        input.rawJson,
        now
      );
    return this.db
      .prepare(`SELECT * FROM audit_events WHERE id = ?`)
      .get(Number(res.lastInsertRowid)) as unknown as AuditEventRecord;
  }

  listAuditEvents(sinceMs = 0, limit = 50): AuditEventRecord[] {
    return this.db
      .prepare(`SELECT * FROM audit_events WHERE received_at >= ? ORDER BY id DESC LIMIT ?`)
      .all(sinceMs, limit) as unknown as AuditEventRecord[];
  }
}
