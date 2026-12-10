// Express app. The Circle webhook needs the raw request bytes to verify the signature, so
// express.raw() is scoped to only that route; every other /api route gets express.json().
import express, { type Express } from 'express';
import type { KeyObject } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Db } from '../db/index.js';
import type { JobQueue } from '../pipeline/queue.js';
import { handleCircleWebhook } from '../ingest/circle.js';
import type { Notifier } from '../notify/telegram.js';
import { makeNotifier } from '../notify/telegram.js';
import { createAlertsRouter } from './alerts.js';
import { createPipelineRouter } from './pipeline.js';
import { createJobsRouter } from './jobs.js';
import { createNetworkRouter } from './network.js';
import { createRulesRouter } from './rules.js';
import type { ApiError } from './contract.js';
import { errMsg, logger } from '../lib/log.js';

const http = logger('http');
const webhookLog = logger('webhook');

// server/src/api/app.ts -> server/src/api -> server/src -> server -> <repo root>/web/dist
const WEB_DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'web', 'dist');

export interface AppDeps {
  db: Db;
  queue: JobQueue;
  circle: {
    getPublicKey: (keyId: string) => Promise<KeyObject>;
    usdcTokenIds: Set<string>;
    environment: string;
  };
  /** Defaults to makeNotifier(process.env, db) (real Telegram if configured, else a no-op). */
  notifier?: Notifier;
}

export function createApp(deps: AppDeps): Express {
  const app = express();

  // Request log: every write, and any failed read. Successful GETs are skipped — the UI polls every 10s.
  app.use((req, res, next) => {
    const started = Date.now();
    res.on('finish', () => {
      if (!req.path.startsWith('/api/') || req.path === '/api/health') return;
      if (req.method === 'GET' && res.statusCode < 400) return;
      const line = `${req.method} ${req.path} -> ${res.statusCode}`;
      const fields = { took: `${Date.now() - started}ms` };
      if (res.statusCode >= 500) http.error(line, fields);
      else if (res.statusCode >= 400) http.warn(line, fields);
      else http.info(line, fields);
    });
    next();
  });

  app.post('/api/webhooks/circle', express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
    try {
      const { status, body } = await handleCircleWebhook(
        {
          db: deps.db,
          queue: deps.queue,
          getPublicKey: deps.circle.getPublicKey,
          usdcTokenIds: deps.circle.usdcTokenIds,
          environment: deps.circle.environment,
        },
        req.body,
        req.headers as Record<string, string | string[] | undefined>,
      );
      const b = body as Record<string, unknown>;
      // Reason prefix only (e.g. "unknown customer for address") — no addresses or payload in logs.
      const outcome = b.ok ? 'processed' : b.duplicate ? 'duplicate (ignored)' : b.ignored ? `ignored: ${String(b.ignored).split(/[:0-9]/)[0]!.trim()}` : String(b.error ?? '');
      const fields = { status, type: (() => { try { return JSON.parse(req.body.toString('utf8')).notificationType; } catch { return undefined; } })() };
      if (status >= 400) webhookLog.warn(`circle ${outcome}`, fields);
      else webhookLog.info(`circle ${outcome}`, fields);
      res.status(status).json(body);
    } catch (err) {
      webhookLog.error('circle delivery failed (Circle will retry)', { error: errMsg(err) }); // server log only
      res.status(500).json({ error: 'internal error' }); // never leak internals
    }
  });

  app.use(express.json());

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.use(createAlertsRouter(deps.db, deps.queue));
  app.use(createPipelineRouter(deps.db, deps.queue));
  app.use(createJobsRouter(deps.db, deps.queue, deps.notifier ?? makeNotifier(process.env, deps.db)));
  app.use(createNetworkRouter(deps.db));
  app.use(createRulesRouter(deps.db));

  // Unmatched /api/* requests still get a JSON error, never an HTML 404 page.
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not found' } satisfies ApiError);
  });

  if (existsSync(WEB_DIST)) {
    app.use(express.static(WEB_DIST));
    app.get(/^(?!\/api).*/, (_req, res) => {
      res.sendFile(path.join(WEB_DIST, 'index.html'));
    });
  }

  // Safety net: never leak internals for anything thrown/rejected by a route above.
  app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    http.error(`${req.method} ${req.path} threw`, { error: errMsg(err) }); // server log only
    res.status(500).json({ error: 'internal error' } satisfies ApiError);
  });

  return app;
}
