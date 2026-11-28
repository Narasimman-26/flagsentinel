import { describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../apps/server/src/db/schema.js';
import { SentinelRepository } from '../apps/server/src/db/repository.js';
import { GuardLoopService } from '../apps/server/src/engine/guard-loop.js';
import type { FlagsmithManagementClient } from '../apps/server/src/flagsmith/management-client.js';

function createFakeFlagsmith(shouldFail = false) {
  return {
    setCanaryPercentage: vi.fn(async ({ canaryPercent }: { canaryPercent: number }) => {
      if (shouldFail) throw new Error('Flagsmith 503');
      return {
        id: 10,
        feature: 1,
        enabled: true,
        feature_state_value: 'control',
        multivariate_feature_state_values: [
          { id: 1, multivariate_feature_option: 2, percentage_allocation: canaryPercent },
        ],
      };
    }),
    sendFeatureHealthEvent: vi.fn(async () => true),
  } as unknown as FlagsmithManagementClient;
}

describe('GuardLoopService', () => {
  it('promotes only when current stage samples and hold time are met (no stage spillover)', async () => {
    const db = openDatabase(':memory:');
    const repo = new SentinelRepository(db);
    const flagsmith = createFakeFlagsmith();
    const invalidated: string[] = [];

    const rollout = repo.createRollout({
      envKey: 'env_1',
      featureName: 'smart_discount_v2',
      featureId: 1,
      featureStateId: 10,
      canaryOptionId: 2,
      stages: [10, 25, 50, 100],
      holdSeconds: 15,
    });

    const stage1Start = rollout.stage_started_at;
    const events = [
      ...Array.from({ length: 25 }, (_, i) => ({
        envKey: 'env_1',
        featureName: 'smart_discount_v2',
        cohort: 'control' as const,
        identityId: `c_${i}`,
        statusCode: 200,
        isError: false,
        latencyMs: 25,
        createdAt: stage1Start + 1000,
      })),
      ...Array.from({ length: 22 }, (_, i) => ({
        envKey: 'env_1',
        featureName: 'smart_discount_v2',
        cohort: 'canary' as const,
        identityId: `k_${i}`,
        statusCode: 200,
        isError: false,
        latencyMs: 28,
        createdAt: stage1Start + 1000,
      })),
    ];
    repo.insertTelemetryBatch(events);

    const loop = new GuardLoopService({
      repo,
      flagsmith,
      listeners: { onInvalidate: (f) => invalidated.push(f) },
    });

    // Not elapsed yet -> stays at 10%
    await loop.tickOnce(stage1Start + 5_000);
    expect(repo.getRolloutById(rollout.id)?.current_percent).toBe(10);

    // Elapsed 16s -> promotes to 25%
    await loop.tickOnce(stage1Start + 16_000);
    const promoted = repo.getRolloutById(rollout.id)!;
    expect(promoted.current_percent).toBe(25);
    expect(invalidated).toEqual(['smart_discount_v2']);

    // Immediately 16s later with NO new samples in stage 2 -> must NOT use stage 1 samples to jump to 50%
    await loop.tickOnce(promoted.stage_started_at + 16_000);
    expect(repo.getRolloutById(rollout.id)?.current_percent).toBe(25);
  });

  it('triggers immediate 1-tick fast-fail rollback and locks cooldown', async () => {
    const db = openDatabase(':memory:');
    const repo = new SentinelRepository(db);
    const flagsmith = createFakeFlagsmith();

    const rollout = repo.createRollout({
      envKey: 'env_1',
      featureName: 'smart_discount_v2',
      featureId: 1,
      featureStateId: 10,
      canaryOptionId: 2,
      stages: [10, 25, 50, 100],
      holdSeconds: 15,
    });

    const now = rollout.stage_started_at + 2000;
    repo.insertTelemetryBatch([
      ...Array.from({ length: 40 }, (_, i) => ({
        envKey: 'env_1',
        featureName: 'smart_discount_v2',
        cohort: 'control' as const,
        identityId: `c_${i}`,
        statusCode: 200,
        isError: false,
        latencyMs: 20,
        createdAt: now,
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        envKey: 'env_1',
        featureName: 'smart_discount_v2',
        cohort: 'canary' as const,
        identityId: `k_${i}`,
        statusCode: i < 8 ? 500 : 200,
        isError: i < 8,
        latencyMs: 20,
        createdAt: now,
      })),
    ]);

    const loop = new GuardLoopService({ repo, flagsmith });
    await loop.tickOnce(now + 500);

    const updated = repo.getRolloutById(rollout.id)!;
    expect(updated.status).toBe('ROLLED_BACK_COOLDOWN');
    expect(updated.current_percent).toBe(0);
    expect(repo.listIncidents()).toHaveLength(1);
    expect(repo.listIncidents()[0]?.trigger_type).toBe('FAST_FAIL');
  });

  it('requires 2 consecutive Z-test breach ticks before rolling back and prevents concurrent duplicate rollbacks', async () => {
    const db = openDatabase(':memory:');
    const repo = new SentinelRepository(db);
    const flagsmith = createFakeFlagsmith();

    const rollout = repo.createRollout({
      envKey: 'env_1',
      featureName: 'smart_discount_v2',
      featureId: 1,
      featureStateId: 10,
      canaryOptionId: 2,
      stages: [10, 25, 50, 100],
      holdSeconds: 15,
    });

    const now = rollout.stage_started_at + 2000;
    repo.insertTelemetryBatch([
      ...Array.from({ length: 150 }, (_, i) => ({
        envKey: 'env_1',
        featureName: 'smart_discount_v2',
        cohort: 'control' as const,
        identityId: `c_${i}`,
        statusCode: i === 0 ? 500 : 200,
        isError: i === 0,
        latencyMs: 20,
        createdAt: now,
      })),
      ...Array.from({ length: 30 }, (_, i) => ({
        envKey: 'env_1',
        featureName: 'smart_discount_v2',
        cohort: 'canary' as const,
        identityId: `k_${i}`,
        statusCode: i < 5 ? 500 : 200,
        isError: i < 5,
        latencyMs: 20,
        createdAt: now,
      })),
    ]);

    const loop = new GuardLoopService({ repo, flagsmith });

    // Tick 1: warning only
    await loop.tickOnce(now + 1000);
    expect(repo.getRolloutById(rollout.id)?.status).toBe('RUNNING');
    expect(repo.getRolloutById(rollout.id)?.consecutive_breach_ticks).toBe(1);

    // Concurrent Tick 2 + Manual rollback race -> only 1 revert executes
    await Promise.all([
      loop.tickOnce(now + 3000),
      loop.executeRollback(rollout, 'MANUAL', 'Operator abort'),
    ]);

    expect(repo.getRolloutById(rollout.id)?.status).toBe('ROLLED_BACK_COOLDOWN');
    expect((flagsmith.setCanaryPercentage as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
    expect(repo.listIncidents()).toHaveLength(1);
  });

  it('suppresses rollback during global infrastructure outage (Flag Not Guilty)', async () => {
    const db = openDatabase(':memory:');
    const repo = new SentinelRepository(db);
    const flagsmith = createFakeFlagsmith();

    const rollout = repo.createRollout({
      envKey: 'env_1',
      featureName: 'smart_discount_v2',
      featureId: 1,
      featureStateId: 10,
      canaryOptionId: 2,
      stages: [10, 25, 50, 100],
      holdSeconds: 15,
    });

    const now = rollout.stage_started_at + 2000;
    repo.insertTelemetryBatch([
      ...Array.from({ length: 50 }, (_, i) => ({
        envKey: 'env_1',
        featureName: 'smart_discount_v2',
        cohort: 'control' as const,
        identityId: `c_${i}`,
        statusCode: i < 20 ? 500 : 200,
        isError: i < 20,
        latencyMs: 20,
        createdAt: now,
      })),
      ...Array.from({ length: 30 }, (_, i) => ({
        envKey: 'env_1',
        featureName: 'smart_discount_v2',
        cohort: 'canary' as const,
        identityId: `k_${i}`,
        statusCode: i < 13 ? 500 : 200,
        isError: i < 13,
        latencyMs: 20,
        createdAt: now,
      })),
    ]);

    const loop = new GuardLoopService({ repo, flagsmith });
    await loop.tickOnce(now + 1000);

    const updated = repo.getRolloutById(rollout.id)!;
    expect(updated.status).toBe('RUNNING');
    expect(updated.last_verdict).toBe('INFRA_FAULT_SUPPRESSED');
    expect(repo.listIncidents()).toHaveLength(0);
  });

  it('transitions from 100% stage to PROMOTED even with zero control samples', async () => {
    const db = openDatabase(':memory:');
    const repo = new SentinelRepository(db);
    const flagsmith = createFakeFlagsmith();

    const rollout = repo.createRollout({
      envKey: 'env_1',
      featureName: 'smart_discount_v2',
      featureId: 1,
      featureStateId: 10,
      canaryOptionId: 2,
      stages: [100],
      holdSeconds: 15,
    });

    const stageStart = rollout.stage_started_at;
    repo.insertTelemetryBatch(
      Array.from({ length: 25 }, (_, i) => ({
        envKey: 'env_1',
        featureName: 'smart_discount_v2',
        cohort: 'canary' as const,
        identityId: `k_${i}`,
        statusCode: 200,
        isError: false,
        latencyMs: 20,
        createdAt: stageStart + 1000,
      }))
    );

    const loop = new GuardLoopService({ repo, flagsmith });
    await loop.tickOnce(stageStart + 16_000);

    const promoted = repo.getRolloutById(rollout.id)!;
    expect(promoted.status).toBe('PROMOTED');
    expect(promoted.last_verdict).toBe('PROMOTED_100');
  });

  it('rolls back 100% stage when canary has 60% errors instead of promoting', async () => {
    const db = openDatabase(':memory:');
    const repo = new SentinelRepository(db);
    const flagsmith = createFakeFlagsmith();

    const rollout = repo.createRollout({
      envKey: 'env_1',
      featureName: 'smart_discount_v2',
      featureId: 1,
      featureStateId: 10,
      canaryOptionId: 2,
      stages: [100],
      holdSeconds: 15,
    });

    const stageStart = rollout.stage_started_at;
    repo.insertTelemetryBatch(
      Array.from({ length: 25 }, (_, i) => ({
        envKey: 'env_1',
        featureName: 'smart_discount_v2',
        cohort: 'canary' as const,
        identityId: `k_${i}`,
        statusCode: i < 15 ? 500 : 200, // 15/25 = 60% errors
        isError: i < 15,
        latencyMs: 120,
        createdAt: stageStart + 1000,
      }))
    );

    const loop = new GuardLoopService({ repo, flagsmith });
    await loop.tickOnce(stageStart + 16_000);

    const updated = repo.getRolloutById(rollout.id)!;
    expect(updated.status).toBe('ROLLED_BACK_COOLDOWN');
    expect(updated.current_percent).toBe(0);
    expect(repo.listIncidents()).toHaveLength(1);
  });
});
