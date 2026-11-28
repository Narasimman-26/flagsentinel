import { describe, expect, it } from 'vitest';
import { evaluateCohortHealth } from '../apps/server/src/engine/statistics.js';

describe('evaluateCohortHealth', () => {
  it('waits when sample floor is not met and errors are below fast-fail', () => {
    const verdict = evaluateCohortHealth(
      { total: 180, errors: 0 },
      { total: 19, errors: 1 }
    );
    expect(verdict.kind).toBe('WAIT_SAMPLES');
  });

  it('does NOT trigger Z-test rollback on a single noisy error at 0% baseline', () => {
    const verdict = evaluateCohortHealth(
      { total: 180, errors: 0 },
      { total: 20, errors: 1 }
    );
    expect(verdict.kind).toBe('HEALTHY');
  });

  it('triggers immediate fast-fail when canary crashes heavily', () => {
    const verdict = evaluateCohortHealth(
      { total: 50, errors: 0 },
      { total: 10, errors: 8 }
    );
    expect(verdict.kind).toBe('ROLLBACK_FAST_FAIL');
  });

  it('suppresses rollback as Flag Not Guilty during shared global outage', () => {
    const verdict = evaluateCohortHealth(
      { total: 60, errors: 24 },
      { total: 40, errors: 17 }
    );
    expect(verdict.kind).toBe('INFRA_FAULT_SUPPRESSED');
  });

  it('flags Z-test breach when canary regression is statistically significant', () => {
    const verdict = evaluateCohortHealth(
      { total: 180, errors: 1 },
      { total: 30, errors: 5 }
    );
    expect(verdict.kind).toBe('BREACH_ZTEST');
    expect(verdict.zScore).toBeGreaterThanOrEqual(2.3263);
  });

  it('handles zero errors cleanly without NaN', () => {
    const verdict = evaluateCohortHealth(
      { total: 100, errors: 0 },
      { total: 40, errors: 0 }
    );
    expect(verdict.kind).toBe('HEALTHY');
    expect(Number.isFinite(verdict.zScore)).toBe(true);
  });

  it('does NOT trigger fast-fail on small canary sample during global outage (~35% both)', () => {
    const verdict = evaluateCohortHealth(
      { total: 160, errors: 56 },
      { total: 8, errors: 5 }
    );
    expect(verdict.kind).not.toBe('ROLLBACK_FAST_FAIL');
  });

  it('still triggers fast-fail for canary 8/10 vs control 0/180', () => {
    const verdict = evaluateCohortHealth(
      { total: 180, errors: 0 },
      { total: 10, errors: 8 }
    );
    expect(verdict.kind).toBe('ROLLBACK_FAST_FAIL');
  });

  it('still triggers fast-fail for canary 5/8 vs control 0/160', () => {
    const verdict = evaluateCohortHealth(
      { total: 160, errors: 0 },
      { total: 8, errors: 5 }
    );
    expect(verdict.kind).toBe('ROLLBACK_FAST_FAIL');
  });

  it('suppresses rollback under shared 35% global outage despite binomial variance (45.8% vs 31.7%)', () => {
    const verdict = evaluateCohortHealth(
      { total: 240, errors: 76 },
      { total: 48, errors: 22 }
    );
    expect(verdict.kind).toBe('INFRA_FAULT_SUPPRESSED');
  });
});
