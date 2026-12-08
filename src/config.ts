// Configuration comes only from environment variables. No secrets in the code.

export interface Config {
  publicUrl: URL; // z. B. https://briefkasten.example.org
  port: number;
  dbPath: string;
  retentionDays: number;
  maxMessageBytes: number;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  rateSendPerHour: number;
  rateCallsPerHour: number;
  deployWebhookSecret?: string;
  deployTriggerDir?: string;
  trustProxy: boolean;
  language: string; // en (default) | de
}

function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Environment variable ${name} is not a positive number`);
  return n;
}

export function loadConfig(env = process.env): Config {
  const url = env.PUBLIC_URL ?? 'http://localhost:3000';
  return {
    publicUrl: new URL(url.replace(/\/+$/, '')),
    port: num('PORT', 3000),
    dbPath: env.DB_PATH ?? './data/briefkasten.db',
    retentionDays: num('RETENTION_DAYS', 90),
    maxMessageBytes: num('MAX_MESSAGE_BYTES', 20 * 1024),
    accessTokenTtlSec: num('ACCESS_TOKEN_TTL_SEC', 3600),
    refreshTokenTtlSec: num('REFRESH_TOKEN_TTL_SEC', 60 * 24 * 3600),
    rateSendPerHour: num('RATE_SEND_PER_HOUR', 60),
    rateCallsPerHour: num('RATE_CALLS_PER_HOUR', 600),
    deployWebhookSecret: env.DEPLOY_WEBHOOK_SECRET || undefined,
    deployTriggerDir: env.DEPLOY_TRIGGER_DIR || undefined,
    trustProxy: env.TRUST_PROXY !== '0',
    language: (env.LANGUAGE ?? 'en').toLowerCase(),
  };
}
