import { describe, expect, it } from 'vitest';
import { migrate, openPglite } from '../src/db/index.js';

describe('database', () => {
  it('applies migrations once and enforces core constraints', async () => {
    const db = await openPglite();
    expect(await migrate(db)).toEqual(['001_core.sql', '002_jobs.sql', '003_case_review.sql', '004_notifications.sql']);
    expect(await migrate(db)).toEqual([]); // idempotent

    await db.query(
      `INSERT INTO customers (id, name, segment, wallet_address, onboarding_risk, expected_monthly_volume_minor)
       VALUES ('c1','Abebe','salaried','0xabc','low', 1000000000)`,
    );
    const insertTx = (id: string) =>
      db.query(
        `INSERT INTO transactions (id, provider, payment_key, customer_id, direction, counterparty_name, counterparty_address,
           amount_minor, currency, status, status_rank, occurred_at)
         VALUES ($1,'circle','0xhash','c1','in','X','0xdef', 5000000,'USDC','complete',4, now())`,
        [id],
      );
    await insertTx('t1');
    // Same payment, same customer, same direction: rejected (one payment = one row per leg).
    await expect(insertTx('t2')).rejects.toThrow();

    // Audit log is append-only.
    await db.query(`INSERT INTO audit_events (entity, entity_id, actor, action) VALUES ('alert','a1','agent','created')`);
    await expect(db.query(`UPDATE audit_events SET action = 'x'`)).rejects.toThrow(/append-only/);
    await db.close();
  });

  it('rolls back a failed transaction', async () => {
    const db = await openPglite();
    await migrate(db);
    await expect(
      db.transaction(async (tx) => {
        await tx.query(`INSERT INTO audit_events (entity, entity_id, actor, action) VALUES ('x','1','agent','a')`);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await db.query('SELECT * FROM audit_events')).toHaveLength(0);
    await db.close();
  });
});
