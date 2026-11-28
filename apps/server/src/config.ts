import { config as loadDotenv } from 'dotenv';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

// Load workspace root .env if present
const rootEnv = resolve(process.cwd(), '../../.env');
const localEnv = resolve(process.cwd(), '.env');
if (existsSync(rootEnv)) loadDotenv({ path: rootEnv });
else if (existsSync(localEnv)) loadDotenv({ path: localEnv });

const envSchema = z.object({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().positive().default(4000),
  SQLITE_PATH: z.string().default('./flagsentinel.db'),
  FLAGSMITH_URL: z.string().url().default('http://localhost:8000'),
  FLAGSMITH_API_URL: z.string().url().default('http://localhost:8000/api/v1/'),
  FLAGSMITH_ADMIN_TOKEN: z.string().default(''),
  FLAGSMITH_SERVER_SDK_KEY: z.string().default(''),
  FLAGSMITH_PROJECT_ID: z.string().default(''),
  FLAGSMITH_ENV_KEY: z.string().default(''),
  FLAGSMITH_ENV_NAME: z.string().default('Production'),
  FLAGSMITH_FEATURE_NAME: z.string().default('smart_discount_v2'),
  FLAGSMITH_WEBHOOK_SECRET: z.string().default(''),
  FLAGSMITH_ACTOR_EMAIL: z.string().default(''),
  FLAGSMITH_FEATURE_HEALTH_WEBHOOK_URL: z.string().default(''),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(overrides: Partial<Record<string, string>> = {}): AppConfig {
  const merged = { ...process.env, ...overrides };
  return envSchema.parse(merged);
}
