import { DatabaseSync } from 'node:sqlite';

export function openDatabase(sqlitePath: string): DatabaseSync {
  const db = new DatabaseSync(sqlitePath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS rollouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      env_key TEXT NOT NULL,
      feature_name TEXT NOT NULL,
      feature_id INTEGER NOT NULL,
      feature_state_id INTEGER NOT NULL,
      canary_option_id INTEGER NOT NULL,
      stages_json TEXT NOT NULL,
      current_stage_index INTEGER NOT NULL DEFAULT 0,
      current_percent INTEGER NOT NULL DEFAULT 10,
      hold_seconds INTEGER NOT NULL DEFAULT 15,
      status TEXT NOT NULL,
      consecutive_breach_ticks INTEGER NOT NULL DEFAULT 0,
      last_verdict TEXT NOT NULL DEFAULT 'IDLE',
      version INTEGER NOT NULL DEFAULT 1,
      last_mutation_at INTEGER,
      stage_started_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_rollouts_active_unique
      ON rollouts(env_key, feature_name)
      WHERE status IN ('RUNNING', 'PAUSED', 'ROLLING_BACK', 'ROLLBACK_FAILED', 'ROLLED_BACK_COOLDOWN');

    CREATE TABLE IF NOT EXISTS telemetry_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rollout_id INTEGER,
      env_key TEXT NOT NULL,
      feature_name TEXT NOT NULL,
      cohort TEXT NOT NULL,
      identity_id TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      is_error INTEGER NOT NULL,
      latency_ms REAL NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_telemetry_feature_time
      ON telemetry_events(feature_name, created_at);

    CREATE TABLE IF NOT EXISTS incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rollout_id INTEGER REFERENCES rollouts(id),
      env_key TEXT NOT NULL,
      feature_name TEXT NOT NULL,
      trigger_type TEXT NOT NULL,
      rollback_status TEXT NOT NULL,
      summary TEXT NOT NULL,
      stats_json TEXT NOT NULL,
      before_percent INTEGER NOT NULL,
      after_percent INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      flagsmith_created_at TEXT NOT NULL,
      log_text TEXT NOT NULL,
      actor_label TEXT NOT NULL,
      author_email TEXT,
      environment_name TEXT,
      feature_name TEXT,
      related_object_type TEXT NOT NULL,
      raw_json TEXT NOT NULL,
      received_at INTEGER NOT NULL
    );
  `);
  return db;
}
