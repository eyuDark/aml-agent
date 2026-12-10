// Loads .env from the repo root (if present) as a side effect, then exposes typed config.
// Import this before reading any env-derived value.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ENV_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.env');
if (existsSync(ENV_PATH)) process.loadEnvFile(ENV_PATH); // Node 22; never overrides already-set vars

function csvSet(v: string | undefined): Set<string> {
  return new Set((v ?? '').split(',').map((s) => s.trim()).filter(Boolean));
}

export const env = {
  get PORT(): number {
    return Number(process.env.PORT) || 3000;
  },
  get DATABASE_URL(): string {
    return process.env.DATABASE_URL ?? '';
  },
  get CIRCLE_API_KEY(): string {
    return process.env.CIRCLE_API_KEY ?? '';
  },
  get CIRCLE_USDC_TOKEN_IDS(): Set<string> {
    return csvSet(process.env.CIRCLE_USDC_TOKEN_IDS);
  },
  get CIRCLE_ENVIRONMENT(): string {
    return process.env.CIRCLE_ENVIRONMENT || 'testnet';
  },
  get JOBS_SECRET(): string {
    return process.env.JOBS_SECRET ?? '';
  },
  get TELEGRAM_BOT_TOKEN(): string {
    return process.env.TELEGRAM_BOT_TOKEN ?? '';
  },
  get TELEGRAM_CHAT_ID(): string {
    return process.env.TELEGRAM_CHAT_ID ?? '';
  },
  get PUBLIC_BASE_URL(): string {
    return process.env.PUBLIC_BASE_URL ?? '';
  },
  /** '' (default) or 'local': run the hourly sweep + daily digest timers in-process (see index.ts). */
  get SCHEDULER(): string {
    return process.env.SCHEDULER ?? '';
  },
};
