// Officer-facing rule performance/backtesting endpoints. Rules only change through the versions
// endpoint, and only with a backtest attached — no AI involvement anywhere here (HANDOFF.md §1).
import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { CONFIG_SCHEMAS } from '../rules/config.js';
import { isEngineRule, runBacktest, type EngineRuleId } from '../backtest/backtest.js';
import { rulePerformance } from '../backtest/performance.js';
import type { ApiError, ApproveVersionRequest, BacktestResult, RuleView } from './contract.js';

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

function badRequest(res: import('express').Response, err: z.ZodError): void {
  res.status(400).json({ error: err.issues[0]?.message ?? 'invalid request body' } satisfies ApiError);
}

class ApiStatusError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const ApproveVersionRequestSchema = z.object({
  backtestId: z.string().min(1),
  note: z.string().min(5),
}) satisfies z.ZodType<ApproveVersionRequest>;

interface RuleVersionRow {
  id: string;
  rule_id: string;
  version: number;
  config: Record<string, number>;
  approved_by: string;
  approved_at: Date | string;
  active: boolean;
}

async function buildRuleView(db: Db, ruleId: EngineRuleId): Promise<RuleView | null> {
  const versions = await db.query<RuleVersionRow>(
    `SELECT id, rule_id, version, config, approved_by, approved_at, active FROM rule_versions WHERE rule_id = $1 ORDER BY version`,
    [ruleId],
  );
  const activeRow = versions.find((v) => v.active);
  if (!activeRow) return null; // configuration error: same invariant as loadActiveRuleConfigs
  return {
    ruleId,
    active: {
      id: activeRow.id,
      version: activeRow.version,
      config: activeRow.config,
      approvedBy: activeRow.approved_by,
      approvedAt: toIso(activeRow.approved_at),
    },
    history: versions.map((v) => ({ id: v.id, version: v.version, approvedBy: v.approved_by, approvedAt: toIso(v.approved_at), active: v.active })),
  };
}

export function createRulesRouter(db: Db): Router {
  const router = Router();
  const ruleIds = Object.keys(CONFIG_SCHEMAS) as EngineRuleId[];

  router.get('/api/rules', async (_req, res) => {
    const views = await Promise.all(ruleIds.map((ruleId) => buildRuleView(db, ruleId)));
    res.json(views.filter((v): v is RuleView => v !== null));
  });

  router.get('/api/rules/performance', async (_req, res) => {
    res.json(await rulePerformance(db));
  });

  router.post('/api/rules/:ruleId/backtests', async (req, res) => {
    const ruleId = req.params.ruleId!;
    if (!isEngineRule(ruleId)) return res.status(400).json({ error: `unknown rule '${ruleId}'` } satisfies ApiError);
    const parsed = z.object({ config: CONFIG_SCHEMAS[ruleId] }).safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);

    const result = await runBacktest(db, ruleId, parsed.data.config);
    res.status(201).json(result satisfies BacktestResult);
  });

  router.get('/api/rules/:ruleId/backtests', async (req, res) => {
    const ruleId = req.params.ruleId!;
    const rows = await db.query<{ results: BacktestResult }>(
      `SELECT results FROM backtest_runs WHERE rule_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [ruleId],
    );
    res.json(rows.map((r) => r.results));
  });

  router.post('/api/rules/:ruleId/versions', async (req, res) => {
    const ruleId = req.params.ruleId!;
    if (!isEngineRule(ruleId)) return res.status(400).json({ error: `unknown rule '${ruleId}'` } satisfies ApiError);
    const parsed = ApproveVersionRequestSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    const { backtestId, note } = parsed.data;

    try {
      await db.transaction(async (tx) => {
        const btRows = await tx.query<{ rule_id: string; base_version_id: string; proposed_config: Record<string, number>; results: BacktestResult }>(
          `SELECT rule_id, base_version_id, proposed_config, results FROM backtest_runs WHERE id = $1`,
          [backtestId],
        );
        const bt = btRows[0];
        if (!bt || bt.rule_id !== ruleId) throw new ApiStatusError(404, 'backtest not found');

        const activeRows = await tx.query<{ id: string }>(`SELECT id FROM rule_versions WHERE rule_id = $1 AND active`, [ruleId]);
        const active = activeRows[0];
        if (!active || active.id !== bt.base_version_id) {
          throw new ApiStatusError(409, `backtest ${backtestId} is stale: its base version is no longer active`);
        }

        const maxRows = await tx.query<{ max: number }>(`SELECT max(version) AS max FROM rule_versions WHERE rule_id = $1`, [ruleId]);
        const newVersion = (maxRows[0]?.max ?? 0) + 1;
        const newId = `${ruleId}@${newVersion}`;

        await tx.query(`UPDATE rule_versions SET active = false WHERE id = $1`, [active.id]);
        await tx.query(
          `INSERT INTO rule_versions (id, rule_id, version, config, active, approved_by) VALUES ($1,$2,$3,$4,true,'officer')`,
          [newId, ruleId, newVersion, JSON.stringify(bt.proposed_config)],
        );
        await tx.query(
          `INSERT INTO audit_events (entity, entity_id, actor, action, details) VALUES ('rule', $1, 'officer', 'rule_version_approved', $2)`,
          [
            newId,
            JSON.stringify({
              from: active.id,
              to: newId,
              backtestId,
              note,
              summary: {
                added: bt.results.added.length,
                removed: bt.results.removed.length,
                falsePositivesAvoided: bt.results.falsePositivesAvoided,
                newlyMissed: bt.results.newlyMissed.length,
              },
            }),
          ],
        );
      });
    } catch (err) {
      if (err instanceof ApiStatusError) return res.status(err.status).json({ error: err.message } satisfies ApiError);
      throw err;
    }

    const view = await buildRuleView(db, ruleId);
    res.json(view satisfies RuleView | null);
  });

  return router;
}
