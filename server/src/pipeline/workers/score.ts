// Recomputes one customer's risk score. Triggered after anything that can move a component:
// alert created/attached, a screening result, cluster detection, or an investigate decision.
import { recomputeRisk } from '../../risk/service.js';
import type { ScorePayload, Worker } from '../queue.js';

export const scoreWorker: Worker = async (payload: ScorePayload, ctx) => {
  await recomputeRisk(ctx.db, payload.customerId);
};
