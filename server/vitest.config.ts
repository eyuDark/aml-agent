import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // DB-heavy tests (full replays on in-memory Postgres) exceed the 5s default when the machine is
    // busy (e.g. dev server + Vite running), which showed up as spurious failures.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Tests must never reach live services: blank every credential before src/env.ts loads .env
    // (process.loadEnvFile does not override variables that already exist).
    env: {
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      GEMINI_API_KEY: '',
      CIRCLE_API_KEY: '',
      CIRCLE_ENTITY_SECRET: '',
      DILISENSE_API_KEY: '',
      DATABASE_URL: '',
    },
  },
});
