import { describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { migrate, openPglite, type Db } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import type { JobQueue } from '../src/pipeline/queue.js';
import { InProcessQueue } from '../src/pipeline/in-process.js';
import { registerWorkers } from '../src/pipeline/workers/index.js';
import { replayTransactions } from '../src/ingest/replay.js';
import { generateDataset } from '../src/synthetic/generate.js';
import { evaluateAll } from '../src/rules/engine.js';
import { createApp } from '../src/api/app.js';

const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/circle');
// Fixtures store parsed bodies with Circle's real signature, which can't be re-verified (see
// HANDOFF.md §4) — sign the body ourselves with a locally generated key, as circle tests do.
const KEY_ID = '879dc113-5ca4-4ff7-a6b7-54652083fcf8';
// evaluateAll only computes the pure engine rules; potential_sanctions_match comes from the
// screen worker (DB/provider lookups) that registerWorkers also wires up by default.
const ENGINE_RULE_IDS = new Set(['structuring', 'velocity_spike', 'rapid_pass_through']);

async function freshDb(): Promise<Db> {
  const db = await openPglite();
  await migrate(db);
  return db;
}

describe('replay == evaluateAll (M4 key test)', () => {
  it('produces exactly the alert set evaluateAll computes, with matching alert_transactions, and is idempotent on replay', async () => {
    const db = await freshDb();
    await seedDatabase(db);
    const queue = new InProcessQueue(db, { baseDelayMs: 1 });
    registerWorkers(queue);

    const ds = generateDataset();
    await replayTransactions(db, queue, ds.transactions, { mode: 'instant' });
    await queue.drain();

    const expected = evaluateAll(ds.customers, ds.transactions);
    const expectedKeys = new Set(expected.map((a) => a.dedupeKey));

    const allAlertRows = await db.query<{ id: string; dedupe_key: string; rule_version_id: string }>(
      'SELECT id, dedupe_key, rule_version_id FROM alerts',
    );
    const alertRows = allAlertRows.filter((a) => ENGINE_RULE_IDS.has(a.rule_version_id.split('@')[0]!));
    const actualKeys = new Set(alertRows.map((a) => a.dedupe_key));
    expect(actualKeys).toEqual(expectedKeys);

    const byDedupeKey = new Map(expected.map((c) => [c.dedupeKey, c]));
    for (const row of alertRows) {
      const candidate = byDedupeKey.get(row.dedupe_key)!;
      const ats = await db.query<{ transaction_id: string }>(
        'SELECT transaction_id FROM alert_transactions WHERE alert_id = $1',
        [row.id],
      );
      expect(new Set(ats.map((a) => a.transaction_id))).toEqual(new Set(candidate.transactionIds));
    }

    const alertCountBefore = allAlertRows.length;
    const auditCountBefore = (await db.query('SELECT 1 FROM audit_events')).length;

    // Idempotent: replaying the same (deterministic) history again creates nothing new.
    await replayTransactions(db, queue, ds.transactions, { mode: 'instant' });
    await queue.drain();

    expect((await db.query('SELECT 1 FROM alerts')).length).toBe(alertCountBefore);
    expect((await db.query('SELECT 1 FROM audit_events')).length).toBe(auditCountBefore);

    await db.close();
  }, 180_000);
});

describe('Circle webhook over HTTP', () => {
  async function setup() {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const db = await freshDb();
    await seedDatabase(db); // seeds cus_live_a/b/c with the wallets.json addresses
    const queue = new InProcessQueue(db, { baseDelayMs: 1 });
    registerWorkers(queue);
    const app = createApp({
      db,
      queue,
      circle: { getPublicKey: async () => publicKey, usdcTokenIds: new Set(), environment: 'test' },
    });
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const { port } = server.address() as { port: number };
    const sign1 = (raw: Buffer) => sign('sha256', raw, privateKey).toString('base64');
    return { db, server, baseUrl: `http://127.0.0.1:${port}`, sign: sign1 };
  }

  async function close(ctx: { db: Db; server: import('node:http').Server }) {
    await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
    await ctx.db.close();
  }

  it('GET /api/health', async () => {
    const ctx = await setup();
    const res = await fetch(`${ctx.baseUrl}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    await close(ctx);
  });

  it('valid signature creates a transaction row; unsigned is 401; duplicate delivery is a no-op', async () => {
    const ctx = await setup();
    const fixture = JSON.parse(
      readFileSync(path.join(FIXTURES_DIR, '1796812039540-transactions.inbound.json'), 'utf8'),
    );
    const raw = Buffer.from(JSON.stringify(fixture.body));
    const headers = { 'content-type': 'application/json', 'x-circle-signature': ctx.sign(raw), 'x-circle-key-id': KEY_ID };

    const res = await fetch(`${ctx.baseUrl}/api/webhooks/circle`, { method: 'POST', body: raw, headers });
    expect(res.status).toBe(200);
    expect(await ctx.db.query('SELECT * FROM transactions')).toHaveLength(1);

    const unsigned = await fetch(`${ctx.baseUrl}/api/webhooks/circle`, {
      method: 'POST',
      body: raw,
      headers: { 'content-type': 'application/json' },
    });
    expect(unsigned.status).toBe(401);

    const dup = await fetch(`${ctx.baseUrl}/api/webhooks/circle`, { method: 'POST', body: raw, headers });
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({ duplicate: true });
    expect(await ctx.db.query('SELECT * FROM transactions')).toHaveLength(1); // no second row

    await close(ctx);
  });
});

describe('replayTransactions paced mode', () => {
  it('enqueues one detect per completed transaction at a high rate', async () => {
    const db = await freshDb();
    await seedDatabase(db);
    const ds = generateDataset();
    const customerId = ds.transactions[0]!.customerId;
    const txs = ds.transactions.filter((t) => t.customerId === customerId).slice(0, 5);
    expect(txs).toHaveLength(5);

    const detectKeys: string[] = [];
    const queue: JobQueue = {
      async enqueue(q, _payload, opts) {
        if (q === 'detect') detectKeys.push(opts.key);
      },
    };

    await replayTransactions(db, queue, txs, { mode: 'paced', ratePerSec: 1000 });
    expect(new Set(detectKeys).size).toBe(5);

    await db.close();
  });
});
