// Screens the outbound counterparties of one customer against sanctions/PEP lists.
// Assumption (HANDOFF.md M5): we screen external parties only. A counterparty whose name matches
// one of our own customers is itself one of our customers and gets screened via its own outbound
// transactions, not here; a counterparty that is just a wallet address (no resolved name) has no
// name to screen.
import { upsertAlert } from '../../alerts/service.js';
import { loadActiveRuleVersion, loadTransactions } from '../../db/repo.js';
import { screenCounterparty } from '../../screening/service.js';
import type { ScreeningProvider } from '../../screening/provider.js';
import type { ScreenPayload, Worker } from '../queue.js';

const WALLET_ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const SANCTIONS_RULE_ID = 'potential_sanctions_match';

export function makeScreenWorker(provider: ScreeningProvider): Worker {
  return async (payload: ScreenPayload, ctx) => {
    const { customerId } = payload;
    try {
      const history = await loadTransactions(ctx.db, customerId);
      const ownCustomerNames = new Set((await ctx.db.query<{ name: string }>('SELECT name FROM customers')).map((r) => r.name));

      const byName = new Map<string, string[]>();
      for (const t of history) {
        if (t.direction !== 'out') continue;
        if (WALLET_ADDRESS_RE.test(t.counterpartyName)) continue;
        if (ownCustomerNames.has(t.counterpartyName)) continue;
        const ids = byName.get(t.counterpartyName) ?? [];
        ids.push(t.id);
        byName.set(t.counterpartyName, ids);
      }

      for (const [name, transactionIds] of byName) {
        const screened = await screenCounterparty(ctx.db, provider, name);
        if (screened.reviewStatus !== 'pending_review' && screened.reviewStatus !== 'confirmed_match') continue;

        const ruleVersion = await loadActiveRuleVersion(ctx.db, SANCTIONS_RULE_ID);
        if (!ruleVersion) throw new Error(`screen: no active rule_versions row for '${SANCTIONS_RULE_ID}'`);

        const best = screened.result.candidates[0];
        await upsertAlert(ctx.db, ctx.queue, {
          ruleId: 'potential_sanctions_match',
          ruleVersion: ruleVersion.version,
          customerId,
          severity: 'high',
          dedupeKey: `${SANCTIONS_RULE_ID}:v${ruleVersion.version}:${customerId}:${screened.subjectId}`,
          transactionIds,
          summary: `Outbound counterparty "${name}" scored ${screened.result.bestScore.toFixed(2)} against the ${screened.result.provider} watchlist` +
            (best ? ` (closest: "${best.listedName}")` : ''),
          evidence: {
            counterpartyName: name,
            listedName: best?.listedName ?? '',
            score: screened.result.bestScore,
            provider: screened.result.provider,
            listId: best?.listId ?? '',
          },
        });
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await ctx.db.query(
        `INSERT INTO audit_events (entity, entity_id, actor, action, details)
         VALUES ('customer', $1, 'agent', 'screening_failed', $2)`,
        [customerId, JSON.stringify({ error: message.slice(0, 200) })],
      );
      throw e;
    }
  };
}
