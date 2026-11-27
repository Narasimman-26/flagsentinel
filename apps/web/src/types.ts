export interface CohortMetrics {
  total: number;
  errors: number;
}

export interface RolloutRecord {
  id: number;
  env_key: string;
  feature_name: string;
  stages_json: string;
  current_stage_index: number;
  current_percent: number;
  hold_seconds: number;
  status: string;
  consecutive_breach_ticks: number;
  last_verdict: string;
  stage_started_at: number;
  updated_at: number;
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
  feature_name: string;
  trigger_type: string;
  rollback_status: string;
  summary: string;
  before_percent: number;
  after_percent: number;
  created_at: number;
}

export interface AuditEventRecord {
  id: number;
  flagsmith_created_at: string;
  log_text: string;
  actor_label: string;
  feature_name: string | null;
  related_object_type: string;
  received_at: number;
}

export interface DemoCheckoutLog {
  ts: number;
  identityId: string;
  cohort: 'control' | 'canary';
  statusCode: number;
  latencyMs: number;
  outcome: string;
}

export interface SimulatorState {
  running: boolean;
  rps: number;
  canaryBugEnabled: boolean;
  globalOutageEnabled: boolean;
  sdkConnected: boolean;
  lastCacheRefreshAt: number | null;
  cacheRefreshCount: number;
}

export interface WindowCohortMetrics {
  control: CohortMetrics;
  canary: CohortMetrics;
}

export interface SentinelStatusResponse {
  configured: boolean;
  flagsmithReachable: boolean;
  flagsmithUrl: string;
  featureName: string;
  envName: string;
  liveFlagsmithPercent: number | null;
  rollout: RolloutRecord | null;
  windowMetrics: WindowCohortMetrics;
  stageMetrics: WindowCohortMetrics;
  series: TimeSeriesBucket[];
  incidents: IncidentRecord[];
  auditEvents: AuditEventRecord[];
  simulator: SimulatorState;
  recentLogs: DemoCheckoutLog[];
}
