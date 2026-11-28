export interface MultivariateStateValue {
  id?: number;
  multivariate_feature_option: number;
  percentage_allocation: number;
}

export interface FeatureStateInfo {
  id: number;
  feature: number;
  environment?: number;
  enabled: boolean;
  feature_state_value: string | number | boolean | null;
  multivariate_feature_state_values: MultivariateStateValue[];
}

export interface MultivariateOptionInfo {
  id: number;
  type: string;
  string_value: string | null;
  key: string | null;
  default_percentage_allocation: number;
}

export interface FeatureInfo {
  id: number;
  name: string;
  type: string;
  multivariate_options: MultivariateOptionInfo[];
}

export interface FeatureHealthWebhookPayload {
  environment?: string;
  feature: string;
  status: 'healthy' | 'unhealthy';
  reason?: {
    text_blocks?: Array<{ title?: string; text: string }>;
    url_blocks?: Array<{ title?: string; url: string }>;
  };
}

export class FlagsmithApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly url: string,
    public readonly body: string,
    method: string
  ) {
    super(`Flagsmith API ${method} ${url} failed (${status}): ${body}`);
    this.name = 'FlagsmithApiError';
  }
}

export class FlagsmithManagementClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly authScheme: 'Api-Key' | 'Token';

  constructor(opts: { apiUrl: string; token: string; authScheme?: 'Api-Key' | 'Token' }) {
    this.baseUrl = opts.apiUrl.endsWith('/') ? opts.apiUrl : `${opts.apiUrl}/`;
    this.token = opts.token;
    this.authScheme = opts.authScheme ?? 'Api-Key';
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `${this.authScheme} ${this.token}`,
    };
  }

  private async requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const url = path.startsWith('http') ? path : `${this.baseUrl}${path.replace(/^\/+/, '')}`;
    const maxAttempts = 3;
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const res = await fetch(url, {
          ...init,
          headers: { ...this.headers(), ...(init.headers as Record<string, string> | undefined) },
          signal: AbortSignal.timeout(5000),
        });

        if (res.ok) {
          if (res.status === 204) return undefined as T;
          return (await res.json()) as T;
        }

        const bodyText = await res.text().catch(() => '');
        const err = new FlagsmithApiError(res.status, url, bodyText, init.method ?? 'GET');
        if (res.status !== 429 && res.status >= 400 && res.status < 500) {
          throw err;
        }
        if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
          continue;
        }
        throw err;
      } catch (err) {
        lastError = err;
        if (err instanceof FlagsmithApiError && err.status !== 429 && err.status >= 400 && err.status < 500) {
          throw err;
        }
        if (attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
          continue;
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  async checkHealth(): Promise<boolean> {
    try {
      const healthUrl = new URL('/health', this.baseUrl).toString();
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(2500) });
      return res.ok;
    } catch {
      return false;
    }
  }

  async getProjectFeature(projectId: string, featureName: string): Promise<FeatureInfo | null> {
    const data = await this.requestJson<{ results?: FeatureInfo[] } | FeatureInfo[]>(
      `projects/${encodeURIComponent(projectId)}/features/?search=${encodeURIComponent(featureName)}`
    );
    const list = Array.isArray(data) ? data : (data.results ?? []);
    return list.find((f) => f.name.toLowerCase() === featureName.toLowerCase()) ?? null;
  }

  async getEnvironmentFeatureState(
    envKey: string,
    featureName: string
  ): Promise<FeatureStateInfo | null> {
    const data = await this.requestJson<{ results?: FeatureStateInfo[] } | FeatureStateInfo[]>(
      `environments/${encodeURIComponent(envKey)}/featurestates/?feature_name=${encodeURIComponent(featureName)}`
    );
    const list = Array.isArray(data) ? data : (data.results ?? []);
    return list[0] ?? null;
  }

  /**
   * Updates canary multivariate option percentage allocation while fetching fresh live child IDs
   * so DRF nested serialization never receives stale primary keys.
   */
  async setCanaryPercentage(opts: {
    envKey: string;
    featureStateId: number;
    canaryOptionId: number;
    canaryPercent: number;
  }): Promise<FeatureStateInfo> {
    const clamped = Math.max(0, Math.min(100, Math.round(opts.canaryPercent)));
    const live = await this.requestJson<FeatureStateInfo>(
      `environments/${encodeURIComponent(opts.envKey)}/featurestates/${opts.featureStateId}/`
    );

    const existingMv = live.multivariate_feature_state_values ?? [];
    let updatedMv: MultivariateStateValue[];

    if (existingMv.some((m) => m.multivariate_feature_option === opts.canaryOptionId)) {
      updatedMv = existingMv.map((m) =>
        m.multivariate_feature_option === opts.canaryOptionId
          ? { ...m, percentage_allocation: clamped }
          : m
      );
    } else {
      updatedMv = [
        ...existingMv,
        { multivariate_feature_option: opts.canaryOptionId, percentage_allocation: clamped },
      ];
    }

    return this.requestJson<FeatureStateInfo>(
      `environments/${encodeURIComponent(opts.envKey)}/featurestates/${opts.featureStateId}/`,
      {
        method: 'PUT',
        body: JSON.stringify({
          id: live.id,
          feature: live.feature,
          ...(live.environment !== undefined ? { environment: live.environment } : {}),
          enabled: true,
          feature_state_value: live.feature_state_value,
          multivariate_feature_state_values: updatedMv,
        }),
      }
    );
  }

  async sendFeatureHealthEvent(
    webhookUrl: string,
    payload: FeatureHealthWebhookPayload
  ): Promise<boolean> {
    if (!webhookUrl) return false;
    try {
      const normalizedPayload: FeatureHealthWebhookPayload = {
        ...payload,
        reason: {
          text_blocks: payload.reason?.text_blocks ?? [],
          url_blocks: payload.reason?.url_blocks ?? [
            { title: 'FlagSentinel Control Plane', url: 'http://localhost:4000' },
          ],
        },
      };
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(normalizedPayload),
        signal: AbortSignal.timeout(3000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}
