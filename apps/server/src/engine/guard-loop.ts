import {
  DEFAULT_GUARD_THRESHOLDS,
  evaluateCohortHealth,
  type GuardThresholds,
  type GuardVerdict,
} from './statistics.js';
import type { RolloutRecord, SentinelRepository } from '../db/repository.js';
import type { FlagsmithManagementClient } from '../flagsmith/management-client.js';

export interface GuardEventListener {
  onInvalidate?: (featureName: string, reason: string) => void;
  onUpdate?: () => void;
}

export interface GuardLoopOptions {
  repo: SentinelRepository;
  flagsmith: FlagsmithManagementClient;
  thresholds?: GuardThresholds;
  featureHealthWebhookUrl?: string;
  envName?: string;
  tickIntervalMs?: number;
  listeners?: GuardEventListener;
}

export class GuardLoopService {
  private readonly repo: SentinelRepository;
  private readonly flagsmith: FlagsmithManagementClient;
  private readonly thresholds: GuardThresholds;
  private readonly featureHealthWebhookUrl: string;
  private readonly envName: string;
  private readonly tickIntervalMs: number;
  private readonly listeners: GuardEventListener;
  private readonly locks = new Map<string, Promise<void>>();
  private running = false;
  private timer?: NodeJS.Timeout;

  constructor(opts: GuardLoopOptions) {
    this.repo = opts.repo;
    this.flagsmith = opts.flagsmith;
    this.thresholds = opts.thresholds ?? DEFAULT_GUARD_THRESHOLDS;
    this.featureHealthWebhookUrl = opts.featureHealthWebhookUrl ?? '';
    this.envName = opts.envName ?? 'Production';
    this.tickIntervalMs = opts.tickIntervalMs ?? 2000;
    this.listeners = opts.listeners ?? {};
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      while (this.running) {
        try {
          await this.tickOnce();
        } catch {
          // Keep loop alive across transient errors
        }
        if (!this.running) break;
        await new Promise((r) => {
          this.timer = setTimeout(r, this.tickIntervalMs);
          this.timer.unref();
        });
      }
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }

  /**
   * Serializes mutations on a given (envKey, featureName) so HTTP routes and guard ticks
   * never interleave read-modify-write transitions.
   */
  async withFeatureLock<T>(envKey: string, featureName: string, fn: () => Promise<T>): Promise<T> {
    const key = `${envKey}:${featureName}`;
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    this.locks.set(key, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async tickOnce(nowMs = Date.now()): Promise<void> {
    this.repo.pruneOldTelemetry(nowMs - 15 * 60 * 1000);
    const active = this.repo.listRunningOrRecoveringRollouts();

    for (const rollout of active) {
      await this.withFeatureLock(rollout.env_key, rollout.feature_name, async () => {
        const fresh = this.repo.getRolloutById(rollout.id);
        if (!fresh) return;

        if (fresh.status === 'ROLLBACK_FAILED') {
          await this.executeRollback(fresh, 'RETRY_ROLLBACK', 'Retrying Flagsmith rollback');
          return;
        }
        if (fresh.status !== 'RUNNING') return;

        await this.evaluateRunningRollout(fresh, nowMs);
      });
    }
  }

  private async evaluateRunningRollout(rollout: RolloutRecord, nowMs: number): Promise<void> {
    // At 100% split, Control receives 0% of new traffic; validate Canary health directly before marking PROMOTED
    if (rollout.current_percent >= 100) {
      const stageWindow = this.repo.queryCohortMetrics(rollout.feature_name, rollout.stage_started_at);
      const canaryTotal = stageWindow.canary.total;
      const canaryRate = canaryTotal > 0 ? stageWindow.canary.errors / canaryTotal : 0;

      if (canaryTotal >= this.thresholds.fastFailMinSamples && canaryRate >= this.thresholds.fastFailErrorRate) {
        await this.executeRollback(
          rollout,
          'FAST_FAIL',
          `100% stage failure: canary ${(canaryRate * 100).toFixed(1)}% (${stageWindow.canary.errors}/${canaryTotal} errors)`
        );
        return;
      }

      const stageElapsedMs = nowMs - rollout.stage_started_at;
      if (
        canaryTotal >= this.thresholds.minSampleSize &&
        stageElapsedMs >= rollout.hold_seconds * 1000 &&
        canaryRate < this.thresholds.globalOutageMinRate
      ) {
        this.repo.atomicTransition(rollout.id, ['RUNNING'], {
          status: 'PROMOTED',
          last_verdict: 'PROMOTED_100',
        });
        if (this.featureHealthWebhookUrl) {
          void this.flagsmith.sendFeatureHealthEvent(this.featureHealthWebhookUrl, {
            environment: this.envName,
            feature: rollout.feature_name,
            status: 'healthy',
            reason: {
              text_blocks: [{ title: 'Guarded Rollout Completed', text: 'All stages promoted safely to 100%.' }],
            },
          });
        }
        this.listeners.onUpdate?.();
        return;
      }

      this.repo.atomicTransition(rollout.id, ['RUNNING'], {
        consecutive_breach_ticks: 0,
        last_verdict: canaryTotal >= this.thresholds.minSampleSize ? 'HEALTHY' : 'WAIT_SAMPLES',
      });
      this.listeners.onUpdate?.();
      return;
    }

    // Rollback safety watches up to 60s, clamped to this rollout's start so prior rollouts never poison a new one
    const rollbackSinceMs = Math.max(nowMs - 60_000, rollout.created_at);
    const rollbackWindow = this.repo.queryCohortMetrics(rollout.feature_name, rollbackSinceMs);
    const verdict = evaluateCohortHealth(
      rollbackWindow.control,
      rollbackWindow.canary,
      this.thresholds
    );

    if (verdict.kind === 'ROLLBACK_FAST_FAIL') {
      await this.executeRollback(rollout, 'FAST_FAIL', verdict.reason, verdict);
      return;
    }

    if (verdict.kind === 'BREACH_ZTEST') {
      const nextBreach = rollout.consecutive_breach_ticks + 1;
      if (nextBreach >= 2) {
        await this.executeRollback(rollout, 'STATISTICAL_ZTEST', verdict.reason, verdict);
      } else {
        this.repo.atomicTransition(rollout.id, ['RUNNING'], {
          consecutive_breach_ticks: nextBreach,
          last_verdict: 'BREACH_WARNING_1_OF_2',
        });
        this.listeners.onUpdate?.();
      }
      return;
    }

    // Healthy, Wait, or Infra Fault Suppressed -> reset Z-test breach counter
    if (verdict.kind === 'INFRA_FAULT_SUPPRESSED') {
      this.repo.atomicTransition(rollout.id, ['RUNNING'], {
        consecutive_breach_ticks: 0,
        last_verdict: 'INFRA_FAULT_SUPPRESSED',
      });
      this.listeners.onUpdate?.();
      return;
    }

    this.repo.atomicTransition(rollout.id, ['RUNNING'], {
      consecutive_breach_ticks: 0,
      last_verdict: verdict.kind,
    });

    if (verdict.kind !== 'HEALTHY') {
      this.listeners.onUpdate?.();
      return;
    }

    // Promotion check uses strictly samples collected in the current stage
    const stageWindow = this.repo.queryCohortMetrics(rollout.feature_name, rollout.stage_started_at);
    const stageElapsedMs = nowMs - rollout.stage_started_at;
    const readyToPromote =
      stageWindow.control.total >= this.thresholds.minSampleSize &&
      stageWindow.canary.total >= this.thresholds.minSampleSize &&
      stageElapsedMs >= rollout.hold_seconds * 1000;

    if (!readyToPromote) {
      this.listeners.onUpdate?.();
      return;
    }

    const stages = JSON.parse(rollout.stages_json) as number[];
    const nextIdx = rollout.current_stage_index + 1;

    if (nextIdx >= stages.length) {
      this.repo.atomicTransition(rollout.id, ['RUNNING'], {
        status: 'PROMOTED',
        last_verdict: 'PROMOTED_100',
      });
      if (this.featureHealthWebhookUrl) {
        void this.flagsmith.sendFeatureHealthEvent(this.featureHealthWebhookUrl, {
          environment: this.envName,
          feature: rollout.feature_name,
          status: 'healthy',
          reason: {
            text_blocks: [{ title: 'Guarded Rollout Completed', text: 'All stages promoted safely to 100%.' }],
          },
        });
      }
      this.listeners.onUpdate?.();
      return;
    }

    const nextPercent = stages[nextIdx]!;
    await this.flagsmith.setCanaryPercentage({
      envKey: rollout.env_key,
      featureStateId: rollout.feature_state_id,
      canaryOptionId: rollout.canary_option_id,
      canaryPercent: nextPercent,
    });

    this.repo.atomicTransition(rollout.id, ['RUNNING'], {
      current_stage_index: nextIdx,
      current_percent: nextPercent,
      consecutive_breach_ticks: 0,
      stage_started_at: nowMs,
      last_mutation_at: nowMs,
      last_verdict: `PROMOTED_TO_${nextPercent}`,
    });

    this.listeners.onInvalidate?.(rollout.feature_name, `Promoted to ${nextPercent}%`);
    this.listeners.onUpdate?.();
  }

  async executeRollback(
    rollout: RolloutRecord,
    triggerType: string,
    summary: string,
    verdict?: GuardVerdict
  ): Promise<boolean> {
    const claimed = this.repo.atomicTransition(
      rollout.id,
      ['RUNNING', 'PAUSED', 'ROLLBACK_FAILED'],
      { status: 'ROLLING_BACK' }
    );
    if (!claimed) return false;

    const nowMs = Date.now();
    try {
      await this.flagsmith.setCanaryPercentage({
        envKey: rollout.env_key,
        featureStateId: rollout.feature_state_id,
        canaryOptionId: rollout.canary_option_id,
        canaryPercent: 0,
      });

      this.repo.atomicTransition(rollout.id, ['ROLLING_BACK'], {
        status: 'ROLLED_BACK_COOLDOWN',
        current_percent: 0,
        consecutive_breach_ticks: 0,
        last_mutation_at: nowMs,
        last_verdict: triggerType,
      });

      if (triggerType !== 'RETRY_ROLLBACK') {
        this.repo.insertIncident({
          rolloutId: rollout.id,
          envKey: rollout.env_key,
          featureName: rollout.feature_name,
          triggerType,
          rollbackStatus: 'REVERTED',
          summary,
          stats: verdict ?? {},
          beforePercent: rollout.current_percent,
          afterPercent: 0,
        });
      }

      this.listeners.onInvalidate?.(rollout.feature_name, summary);
      this.listeners.onUpdate?.();

      if (this.featureHealthWebhookUrl) {
        void this.flagsmith.sendFeatureHealthEvent(this.featureHealthWebhookUrl, {
          environment: this.envName,
          feature: rollout.feature_name,
          status: 'unhealthy',
          reason: {
            text_blocks: [{ title: `FlagSentinel Auto-Rollback (${triggerType})`, text: summary }],
          },
        });
      }
      return true;
    } catch (err) {
      this.repo.atomicTransition(rollout.id, ['ROLLING_BACK'], {
        status: 'ROLLBACK_FAILED',
        last_verdict: `ROLLBACK_FAILED: ${err instanceof Error ? err.message : String(err)}`,
      });
      if (triggerType !== 'RETRY_ROLLBACK') {
        this.repo.insertIncident({
          rolloutId: rollout.id,
          envKey: rollout.env_key,
          featureName: rollout.feature_name,
          triggerType,
          rollbackStatus: 'FAILED',
          summary: `${summary} (Flagsmith API revert failed — retrying)`,
          stats: verdict ?? {},
          beforePercent: rollout.current_percent,
          afterPercent: rollout.current_percent,
        });
      }
      this.listeners.onUpdate?.();
      return false;
    }
  }
}
