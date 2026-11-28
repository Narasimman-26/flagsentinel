import { Flagsmith, DefaultFlag } from '@flagsmith/nodejs';
import { FlagSentinelClient } from '@flagsentinel/sdk';
import type { AppConfig } from '../config.js';

export interface SimulatorState {
  running: boolean;
  rps: number;
  canaryBugEnabled: boolean;
  globalOutageEnabled: boolean;
  sdkConnected: boolean;
  lastCacheRefreshAt: number | null;
  cacheRefreshCount: number;
}

export interface DemoCheckoutLog {
  ts: number;
  identityId: string;
  cohort: 'control' | 'canary';
  statusCode: number;
  latencyMs: number;
  outcome: string;
}

const SHOPPER_POOL = Array.from({ length: 250 }, (_, i) => `shopper_${String(i + 1).padStart(3, '0')}`);

export class CartFlowDemoService {
  private flagsmith?: Flagsmith;
  private sentinel?: FlagSentinelClient;
  private loopTimer?: NodeJS.Timeout;
  private shopperCursor = 0;
  private readonly recentLogs: DemoCheckoutLog[] = [];
  private state: SimulatorState = {
    running: false,
    rps: 20,
    canaryBugEnabled: false,
    globalOutageEnabled: false,
    sdkConnected: false,
    lastCacheRefreshAt: null,
    cacheRefreshCount: 0,
  };

  constructor(private readonly config: AppConfig) {}

  init(): void {
    if (!this.config.FLAGSMITH_SERVER_SDK_KEY || !this.config.FLAGSMITH_ENV_KEY) {
      return;
    }

    this.flagsmith = new Flagsmith({
      environmentKey: this.config.FLAGSMITH_SERVER_SDK_KEY,
      apiUrl: this.config.FLAGSMITH_API_URL,
      enableLocalEvaluation: true,
      environmentRefreshIntervalSeconds: 60,
      defaultFlagHandler: () => new DefaultFlag('control', false),
    });

    this.sentinel = new FlagSentinelClient({
      sentinelUrl: `http://127.0.0.1:${this.config.PORT}`,
      envKey: this.config.FLAGSMITH_ENV_KEY,
      flushIntervalMs: 500,
      onCacheRefreshed: () => {
        this.state.lastCacheRefreshAt = Date.now();
        this.state.cacheRefreshCount += 1;
      },
    });

    this.sentinel.startRealtimeInvalidation(this.flagsmith);
    this.state.sdkConnected = true;
  }

  getState(): SimulatorState {
    return { ...this.state };
  }

  getRecentLogs(): DemoCheckoutLog[] {
    return [...this.recentLogs];
  }

  async triggerCacheRefresh(): Promise<void> {
    if (!this.flagsmith) return;
    await this.flagsmith.updateEnvironment();
    this.state.lastCacheRefreshAt = Date.now();
    this.state.cacheRefreshCount += 1;
  }

  updateSimulator(patch: Partial<Pick<SimulatorState, 'running' | 'rps' | 'canaryBugEnabled' | 'globalOutageEnabled'>>): SimulatorState {
    if (patch.rps !== undefined) {
      this.state.rps = Math.max(10, Math.min(40, Math.round(patch.rps)));
    }
    if (patch.canaryBugEnabled !== undefined) {
      this.state.canaryBugEnabled = patch.canaryBugEnabled;
    }
    if (patch.globalOutageEnabled !== undefined) {
      this.state.globalOutageEnabled = patch.globalOutageEnabled;
    }
    if (patch.running !== undefined) {
      this.state.running = patch.running;
      if (this.state.running) {
        this.startLoop();
      } else {
        this.stopLoop();
      }
    } else if (this.state.running) {
      // Restart timer to reflect updated RPS
      this.startLoop();
    }
    return this.getState();
  }

  private startLoop(): void {
    this.stopLoop();
    if (!this.flagsmith || !this.sentinel) return;
    const intervalMs = Math.max(25, Math.floor(1000 / this.state.rps));
    this.loopTimer = setInterval(() => {
      const id = SHOPPER_POOL[this.shopperCursor % SHOPPER_POOL.length]!;
      this.shopperCursor += 1;
      this.executeCheckout(id).catch(() => {});
    }, intervalMs);
    this.loopTimer.unref();
  }

  private stopLoop(): void {
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = undefined;
    }
  }

  async executeCheckout(identityId: string): Promise<DemoCheckoutLog> {
    if (!this.flagsmith || !this.sentinel) {
      throw new Error('Flagsmith SDK keys not configured in .env');
    }

    const start = performance.now();
    const flags = await this.flagsmith.getIdentityFlags(identityId);
    const evaluated = this.sentinel.evaluateAndTrack(
      flags,
      this.config.FLAGSMITH_FEATURE_NAME,
      identityId,
      'canary'
    );

    let statusCode = 200;
    let outcome = evaluated.cohort === 'canary' ? 'Smart Discount v2 applied' : 'Standard Checkout OK';

    if (this.state.globalOutageEnabled && Math.random() < 0.35) {
      statusCode = 503;
      outcome = 'Payment DB connection timeout (Global Outage)';
    } else if (evaluated.cohort === 'canary' && this.state.canaryBugEnabled && Math.random() < 0.65) {
      statusCode = 500;
      outcome = 'TypeError: Cannot read properties of null (promoTier)';
    } else if (Math.random() < 0.003) {
      // Realistic ~0.3% baseline transient noise
      statusCode = 502;
      outcome = 'Transient upstream retry failure';
    }

    const latencyMs = Math.round(
      statusCode >= 500
        ? 95 + Math.random() * 140
        : evaluated.cohort === 'canary' && this.state.canaryBugEnabled
          ? 65 + Math.random() * 60
          : 14 + Math.random() * 22
    );

    evaluated.recordOutcome(statusCode, latencyMs, statusCode >= 500);

    const logEntry: DemoCheckoutLog = {
      ts: Date.now(),
      identityId,
      cohort: evaluated.cohort,
      statusCode,
      latencyMs,
      outcome,
    };

    this.recentLogs.unshift(logEntry);
    if (this.recentLogs.length > 40) this.recentLogs.pop();

    // Ensure local metric timestamp aligns cleanly
    void start;
    return logEntry;
  }

  async close(): Promise<void> {
    this.stopLoop();
    await this.sentinel?.close();
    await this.flagsmith?.close();
  }
}
