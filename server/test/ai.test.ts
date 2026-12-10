import { describe, expect, it } from 'vitest';
import { migrate, openPglite, type Db } from '../src/db/index.js';
import { buildCaseFile } from '../src/ai/case-file.js';
import { validateAnalysis } from '../src/ai/validate.js';
import { GeminiInvestigator, DEFAULT_MODEL } from '../src/ai/gemini.js';
import { FakeInvestigator } from '../src/ai/fake.js';
import type { AiAnalysis, CaseFile } from '../src/ai/types.js';

async function freshDb(): Promise<Db> {
  const db = await openPglite();
  await migrate(db);
  return db;
}

const NOW = new Date('2026-01-10T00:00:00.000Z');
const WALLET = '0xSECRETWALLETADDRESS';

async function seedCaseFixture(db: Db): Promise<void> {
  await db.query(
    `INSERT INTO customers (id, name, segment, wallet_address, onboarding_risk, expected_monthly_volume_minor, employer_name)
     VALUES ('cus_1','Test Customer','freelancer',$1,'medium',5000000,'Acme Corp')`,
    [WALLET],
  );
  await db.query(
    `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by)
     VALUES ('velocity_spike@1','velocity_spike',1,'{}'::jsonb,true,'seed')`,
  );
  await db.query(
    `INSERT INTO alerts (id, dedupe_key, customer_id, rule_version_id, severity, status, summary, evidence, sla_due_at)
     VALUES ('alt_1','dk1','cus_1','velocity_spike@1','high','open','spike','{"ratio":9}'::jsonb,$1)`,
    [NOW.toISOString()],
  );
  // Prior alert for the same customer, not part of this case.
  await db.query(
    `INSERT INTO alerts (id, dedupe_key, customer_id, rule_version_id, severity, status, summary, evidence, sla_due_at, created_at)
     VALUES ('alt_0','dk0','cus_1','velocity_spike@1','low','closed','old','{}'::jsonb,$1,$2)`,
    [NOW.toISOString(), new Date(NOW.getTime() - 20 * 86_400_000).toISOString()],
  );
  await db.query(`INSERT INTO cases (id, disposition) VALUES ('case_1','pending')`);
  await db.query(`INSERT INTO case_alerts (case_id, alert_id) VALUES ('case_1','alt_1')`);

  await db.query(
    `INSERT INTO transactions (id, provider, payment_key, customer_id, direction, counterparty_name, counterparty_address,
       amount_minor, currency, status, status_rank, occurred_at)
     VALUES
       ('tx_1','replay','pay1','cus_1','in','Alice','0xaaa',1000000,'USDC','complete',6,$1),
       ('tx_2','replay','pay2','cus_1','out','Bob','0xbbb',500000,'USDC','complete',6,$2)`,
    [new Date(NOW.getTime() - 86_400_000).toISOString(), new Date(NOW.getTime() - 43_200_000).toISOString()],
  );
  await db.query(`INSERT INTO alert_transactions (alert_id, transaction_id) VALUES ('alt_1','tx_1'), ('alt_1','tx_2')`);

  await db.query(`INSERT INTO risk_scores (customer_id, score, weights_version) VALUES ('cus_1', 42, 1)`);
  await db.query(
    `INSERT INTO risk_score_events (customer_id, component, delta, evidence_ref) VALUES ('cus_1','open_alert',15,'alt_1')`,
  );

  // Screening already run (by the M5 screen worker) for the 'Alice' counterparty.
  await db.query(
    `INSERT INTO screening_subjects (id, normalized_name, entity_type, country) VALUES ('scr_alice','alice','person','')`,
  );
  await db.query(
    `INSERT INTO screening_results (id, subject_id, provider, best_score, candidate_refs, review_status)
     VALUES ('scrres_1','scr_alice','synthetic-watchlist',0.2,'[]'::jsonb,'clear')`,
  );
}

describe('buildCaseFile', () => {
  it('includes the expected sections and IDs, and excludes the wallet address', async () => {
    const db = await freshDb();
    await seedCaseFixture(db);

    const caseFile = await buildCaseFile(db, 'case_1', NOW);

    expect(caseFile.caseId).toBe('case_1');
    expect(caseFile.customerId).toBe('cus_1');
    expect(caseFile.evidenceIds.sort()).toEqual(['alt_1', 'cus_1', 'scr_alice', 'tx_1', 'tx_2'].sort());

    expect(caseFile.customer).toEqual({
      id: 'cus_1',
      segment: 'freelancer',
      onboardingRisk: 'medium',
      expectedMonthlyVolumeMinor: 5000000,
      employerName: 'Acme Corp',
    });
    expect(JSON.stringify(caseFile)).not.toContain(WALLET);

    expect(caseFile.alerts).toEqual([
      expect.objectContaining({ id: 'alt_1', ruleVersionId: 'velocity_spike@1', severity: 'high' }),
    ]);

    const txs = caseFile.transactions as { id: string; amountMinor: number; direction: string }[];
    expect(txs.map((t) => t.id).sort()).toEqual(['tx_1', 'tx_2']);

    const agg = caseFile.aggregates90d as { in: { totalMinor: number }; out: { totalMinor: number } };
    expect(agg.in.totalMinor).toBe(1_000_000);
    expect(agg.out.totalMinor).toBe(500_000);

    expect(caseFile.riskScore).toEqual({ score: 42, weightsVersion: 1, updatedAt: expect.any(String) });
    expect((caseFile.riskScoreEvents as unknown[]).length).toBe(1);

    const screening = caseFile.screening as { subjectId: string; reviewStatus: string }[];
    expect(screening).toEqual([{ subjectId: 'scr_alice', normalizedName: 'alice', bestScore: 0.2, reviewStatus: 'clear' }]);

    expect(caseFile.cluster).toBeNull();

    const prior = caseFile.priorAlerts as { id: string }[];
    expect(prior.map((p) => p.id)).toEqual(['alt_0']);

    await db.close();
  });

  it('throws for a case with no alerts', async () => {
    const db = await freshDb();
    await db.query(`INSERT INTO cases (id, disposition) VALUES ('case_empty','pending')`);
    await expect(buildCaseFile(db, 'case_empty', NOW)).rejects.toThrow();
    await db.close();
  });
});

function makeCaseFile(evidenceIds: string[]): CaseFile {
  return { caseId: 'case_1', customerId: 'cus_1', evidenceIds };
}

const validRaw: AiAnalysis = {
  narrative: 'Looks like ordinary payroll activity.',
  riskFactors: [{ factor: 'Large inbound transfer', evidenceIds: ['tx_1'] }],
  mitigatingFactors: [{ factor: 'Matches known employer', evidenceIds: ['cus_1'] }],
  recommendation: 'clear',
  confidenceNote: 'High confidence given employer match.',
};

describe('validateAnalysis', () => {
  it('accepts a valid analysis that only cites known evidence IDs', () => {
    const result = validateAnalysis(validRaw, makeCaseFile(['tx_1', 'cus_1']));
    expect(result).toEqual({ ok: true, analysis: validRaw });
  });

  it('rejects an analysis citing an unknown evidence ID', () => {
    const result = validateAnalysis(validRaw, makeCaseFile(['cus_1'])); // tx_1 not allowed
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('tx_1');
      expect(result.analysis).toEqual(validRaw);
    }
  });

  it('rejects a response with a bad shape', () => {
    const bad = { ...validRaw, recommendation: 'not_a_valid_choice' };
    const result = validateAnalysis(bad, makeCaseFile(['tx_1', 'cus_1']));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('schema validation failed');
      expect(result.analysis).toBeUndefined();
    }
  });
});

describe('FakeInvestigator', () => {
  const inv = new FakeInvestigator();

  it('recommends clear when every alert is velocity_spike', async () => {
    const cf = { caseId: 'c', customerId: 'cus_1', evidenceIds: ['cus_1'], alerts: [{ ruleVersionId: 'velocity_spike@1' }] };
    const result = (await inv.investigate(cf)) as AiAnalysis;
    expect(result.recommendation).toBe('clear');
    expect(validateAnalysis(result, cf as CaseFile).ok).toBe(true);
  });

  it('recommends needs_info when a sanctions or mule alert is present', async () => {
    const cf = {
      caseId: 'c',
      customerId: 'cus_1',
      evidenceIds: ['cus_1'],
      alerts: [{ ruleVersionId: 'potential_sanctions_match@1' }],
    };
    const result = (await inv.investigate(cf)) as AiAnalysis;
    expect(result.recommendation).toBe('needs_info');
  });

  it('recommends escalate otherwise', async () => {
    const cf = { caseId: 'c', customerId: 'cus_1', evidenceIds: ['cus_1'], alerts: [{ ruleVersionId: 'structuring@1' }] };
    const result = (await inv.investigate(cf)) as AiAnalysis;
    expect(result.recommendation).toBe('escalate');
  });

  it('draftSar includes the DRAFT marker', async () => {
    const sar = await inv.draftSar(makeCaseFile(['cus_1']), validRaw);
    expect(sar).toContain('DRAFT');
  });
});

describe('GeminiInvestigator', () => {
  const caseFile = makeCaseFile(['tx_1', 'cus_1']);

  it('sends the case file and a JSON schema, with the key only in the header', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: any;
    const fakeFetch = (async (url: any, init: any) => {
      capturedUrl = String(url);
      capturedHeaders = init.headers;
      capturedBody = JSON.parse(init.body);
      const payload = JSON.stringify(validRaw);
      return {
        ok: true,
        text: async () => payload,
        json: async () => ({ candidates: [{ content: { parts: [{ text: payload }] } }] }),
      } as Response;
    }) as typeof fetch;

    const inv = new GeminiInvestigator('secret-key', DEFAULT_MODEL, 1, fakeFetch);
    const raw = await inv.investigate(caseFile);

    expect(capturedHeaders['x-goog-api-key']).toBe('secret-key');
    expect(capturedUrl).not.toContain('secret-key');
    expect(capturedBody.generationConfig.responseJsonSchema).toBeDefined();
    expect(capturedBody.generationConfig.responseMimeType).toBe('application/json');
    expect(capturedBody.contents[0].parts[0].text).toContain('"tx_1"');
    expect(raw).toEqual(validRaw);
  });

  it('falls back to the fallback model when the primary is overloaded (503)', async () => {
    const calls: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      if (String(url).includes(DEFAULT_MODEL)) return new Response('{"error":{"status":"UNAVAILABLE"}}', { status: 503 });
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }), { status: 200 });
    }) as typeof fetch;
    const inv = new GeminiInvestigator('secret-key', DEFAULT_MODEL, 1, fakeFetch, 'fallback-model', []);
    await inv.investigate({ caseId: 'c', customerId: 'u', evidenceIds: [] });
    expect(inv.lastModelUsed).toBe('fallback-model');
    expect(calls.filter((u) => u.includes(DEFAULT_MODEL))).toHaveLength(1);
  });

  it('on a 429, throws without leaking the key', async () => {
    const fakeFetch = (async () => {
      return { ok: false, status: 429, text: async () => 'x'.repeat(500) } as Response;
    }) as typeof fetch;
    const inv = new GeminiInvestigator('secret-key', DEFAULT_MODEL, 1, fakeFetch, undefined, []);
    await expect(inv.investigate(caseFile)).rejects.toThrow(/Gemini HTTP 429/);
    try {
      await inv.investigate(caseFile);
    } catch (e) {
      expect(String(e)).not.toContain('secret-key');
      expect((e as Error).message.length).toBeLessThan(260); // truncated body, not the full 500 chars
    }
  });

  it('spaces consecutive calls by at least minSpacingMs', async () => {
    const payload = JSON.stringify(validRaw);
    const fakeFetch = (async () =>
      ({
        ok: true,
        text: async () => payload,
        json: async () => ({ candidates: [{ content: { parts: [{ text: payload }] } }] }),
      }) as Response) as typeof fetch;
    const spacingMs = 60;
    const inv = new GeminiInvestigator('secret-key', DEFAULT_MODEL, spacingMs, fakeFetch);

    const start = Date.now();
    await inv.investigate(caseFile);
    await inv.investigate(caseFile);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(spacingMs);
  });
});
