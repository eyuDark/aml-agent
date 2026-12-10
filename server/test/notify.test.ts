import { describe, expect, it } from 'vitest';
import { migrate, openPglite, type Db } from '../src/db/index.js';
import { insertCustomers, insertTransactions } from '../src/db/repo.js';
import type { Customer, Transaction } from '../src/domain/types.js';
import type { JobQueue } from '../src/pipeline/queue.js';
import { NoopNotifier, TelegramNotifier, type Notifier } from '../src/notify/telegram.js';
import { makeNotifyWorker } from '../src/pipeline/workers/notify.js';
import { buildDigest } from '../src/jobs/digest.js';
import { runSweep } from '../src/jobs/sweep.js';
import { createApp } from '../src/api/app.js';

async function freshDb(): Promise<Db> {
  const db = await openPglite();
  await migrate(db);
  return db;
}

function customer(id: string, name = 'Test Customer'): Customer {
  return {
    id,
    name,
    segment: 'salaried',
    walletAddress: `0x${id.padEnd(40, '0')}`,
    onboardingRisk: 'low',
    expectedMonthlyVolumeMinor: 1_000_000,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function tx(id: string, customerId: string, occurredAt: string): Transaction {
  return {
    id,
    provider: 'replay',
    paymentKey: `pay-${id}`,
    customerId,
    direction: 'in',
    counterpartyName: 'Someone',
    counterpartyAddress: '0xabc',
    amountMinor: 500_000,
    feeMinor: 0,
    currency: 'USDC',
    status: 'complete',
    occurredAt,
  };
}

describe('TelegramNotifier', () => {
  it('posts the expected URL/body shape and returns sent', async () => {
    const db = await freshDb();
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    const notifier = TelegramNotifier(db, 'tok123', 'chat456', fakeFetch);
    const status = await notifier.send('k1', 'hello world');

    expect(status).toBe('sent');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.telegram.org/bottok123/sendMessage');
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body).toEqual({ chat_id: 'chat456', text: 'hello world', disable_web_page_preview: true });

    const row = await db.query<{ status: string }>(`SELECT status FROM notifications WHERE key = 'k1'`);
    expect(row[0]?.status).toBe('sent');
    await db.close();
  });

  it('throws on a non-2xx response without leaking the token or URL', async () => {
    const db = await freshDb();
    const fakeFetch = (async () => new Response(null, { status: 500 })) as typeof fetch;
    const notifier = TelegramNotifier(db, 'secret-token', 'chat456', fakeFetch);

    await expect(notifier.send('k2', 'hi')).rejects.toThrow('Telegram HTTP 500');
    try {
      await notifier.send('k2', 'hi');
      expect.fail('should have thrown');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      expect(msg).not.toContain('secret-token');
      expect(msg).not.toContain('api.telegram.org');
    }
    await db.close();
  });

  it('is idempotent across retries: a second send with the same key does not call fetch again', async () => {
    const db = await freshDb();
    let fetchCalls = 0;
    const fakeFetch = (async () => {
      fetchCalls++;
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    const notifier = TelegramNotifier(db, 'tok', 'chat', fakeFetch);

    expect(await notifier.send('k3', 'first')).toBe('sent');
    expect(await notifier.send('k3', 'first')).toBe('sent');
    expect(fetchCalls).toBe(1);
    await db.close();
  });
});

describe('NoopNotifier', () => {
  it('records skipped and logs one line, without being given a token', async () => {
    const lines: unknown[] = [];
    const notifier = NoopNotifier({ log: (...args: unknown[]) => lines.push(args.join(' ')) });
    const status = await notifier.send('k4', 'text');
    expect(status).toBe('skipped');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('telegram not configured');
  });
});

describe('notify worker', () => {
  it('builds a message with no customer name, and records an audit event', async () => {
    const db = await freshDb();
    await insertCustomers(db, [customer('cus_notify', 'Alice Example')]);
    await db.query(
      `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by) VALUES ('velocity_spike@1','velocity_spike',1,'{}'::jsonb,true,'test')`,
    );
    await db.query(
      `INSERT INTO alerts (id, dedupe_key, customer_id, rule_version_id, severity, status, summary, evidence, sla_due_at)
       VALUES ('alt_n1','dk-n1','cus_notify','velocity_spike@1','high','escalated','test alert','{}'::jsonb, now() + interval '1 day')`,
    );
    await db.query(`INSERT INTO cases (id, disposition) VALUES ('case_n1','escalated')`);
    await db.query(`INSERT INTO case_alerts (case_id, alert_id) VALUES ('case_n1','alt_n1')`);

    let sentText = '';
    const fakeNotifier: Notifier = {
      async send(_key, text) {
        sentText = text;
        return 'sent';
      },
    };

    const worker = makeNotifyWorker(fakeNotifier);
    const fakeQueue: JobQueue = { async enqueue() {} };
    await worker({ caseId: 'case_n1', kind: 'escalated' }, { db, queue: fakeQueue });

    expect(sentText).not.toContain('Alice Example');
    expect(sentText).toContain('cus_notify');
    expect(sentText).toContain('velocity_spike');
    expect(sentText).toContain('high');
    expect(sentText).toContain('alt_n1');

    const audit = await db.query<{ action: string; details: { kind: string; status: string } }>(
      `SELECT action, details FROM audit_events WHERE entity = 'case' AND entity_id = 'case_n1'`,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]!.action).toBe('notified');
    expect(audit[0]!.details).toEqual({ kind: 'escalated', status: 'sent' });
    await db.close();
  });
});

describe('buildDigest', () => {
  it('counts auto-cleared, routed-to-human, old unresolved alerts, and dead-lettered jobs', async () => {
    const db = await freshDb();
    const now = new Date();

    await db.query(
      `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('case','case_a','agent','auto_cleared', $1)`,
      [JSON.stringify({ policyVersion: 'payroll@1' })],
    );
    await db.query(
      `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('case','case_b','agent','routed_to_human', '{}'::jsonb)`,
    );

    await insertCustomers(db, [customer('cus_old')]);
    await db.query(
      `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by) VALUES ('velocity_spike@1','velocity_spike',1,'{}'::jsonb,true,'test')`,
    );
    await db.query(
      `INSERT INTO alerts (id, dedupe_key, customer_id, rule_version_id, severity, status, summary, evidence, created_at, sla_due_at)
       VALUES ('alt_old','dk-old','cus_old','velocity_spike@1','high','open','old alert','{}'::jsonb, $1, $1)`,
      [new Date(now.getTime() - 72 * 60 * 60 * 1000).toISOString()],
    );

    await db.query(`INSERT INTO jobs (queue, job_key, payload, status, attempts) VALUES ('detect','detect:dead','{}'::jsonb,'dead_lettered',5)`);

    // Captured after the inserts above: those used the DB's own now(), which can be a few ms
    // ahead of a JS Date taken beforehand, pushing them past the digest window's exclusive end.
    const digest = await buildDigest(db, new Date());

    expect(digest.autoClearedCount).toBe(1);
    expect(digest.autoClearedReasons).toEqual([{ reason: 'payroll@1', count: 1 }]);
    expect(digest.routedToHumanCount).toBe(1);
    expect(digest.unresolvedOlderThan48hCount).toBe(1);
    expect(digest.deadLetteredJobsCount).toBe(1);
    await db.close();
  });
});

describe('runSweep', () => {
  it('writes sla_breached once, re-enqueues dead-lettered jobs under the cap, and reconciles a missing detect', async () => {
    const db = await freshDb();
    const now = new Date();

    await insertCustomers(db, [customer('cus_sweep')]);
    await db.query(
      `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by) VALUES ('velocity_spike@1','velocity_spike',1,'{}'::jsonb,true,'test')`,
    );
    await db.query(
      `INSERT INTO alerts (id, dedupe_key, customer_id, rule_version_id, severity, status, summary, evidence, sla_due_at)
       VALUES ('alt_sla','dk-sla','cus_sweep','velocity_spike@1','high','open','overdue','{}'::jsonb, $1)`,
      [new Date(now.getTime() - 60 * 60 * 1000).toISOString()],
    );

    await db.query(`INSERT INTO jobs (queue, job_key, payload, status, attempts) VALUES ('screen','screen:dead1','{}'::jsonb,'dead_lettered',3)`);
    await db.query(`INSERT INTO jobs (queue, job_key, payload, status, attempts) VALUES ('screen','screen:dead2','{}'::jsonb,'dead_lettered',15)`);

    const txId = 'tx_missing_detect';
    await insertTransactions(db, [tx(txId, 'cus_sweep', new Date(now.getTime() - 60 * 60 * 1000).toISOString())]);

    const calls: { queue: string; key: string }[] = [];
    const fakeQueue: JobQueue = {
      async enqueue(queue, _payload, opts) {
        calls.push({ queue, key: opts.key });
      },
    };

    const first = await runSweep(db, fakeQueue, now);
    expect(first.slaBreached).toBe(1);
    expect(first.deadLetterReenqueued).toBe(1); // dead2 is at the 15-attempt cap, excluded
    expect(first.detectReconciled).toBe(1);
    expect(calls).toContainEqual({ queue: 'screen', key: 'screen:dead1' });
    expect(calls).toContainEqual({ queue: 'detect', key: `detect:${txId}` });

    const breaches = await db.query(`SELECT 1 FROM audit_events WHERE entity = 'alert' AND entity_id = 'alt_sla' AND action = 'sla_breached'`);
    expect(breaches).toHaveLength(1);

    const second = await runSweep(db, fakeQueue, now);
    expect(second.slaBreached).toBe(0); // no duplicate
    await db.close();
  });
});

describe('jobs router auth', () => {
  async function setup() {
    const db = await freshDb();
    const fakeNotifier: Notifier = { async send() { return 'sent'; } };
    const app = createApp({
      db,
      queue: { async enqueue() {} },
      circle: { getPublicKey: async () => { throw new Error('unused'); }, usdcTokenIds: new Set(), environment: 'test' },
      notifier: fakeNotifier,
    });
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const { port } = server.address() as { port: number };
    return { db, server, baseUrl: `http://127.0.0.1:${port}` };
  }

  async function close(ctx: { db: Db; server: import('node:http').Server }) {
    await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
    await ctx.db.close();
  }

  it('503 when JOBS_SECRET is unset, 401 on wrong secret, 200 on right secret', async () => {
    const prior = process.env.JOBS_SECRET;
    try {
      delete process.env.JOBS_SECRET;
      const ctx = await setup();

      const noSecret = await fetch(`${ctx.baseUrl}/api/jobs/digest`, { method: 'POST' });
      expect(noSecret.status).toBe(503);
      expect(await noSecret.json()).toEqual({ error: 'jobs disabled: JOBS_SECRET not set' });

      process.env.JOBS_SECRET = 'correct-secret';
      const wrong = await fetch(`${ctx.baseUrl}/api/jobs/digest`, { method: 'POST', headers: { 'x-jobs-secret': 'nope' } });
      expect(wrong.status).toBe(401);

      const right = await fetch(`${ctx.baseUrl}/api/jobs/digest`, { method: 'POST', headers: { 'x-jobs-secret': 'correct-secret' } });
      expect(right.status).toBe(200);
      const body = (await right.json()) as { status: string };
      expect(body.status).toBe('sent');

      const sweep = await fetch(`${ctx.baseUrl}/api/jobs/sweep`, { method: 'POST', headers: { 'x-jobs-secret': 'correct-secret' } });
      expect(sweep.status).toBe(200);

      await close(ctx);
    } finally {
      if (prior === undefined) delete process.env.JOBS_SECRET;
      else process.env.JOBS_SECRET = prior;
    }
  });
});
