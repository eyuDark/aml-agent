// Runs the rule engine for one customer and persists any resulting alerts.
import { upsertAlert } from '../../alerts/service.js';
import { loadActiveRuleConfigs, loadCustomer, loadTransactions } from '../../db/repo.js';
import { evaluateCustomer } from '../../rules/engine.js';
import type { DetectPayload, Worker } from '../queue.js';

export const detectWorker: Worker = async (payload: DetectPayload, ctx) => {
  const customer = await loadCustomer(ctx.db, payload.customerId);
  if (!customer) throw new Error(`detect: customer not found: ${payload.customerId}`);

  const configs = await loadActiveRuleConfigs(ctx.db);
  const history = await loadTransactions(ctx.db, customer.id);
  const candidates = evaluateCustomer(customer, history, configs, { asOf: payload.asOf });

  // Enqueued before any of this run's alerts (hence before their 'investigate' jobs, upsertAlert
  // below): the in-process queue is one FIFO chain, so screening always finishes before
  // investigate's screening gate looks for it. Deterministic key (customer + last transaction
  // considered) so a replay of the same history never re-screens.
  const mine = history.filter((t) => !payload.asOf || t.occurredAt <= payload.asOf);
  const lastTxId = mine.at(-1)?.id ?? 'none';
  await ctx.queue.enqueue('screen', { customerId: customer.id }, { key: `screen:${customer.id}:${lastTxId}` });
  // Network detection also needs this customer's own history settled first; chained right after
  // screen for the same reason screen is chained before this run's own investigate jobs below.
  await ctx.queue.enqueue('network', { customerId: customer.id }, { key: `network:${customer.id}:${lastTxId}` });

  for (const candidate of candidates) {
    await upsertAlert(ctx.db, ctx.queue, candidate);
  }
};
