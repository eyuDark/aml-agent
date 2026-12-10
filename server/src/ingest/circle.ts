// Circle developer-controlled wallets: webhook signature verification, notification mapping, and
// the HTTP handler. See HANDOFF.md §4 for the validated integration facts this follows.
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { Db } from '../db/index.js';
import type { JobQueue } from '../pipeline/queue.js';
import type { Direction, TxStatus } from '../domain/types.js';
import type { IngestEvent } from './types.js';
import { ingest } from './ingest.js';
import { markDelivery, recordDelivery } from './upsert.js';
import { parseDecimalMinor } from './money.js';

// Lifecycle rank: an update only applies if it is later than the stored state (events arrive
// out of order — COMPLETE has been observed before QUEUED/SENT for the same transfer).
const STATE_RANK: Record<string, number> = {
  INITIATED: 1, CLEARED: 2, QUEUED: 3, SENT: 4, CONFIRMED: 5, COMPLETE: 6,
  FAILED: 7, CANCELLED: 7, DENIED: 7,
};

function mapState(state: string): { status: TxStatus; rank: number } | null {
  const rank = STATE_RANK[state];
  if (rank === undefined) return null; // unknown state -> caller ignores
  const status: TxStatus = state === 'COMPLETE' ? 'complete' : rank === 7 ? 'failed' : 'pending';
  return { status, rank };
}

/** Truncates (never rounds) a decimal string's fractional part to at most `decimals` digits. */
function truncateDecimal(s: string, decimals: number): string {
  const dot = s.indexOf('.');
  if (dot === -1) return s;
  return s.slice(0, dot + 1 + decimals).replace(/\.$/, '');
}

export function verifyCircleSignature(rawBody: Buffer, signatureB64: string, publicKey: KeyObject): boolean {
  try {
    return verify('sha256', rawBody, publicKey, Buffer.from(signatureB64, 'base64'));
  } catch {
    return false;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Resolves a Circle notification public key by key id, caching in memory. Never logs the API key. */
export function circleKeyResolver(
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): (keyId: string) => Promise<KeyObject> {
  const cache = new Map<string, KeyObject>();
  // Key ids that failed to resolve; stops unsigned junk from making us call Circle repeatedly.
  // shortcut: bounded in-memory map, no TTL refresh on hit; use a shared cache if we run >1 instance.
  const failed = new Map<string, number>();
  return async (keyId: string) => {
    const cached = cache.get(keyId);
    if (cached) return cached;
    const failedAt = failed.get(keyId);
    if (failedAt !== undefined && Date.now() - failedAt < 60_000) throw new Error('Circle public key recently failed');
    try {
      const res = await fetchFn(`https://api.circle.com/v2/notifications/publicKey/${encodeURIComponent(keyId)}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) throw new Error(`Circle public key fetch failed: ${res.status}`);
      const body = (await res.json()) as { data?: { publicKey?: string } };
      const b64 = body.data?.publicKey;
      if (!b64) throw new Error('Circle public key response missing data.publicKey');
      const key = createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
      cache.set(keyId, key);
      return key;
    } catch (err) {
      if (failed.size >= 1_000) failed.clear();
      failed.set(keyId, Date.now());
      throw err;
    }
  };
}

type LookupCustomer = (address: string) => Promise<{ id: string; name: string } | null>;

export async function mapCircleNotification(
  body: any,
  lookupCustomer: LookupCustomer,
  usdcTokenIds: Set<string>,
): Promise<IngestEvent | { ignore: string }> {
  if (body?.notificationType === 'webhooks.test') return { ignore: 'webhooks.test' };

  let direction: Direction;
  if (body?.notificationType === 'transactions.outbound') direction = 'out';
  else if (body?.notificationType === 'transactions.inbound') direction = 'in';
  else return { ignore: `unknown notification type: ${body?.notificationType}` };

  const n = body.notification ?? {};

  if (usdcTokenIds.size > 0 && !usdcTokenIds.has(n.tokenId)) {
    return { ignore: `non-USDC token: ${n.tokenId}` };
  }

  const mapped = mapState(n.state);
  if (!mapped) return { ignore: `unknown state: ${n.state}` };

  const sourceAddress = String(n.sourceAddress ?? '').toLowerCase();
  const destinationAddress = String(n.destinationAddress ?? '').toLowerCase();
  const ownAddress = direction === 'out' ? sourceAddress : destinationAddress;
  const counterpartyAddress = direction === 'out' ? destinationAddress : sourceAddress;

  const customer = await lookupCustomer(ownAddress);
  if (!customer) return { ignore: `unknown customer for address ${ownAddress}` };

  const counterpartyCustomer = await lookupCustomer(counterpartyAddress);
  const counterpartyName = counterpartyCustomer ? counterpartyCustomer.name : counterpartyAddress;

  // OUTBOUND: key = the outbound transaction id. INBOUND: the same outbound id when this is a
  // wallet-to-wallet transfer, else the on-chain tx hash (external deposit, e.g. a faucet).
  const paymentKey: string | undefined = direction === 'out' ? n.id : (n.outboundTransactionId ?? n.txHash);
  if (!paymentKey) return { ignore: 'missing payment key' };

  const amountMinor = parseDecimalMinor(n.amounts?.[0], 6);
  // shortcut: fee currency is the chain's native token (USDC on Arc), truncated (not rounded) to
  // 6dp — networkFee carries up to 9dp of native-gas precision we don't need. Upgrade if a chain
  // with a non-USDC native fee token is added.
  const feeMinor = n.networkFee ? parseDecimalMinor(truncateDecimal(n.networkFee, 6), 6) : 0;

  return {
    provider: 'circle',
    transactionId: `circle_${direction}_${paymentKey}`,
    paymentKey,
    customerId: customer.id,
    direction,
    counterpartyName,
    counterpartyAddress,
    amountMinor,
    feeMinor,
    currency: 'USDC',
    status: mapped.status,
    statusRank: mapped.rank,
    occurredAt: n.createDate,
  };
}

export interface CircleWebhookDeps {
  db: Db;
  queue: JobQueue;
  getPublicKey: (keyId: string) => Promise<KeyObject>;
  usdcTokenIds: Set<string>;
  environment: string;
}

function header(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
}

export async function handleCircleWebhook(
  deps: CircleWebhookDeps,
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
): Promise<{ status: number; body: unknown }> {
  const sig = header(headers, 'x-circle-signature');
  const keyId = header(headers, 'x-circle-key-id');
  if (!sig || !keyId) return { status: 401, body: { error: 'missing signature' } };
  if (!UUID.test(keyId)) return { status: 401, body: { error: 'invalid key id' } }; // no network call for junk

  let publicKey: KeyObject;
  try {
    publicKey = await deps.getPublicKey(keyId);
  } catch {
    return { status: 503, body: { error: 'key fetch failed' } }; // Circle retries
  }

  if (!verifyCircleSignature(rawBody, sig, publicKey)) {
    return { status: 401, body: { error: 'invalid signature' } };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return { status: 400, body: { error: 'invalid JSON' } };
  }
  if (typeof parsed?.notificationId !== 'string' || typeof parsed?.notificationType !== 'string') {
    return { status: 400, body: { error: 'missing notificationId/notificationType' } };
  }

  const rec = await recordDelivery(deps.db, {
    provider: 'circle',
    environment: deps.environment,
    deliveryId: parsed.notificationId,
    eventType: parsed.notificationType,
    paymentKey: parsed.notification?.id ?? null,
    signatureValid: true,
    payload: parsed,
  });

  if (rec.duplicate) {
    const [row] = await deps.db.query<{ processing_status: string }>(
      `SELECT processing_status FROM webhook_events WHERE id = $1`,
      [rec.id],
    );
    // A delivery stuck at 'received' or 'failed' never finished processing, so a retry reprocesses
    // it rather than being treated as a true duplicate.
    if (row && (row.processing_status === 'processed' || row.processing_status === 'ignored')) {
      return { status: 200, body: { duplicate: true } };
    }
  }

  if (parsed.notificationType === 'webhooks.test') {
    await markDelivery(deps.db, rec.id, 'ignored');
    return { status: 200, body: { ignored: 'webhooks.test' } };
  }

  const lookupCustomer: LookupCustomer = async (address) => {
    const rows = await deps.db.query<{ id: string; name: string }>(
      `SELECT id, name FROM customers WHERE lower(wallet_address) = $1`,
      [address.toLowerCase()],
    );
    return rows[0] ?? null;
  };

  const mapped = await mapCircleNotification(parsed, lookupCustomer, deps.usdcTokenIds);
  if ('ignore' in mapped) {
    await markDelivery(deps.db, rec.id, 'ignored');
    return { status: 200, body: { ignored: mapped.ignore } };
  }

  try {
    await ingest(deps.db, deps.queue, mapped);
    await markDelivery(deps.db, rec.id, 'processed');
    return { status: 200, body: { ok: true } };
  } catch (err) {
    await markDelivery(deps.db, rec.id, 'failed');
    throw err;
  }
}
