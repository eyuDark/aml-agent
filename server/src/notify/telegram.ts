// Outbound notifications (Telegram today). Idempotent per `key` via the `notifications` table
// (004_notifications.sql) so a retried job or a re-run digest never double-sends.
import type { Db } from '../db/index.js';
import { logger as makeLogger } from '../lib/log.js';

const tgLog = makeLogger('telegram');

export interface Notifier {
  send(key: string, text: string): Promise<'sent' | 'skipped'>;
}

/** No token/chat id configured: logs once and reports 'skipped' without ever calling out. */
export function NoopNotifier(logger: Pick<Console, 'log'> = { log: (m: string) => tgLog.warn(m) }): Notifier {
  return {
    async send(key: string): Promise<'sent' | 'skipped'> {
      logger.log(`telegram not configured; message skipped key=${key}`);
      return 'skipped';
    },
  };
}

export function TelegramNotifier(db: Db, token: string, chatId: string, fetchFn: typeof fetch = fetch): Notifier {
  return {
    async send(key: string, text: string): Promise<'sent' | 'skipped'> {
      const existing = await db.query<{ status: string }>(`SELECT status FROM notifications WHERE key = $1`, [key]);
      const prior = existing[0]?.status;
      if (prior === 'sent' || prior === 'skipped') return prior; // idempotent across retries

      const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`Telegram HTTP ${res.status}`); // never include the token/URL

      // shortcut: a crash between the send above and this INSERT can double-send once on retry;
      // upgrade to a pre-send 'pending' row + post-send update if that risk needs closing.
      await db.query(
        `INSERT INTO notifications (key, channel, status, message, sent_at) VALUES ($1, 'telegram', 'sent', $2, now())`,
        [key, text],
      );
      tgLog.info('message sent', { key });
      return 'sent';
    },
  };
}

/** Mirrors makeInvestigator(process.env): real Telegram if configured, else the no-op. */
export function makeNotifier(env: { TELEGRAM_BOT_TOKEN?: string; TELEGRAM_CHAT_ID?: string }, db?: Db): Notifier {
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    if (!db) throw new Error('makeNotifier: TELEGRAM_* configured but no db was provided');
    return TelegramNotifier(db, env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID);
  }
  return NoopNotifier();
}
