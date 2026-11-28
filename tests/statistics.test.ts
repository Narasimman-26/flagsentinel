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

  it('does NOT roll back under shared 35% global outage despite binomial variance (45.8% vs 31.7%)', () => {
    const verdict = evaluateCohortHealth(
      { total: 240, errors: 76 },
      { total: 48, errors: 22 }
    );
    expect(verdict.kind).not.toBe('ROLLBACK_FAST_FAIL');
    expect(verdict.kind).not.toBe('BREACH_ZTEST');
  });
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Monte Carlo guard stability (5000 trials each)', () => {
  it('keeps false rollback rate < 1% under 35% shared global outage across 10/25/50% stages (15s each, 20 RPS)', () => {
    const rand = mulberry32(20261128);
    const stages = [10, 25, 50];
    const trials = 5000;
    let falseRollbacks = 0;

    for (let t = 0; t < trials; t++) {
      let rolledBack = false;
      const history: Array<{ tick: number; cTot: number; cErr: number; kTot: number; kErr: number }> = [];
      let breachTicks = 0;
      let globalTick = 0;

      for (const pct of stages) {
        if (rolledBack) break;
        // 15s stage evaluated every 2s -> 7 ticks (40 requests per 2s tick at 20 RPS)
        for (let s = 0; s < 7; s++) {
          globalTick += 1;
          let cTot = 0;
          let cErr = 0;
          let kTot = 0;
          let kErr = 0;
          for (let r = 0; r < 40; r++) {
            const isCanary = rand() * 100 < pct;
            const isErr = rand() < 0.35;
            if (isCanary) {
              kTot += 1;
              if (isErr) kErr += 1;
            } else {
              cTot += 1;
              if (isErr) cErr += 1;
            }
          }
          history.push({ tick: globalTick, cTot, cErr, kTot, kErr });
          // 60s sliding window = last 30 ticks
          const winStart = globalTick - 30;
          let wcTot = 0;
          let wcErr = 0;
          let wkTot = 0;
          let wkErr = 0;
          for (let h = history.length - 1; h >= 0 && history[h]!.tick > winStart; h--) {
            wcTot += history[h]!.cTot;
            wcErr += history[h]!.cErr;
            wkTot += history[h]!.kTot;
            wkErr += history[h]!.kErr;
          }
          const v = evaluateCohortHealth({ total: wcTot, errors: wcErr }, { total: wkTot, errors: wkErr });
          if (v.kind === 'ROLLBACK_FAST_FAIL') {
            rolledBack = true;
            break;
          }
          if (v.kind === 'BREACH_ZTEST') {
            breachTicks += 1;
            if (breachTicks >= 2) {
              rolledBack = true;
              break;
            }
          } else {
            breachTicks = 0;
          }
        }
      }
      if (rolledBack) falseRollbacks += 1;
    }

    const rate = falseRollbacks / trials;
    console.log(`Monte Carlo 35% shared outage: ${falseRollbacks}/${trials} (${(rate * 100).toFixed(2)}%)`);
    expect(rate).toBeLessThan(0.01);
  });

  it('rolls back >= 95% of trials within 4 ticks when control=20% and canary=40% (60s window / 50% split)', () => {
    const rand = mulberry32(40402020);
    const trials = 5000;
    let rolledBackCount = 0;

    for (let t = 0; t < trials; t++) {
      // Steady-state 50% split with 20s prior window + 4 ticks (40 req/tick)
      let wcTot = 200;
      let wcErr = 0;
      let wkTot = 200;
      let wkErr = 0;
      for (let i = 0; i < 200; i++) {
        if (rand() < 0.2) wcErr += 1;
        if (rand() < 0.4) wkErr += 1;
      }
      let breachTicks = 0;
      let rolledBack = false;

      for (let tick = 0; tick < 4; tick++) {
        for (let r = 0; r < 40; r++) {
          if (rand() < 0.5) {
            wkTot += 1;
            if (rand() < 0.4) wkErr += 1;
          } else {
            wcTot += 1;
            if (rand() < 0.2) wcErr += 1;
          }
        }
        const v = evaluateCohortHealth({ total: wcTot, errors: wcErr }, { total: wkTot, errors: wkErr });
        if (v.kind === 'ROLLBACK_FAST_FAIL') {
          rolledBack = true;
          break;
        }
        if (v.kind === 'BREACH_ZTEST') {
          breachTicks += 1;
          if (breachTicks >= 2) {
            rolledBack = true;
            break;
          }
        } else {
          breachTicks = 0;
        }
      }
      if (rolledBack) rolledBackCount += 1;
    }

    const rate = rolledBackCount / trials;
    console.log(`Monte Carlo 20% vs 40% (within 4 ticks): ${rolledBackCount}/${trials} (${(rate * 100).toFixed(2)}%)`);
    expect(rate).toBeGreaterThanOrEqual(0.95);
  });

  it('rolls back 100% of trials within 3 ticks when control=0.3% and canary=65% at 50% split (20 RPS)', () => {
    const rand = mulberry32(650003);
    const trials = 5000;
    let rolledBackCount = 0;

    for (let t = 0; t < trials; t++) {
      let wcTot = 0;
      let wcErr = 0;
      let wkTot = 0;
      let wkErr = 0;
      let breachTicks = 0;
      let rolledBack = false;

      for (let tick = 0; tick < 3; tick++) {
        for (let r = 0; r < 40; r++) {
          const isCanary = rand() < 0.5;
          if (isCanary) {
            wkTot += 1;
            if (rand() < 0.65) wkErr += 1;
          } else {
            wcTot += 1;
            if (rand() < 0.003) wcErr += 1;
          }
        }
        const v = evaluateCohortHealth({ total: wcTot, errors: wcErr }, { total: wkTot, errors: wkErr });
        if (v.kind === 'ROLLBACK_FAST_FAIL') {
          rolledBack = true;
          break;
        }
        if (v.kind === 'BREACH_ZTEST') {
          breachTicks += 1;
          if (breachTicks >= 2) {
            rolledBack = true;
            break;
          }
        } else {
          breachTicks = 0;
        }
      }
      if (rolledBack) rolledBackCount += 1;
    }

    const rate = rolledBackCount / trials;
    console.log(`Monte Carlo 0.3% vs 65% (within 3 ticks): ${rolledBackCount}/${trials} (${(rate * 100).toFixed(2)}%)`);
    expect(rate).toBe(1);
  });
});
