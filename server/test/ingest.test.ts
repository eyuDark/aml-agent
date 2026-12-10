import { generateKeyPairSync, sign } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrate, openPglite, type Db } from '../src/db/index.js';
import type { JobQueue, QueueName } from '../src/pipeline/queue.js';
import { parseDecimalMinor } from '../src/ingest/money.js';
import { ingest } from '../src/ingest/ingest.js';
import { circleKeyResolver, handleCircleWebhook, mapCircleNotification } from '../src/ingest/circle.js';

class FakeQueue implements JobQueue {
  calls: { queue: QueueName; payload: unknown; key: string }[] = [];
  async enqueue(queue: QueueName, payload: unknown, opts: { key: string }) {
    this.calls.push({ queue, payload, key: opts.key });
  }
}

describe('parseDecimalMinor', () => {
  it('parses plain decimals into minor units', () => {
    expect(parseDecimalMinor('5', 6)).toBe(5_000_000);
    expect(parseDecimalMinor('0', 6)).toBe(0);
    expect(parseDecimalMinor('0.5', 6)).toBe(500_000);
    expect(parseDecimalMinor('123.456789', 6)).toBe(123_456_789);
  });
  it('rejects more fractional digits than `decimals`', () => {
    expect(() => parseDecimalMinor('0.001052425', 6)).toThrow();
  });
  it('rejects anything that is not a plain non-negative decimal', () => {
    for (const bad of ['-1', '1e5', 'abc', '']) {
      expect(() => parseDecimalMinor(bad, 6)).toThrow();
    }
  });
});

const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/circle');
// Wallets A/B/C from fixtures/circle/wallets.json.
const WALLETS = [
  { id: 'cusA', name: 'Wallet A', address: '0xf8fbfbdf0aa7604aed3f3f647cdad4c6bce75a81' },
  { id: 'cusB', name: 'Wallet B', address: '0x4d8f8d15f4e1a3f8ffbc645c1bdd95b2691a087d' },
  { id: 'cusC', name: 'Wallet C', address: '0x736ad433a89c219d4c0faab9bdd6cee02614600d' },
];
// tokenId differs between outbound and inbound legs even though both are USDC (see HANDOFF §4).
const USDC_TOKEN_IDS = new Set(['ef87c8c3-85de-598a-af50-c5135eecfa74', '15dc2b5d-0994-58b0-bf8c-3a0501148ee8']);

function loadTransactionFixtures(): any[] {
  return readdirSync(FIXTURES_DIR)
    .filter((f) => /transactions\.(inbound|outbound)\.json$/.test(f))
    .sort() // filenames are timestamp-prefixed: sorted = chronological ("file order")
    .map((f) => JSON.parse(readFileSync(path.join(FIXTURES_DIR, f), 'utf8')).body);
}

async function seedCustomers(db: Db) {
  for (const w of WALLETS) {
    await db.query(
      `INSERT INTO customers (id, name, segment, wallet_address, onboarding_risk, expected_monthly_volume_minor)
       VALUES ($1,$2,'freelancer',$3,'low',1000000000)`,
      [w.id, w.name, w.address],
    );
  }
}

function lookupCustomerVia(db: Db) {
  return async (address: string) => {
    const rows = await db.query<{ id: string; name: string }>(
      `SELECT id, name FROM customers WHERE lower(wallet_address) = $1`,
      [address.toLowerCase()],
    );
    return rows[0] ?? null;
  };
}

async function runFixturesThrough(bodies: any[]) {
  const db = await openPglite();
  await migrate(db);
  await seedCustomers(db);
  const queue = new FakeQueue();
  const lookupCustomer = lookupCustomerVia(db);
  for (const body of bodies) {
    const mapped = await mapCircleNotification(body, lookupCustomer, USDC_TOKEN_IDS);
    if (!('ignore' in mapped)) await ingest(db, queue, mapped);
  }
  const txs = await db.query<{ customer_id: string; direction: string; status: string; status_rank: number; fee_minor: number }>(
    `SELECT customer_id, direction, status, status_rank, fee_minor FROM transactions ORDER BY customer_id, direction`,
  );
  await db.close();
  // Unique detect keys, not raw call count: the durable queue (jobs table) makes a repeated
  // enqueue for the same key a no-op, so "detect runs once per completed leg" is a statement
  // about distinct keys, not about how many times ingest() happened to call enqueue().
  return { txs, enqueueKeys: new Set(queue.calls.map((c) => c.key)) };
}

describe('Circle fixtures (two transfers: A->B, B->C)', () => {
  const bodies = loadTransactionFixtures();

  it('has the expected shape (sanity check on the fixture set)', () => {
    expect(bodies.length).toBe(10); // 4 outbound + 1 inbound per transfer, x2 transfers
  });

  it('produces exactly one complete row per leg, in file order', async () => {
    const { txs, enqueueKeys } = await runFixturesThrough(bodies);
    expect(txs).toHaveLength(4); // A-out, B-in, B-out, C-in
    for (const tx of txs) {
      expect(tx.status).toBe('complete');
      expect(tx.status_rank).toBe(6);
    }
    expect(enqueueKeys.size).toBe(4); // detect runs once per completed leg
    const aOut = txs.find((t) => t.customer_id === 'cusA' && t.direction === 'out');
    // networkFee "0.001052425" truncated to 6dp -> "0.001052" -> 1052 minor units.
    expect(aOut?.fee_minor).toBe(1052);
  });

  it('produces the same result when fed in reverse order', async () => {
    const { txs, enqueueKeys } = await runFixturesThrough([...bodies].reverse());
    expect(txs).toHaveLength(4);
    for (const tx of txs) {
      expect(tx.status).toBe('complete');
      expect(tx.status_rank).toBe(6);
    }
    expect(enqueueKeys.size).toBe(4); // detect runs once per completed leg
  });
});

describe('handleCircleWebhook', () => {
  async function setup() {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const db = await openPglite();
    await migrate(db);
    await seedCustomers(db);
    const queue = new FakeQueue();
    const deps = {
      db,
      queue,
      getPublicKey: async () => publicKey,
      usdcTokenIds: new Set<string>(),
      environment: 'test',
    };
    const signBody = (body: unknown) => {
      const raw = Buffer.from(JSON.stringify(body));
      const sig = sign('sha256', raw, privateKey).toString('base64');
      return { raw, headers: { 'x-circle-signature': sig, 'x-circle-key-id': '879dc113-5ca4-4ff7-a6b7-54652083fcf8' } };
    };
    return { db, queue, deps, signBody };
  }

  const outboundBody = {
    notificationId: 'nid-valid-1',
    notificationType: 'transactions.outbound',
    notification: {
      id: 'tx-1',
      tokenId: 'tok-1',
      sourceAddress: WALLETS[0]!.address,
      destinationAddress: WALLETS[1]!.address,
      amounts: ['5'],
      state: 'COMPLETE',
      transactionType: 'OUTBOUND',
      createDate: '2026-01-01T00:00:00Z',
    },
    timestamp: '2026-01-01T00:00:01Z',
    version: 2,
  };

  it('valid signature: stores the delivery and processes it', async () => {
    const { db, queue, deps, signBody } = await setup();
    const { raw, headers } = signBody(outboundBody);
    const res = await handleCircleWebhook(deps, raw, headers);
    expect(res.status).toBe(200);
    const rows = await db.query<{ processing_status: string }>(
      `SELECT processing_status FROM webhook_events WHERE delivery_id = $1`,
      ['nid-valid-1'],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.processing_status).toBe('processed');
    expect(queue.calls).toHaveLength(1); // COMPLETE on first sight -> becameComplete
    await db.close();
  });

  it('non-UUID key id: 401 without resolving the key', async () => {
    const { db, deps, signBody } = await setup();
    let lookups = 0;
    const { raw, headers } = signBody(outboundBody);
    const res = await handleCircleWebhook(
      { ...deps, getPublicKey: async () => { lookups += 1; throw new Error('unreachable'); } },
      raw,
      { ...headers, 'x-circle-key-id': '../../v1/w3s/wallets' },
    );
    expect(res.status).toBe(401);
    expect(lookups).toBe(0);
    await db.close();
  });

  it('tampered body: rejected with 401, nothing stored', async () => {
    const { db, deps, signBody } = await setup();
    const { headers } = signBody(outboundBody);
    const tampered = Buffer.from(JSON.stringify({ ...outboundBody, notificationId: 'nid-tampered' }));
    const res = await handleCircleWebhook(deps, tampered, headers);
    expect(res.status).toBe(401);
    const rows = await db.query(`SELECT * FROM webhook_events`);
    expect(rows).toHaveLength(0);
    await db.close();
  });

  it('same notificationId delivered twice: second is a duplicate, no extra enqueue', async () => {
    const { db, queue, deps, signBody } = await setup();
    const { raw, headers } = signBody(outboundBody);
    await handleCircleWebhook(deps, raw, headers);
    const res2 = await handleCircleWebhook(deps, raw, headers);
    expect(res2.status).toBe(200);
    expect(res2.body).toEqual({ duplicate: true });
    expect(queue.calls).toHaveLength(1);
    await db.close();
  });

  it('webhooks.test: ignored with 200', async () => {
    const { db, deps, signBody } = await setup();
    const testBody = { notificationId: 'nid-test', notificationType: 'webhooks.test', notification: { hello: 'world' }, timestamp: '2026-01-01T00:00:00Z', version: 2 };
    const { raw, headers } = signBody(testBody);
    const res = await handleCircleWebhook(deps, raw, headers);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ignored: 'webhooks.test' });
    const rows = await db.query<{ processing_status: string }>(
      `SELECT processing_status FROM webhook_events WHERE delivery_id = $1`,
      ['nid-test'],
    );
    expect(rows[0]!.processing_status).toBe('ignored');
    await db.close();
  });
});

describe('circleKeyResolver', () => {
  it('caches the public key per keyId (fetch called once for two lookups)', async () => {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spkiB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    let fetchCalls = 0;
    const fakeFetch = (async () => {
      fetchCalls += 1;
      return { ok: true, json: async () => ({ data: { publicKey: spkiB64 } }) } as Response;
    }) as typeof fetch;

    const resolve = circleKeyResolver('fake-api-key', fakeFetch);
    const k1 = await resolve('key-a');
    const k2 = await resolve('key-a');
    expect(fetchCalls).toBe(1);
    expect(k1.export({ type: 'spki', format: 'der' })).toEqual(k2.export({ type: 'spki', format: 'der' }));
  });

  it('remembers failed key ids so junk ids do not hit Circle repeatedly', async () => {
    let fetchCalls = 0;
    const failingFetch = (async () => {
      fetchCalls += 1;
      return { ok: false, status: 404 } as Response;
    }) as typeof fetch;
    const resolve = circleKeyResolver('fake-api-key', failingFetch);
    await expect(resolve('key-b')).rejects.toThrow();
    await expect(resolve('key-b')).rejects.toThrow();
    expect(fetchCalls).toBe(1);
  });
});
