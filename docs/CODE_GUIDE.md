# AML Alert Analyst Agent — Code Guide & Presentation Prep

Read this top to bottom once. Sections 1–3 are the story; 4–8 are the code; 9 is the cheat sheet
for questions; 10 is the demo order.

---

## 1. The one-paragraph pitch

A **Level-1 AML (anti-money-laundering) analyst** for a digital wallet's compliance team. Every
payment (live Circle testnet webhooks + a replayed 90-day synthetic history) runs through
**deterministic rules**, **sanctions screening** and **mule-ring detection**. Each alert becomes a
**case**; **Gemini investigates** the case file and writes a narrative with a recommendation. A
**deterministic policy** — not the AI — decides what happens: escalate with a drafted SAR
(suspicious activity report), send to a human, or (only when a strict policy *and* the AI agree)
auto-clear. Officers work a risk-ranked queue in the web UI; Telegram gets escalations and an 08:00
digest; every automated action is audited. Rule changes are **backtested** on history before an
officer approves them.

**Why this role:** L1 transaction-monitoring analysts spend most of their day on false positives
(industry: ~90%+ of alerts). The expensive part is not detection, it's *investigation and
documentation*. That's exactly what an LLM is good at — as long as it's never allowed to make the
final call on its own.

---

## 2. Safety rules (the reviewer will look for these IN CODE)

| Rule | Where it's enforced |
|---|---|
| AI never authorises a clearance — it can only *block* one | `decide()` in `server/src/pipeline/workers/investigate.ts` |
| Sanctions matches always go to a human | `decide()` — first checks, before the AI result is even looked at |
| Mule-ring alerts always escalate (with SAR) | `decide()` |
| Structuring / rapid pass-through always escalate (with SAR) — AI can't downgrade a known typology | `decide()` |
| Gemini/screening failure → alert stays **open** | worker throws → queue retries → dead-letter; the try/catch reverts alerts to `open` |
| AI citing an ID not in the case file → rejected → escalated | `validateAnalysis()` in `server/src/ai/validate.ts` |
| AI never sets a risk score or changes a rule | risk is `risk/score.ts` (pure weights); rules only change via officer-approved backtest (`api/rules.ts`) |
| Every automated action audited | `audit_events` table, append-only enforced by a **DB trigger** (`001_core.sql`) |
| No real funds, no regulator filing, no customer contact | testnet only; SAR is a draft an officer approves; nothing is sent anywhere |

The heart of it — memorise this function:

```ts
// server/src/pipeline/workers/investigate.ts
export function decide(input: DecideInput): Disposition {
  if (input.hasMuleNetworkAlert) {
    return { kind: 'escalated', reason: 'mule_network_always_escalate', wantsSar: true };
  }
  if (input.hasSanctionsAlert) {
    return { kind: 'human_review', reason: 'sanctions_always_human' };
  }
  if (input.hasTypologyAlert) {                 // structuring / rapid pass-through
    return { kind: 'escalated', reason: 'typology_rule_always_escalate', wantsSar: input.validation.ok };
  }
  if (!input.validation.ok) {
    return { kind: 'escalated', reason: 'ai_output_rejected', wantsSar: false };
  }
  if (input.payroll.met && input.validation.analysis.recommendation === 'clear') {
    return { kind: 'auto_cleared' };            // ← the ONLY path to auto-clear: policy AND AI
  }
  if (input.validation.analysis.recommendation === 'escalate') {
    return { kind: 'escalated', reason: 'ai_recommended_escalate', wantsSar: true };
  }
  return { kind: 'human_review', reason: /* needs_info or policy not met */ };
}
```

Talking point: *"The AI's 'clear' is necessary but never sufficient. The deterministic payroll
policy must pass first. If the AI says escalate or 'needs info', that wins — AI can only make the
outcome stricter."*

---

## 3. Architecture

```
 Circle testnet ──webhook──▶ POST /api/webhooks/circle ─┐
 (signed ECDSA)                                         │   same ingest() path
 Replay script (90-day synthetic history) ──────────────┤
                                                        ▼
                                            transactions (Postgres)
                                                        │ becomes 'complete'
                                                        ▼
            ┌──────────── durable job queue (jobs table, retries, dead-letter) ───────────┐
            │  detect ─▶ screen ─▶ network ─▶ investigate ─▶ notify        score (risk)    │
            └──────────────────────────────────────────────────────────────────────────────┘
               rules     sanctions   mule-ring   case file → Gemini   Telegram
               (pure)    (fuzzy)     (graph)     → validate → decide()
                                                        │
                                         alerts / cases / ai_analyses / audit_events
                                                        │
                                React UI (queue, case, rules, pipeline) ◀── Express API
                     GitHub Actions cron ──▶ /api/jobs/sweep (hourly), /api/jobs/digest (08:00)
```

**Deployed:** Render (free web service: API + webhooks + UI in one Node process) · Neon (free
Postgres) · GitHub Actions (free scheduler) · Gemini 3.5 Flash-Lite (free: 500 req/day) ·
Telegram Bot API · Circle developer-controlled wallets (testnet).

**Why not Cloud Run / Cloud Scheduler?** GCP asked for a billing account; the brief requires no
card. The approved design's fallback was "a free container host" — Render. Same code: the queue
sits behind a `JobQueue` interface, so Cloud Tasks would be a drop-in.

---

## 4. Repository map

```
server/src/
  index.ts              server entry: DB, migrations, queue, workers, recover(), Express
  env.ts                typed env vars (.env loaded locally; dashboard env on Render)
  domain/types.ts       Customer, Transaction, AlertCandidate, money helpers
  db/                   Db interface (PGlite locally / pg on Neon), migrations 001–004, repo, seed
  ingest/               circle.ts (verify+map webhooks), upsert.ts (rank guard), ingest.ts, replay.ts, money.ts
  rules/                rules.ts (structuring, velocity, pass-through — PURE), engine.ts, config.ts (zod)
  screening/            match.ts (Jaro-Winkler + token match), synthetic watchlist, service (cache)
  network/detect.ts     mule-ring detection (PURE graph + features + policy mule@1)
  risk/                 score.ts (PURE weights v1), service.ts (events, officer override)
  ai/                   case-file.ts (what Gemini sees), gemini.ts (REST client), validate.ts, fake.ts, store.ts
  disposition/          payroll.ts (clearance policy payroll@1 — PURE), cases.ts (group alerts into cases)
  pipeline/             queue.ts (interface), in-process.ts (durable queue), workers/*
  alerts/service.ts     upsertAlert: dedupe, SLA, audit, enqueue investigate
  notify/telegram.ts    Telegram sender (idempotent per message key)
  jobs/                 digest.ts (computed from SQL, not the LLM), sweep.ts
  backtest/             backtest.ts (diff vs live), performance.ts
  api/                  app.ts + routers (alerts, pipeline, jobs, network, rules) + contract.ts (shared types)
  lib/log.ts            one-line structured logs (IDs only, never PII/secrets)
server/scripts/         seed, replay (--ai fake|gemini, --bulk), evaluate, reset-db
server/test/            ~205 vitest tests (in-memory Postgres via PGlite)
web/src/                React: pages/Queue, Case, Rules, Pipeline; components/ClusterGraph (SVG)
render.yaml             deploy blueprint · .github/workflows/scheduler.yml  cron jobs
```

---

## 5. The data path, one payment end to end

### 5.1 Webhook in — verify first, trust nothing

`server/src/ingest/circle.ts → handleCircleWebhook()`
1. Header `x-circle-key-id` must be a UUID (junk never triggers a network call).
2. Fetch Circle's public key by id (cached, 5s timeout, failed ids cached briefly).
3. **Verify the ECDSA signature over the raw request bytes** — before parsing JSON:
   ```ts
   export function verifyCircleSignature(rawBody: Buffer, signatureB64: string, publicKey: KeyObject): boolean {
     try {
       return verify('sha256', rawBody, publicKey, Buffer.from(signatureB64, 'base64'));
     } catch {
       return false;
     }
   }
   ```
4. Store the delivery once (`webhook_events`, unique on `notificationId`) → duplicates ignored.
5. Map to a normalised `IngestEvent` (customer resolved by wallet address, amount parsed with
   **string arithmetic** — never `parseFloat * 1e6`) and call `ingest()`.

### 5.2 Out-of-order events — the rank guard (one SQL statement)

Circle sent `COMPLETE` *before* `QUEUED`/`SENT` for the same transfer. Ranks: INITIATED 1 …
COMPLETE 6, FAILED 7. An update applies only if it's later in the lifecycle:

```sql
-- server/src/ingest/upsert.ts
INSERT INTO transactions (...) VALUES (...)
ON CONFLICT (provider, payment_key, customer_id, direction) DO UPDATE SET
  status = EXCLUDED.status,
  status_rank = EXCLUDED.status_rank,
  ...
WHERE transactions.status_rank < EXCLUDED.status_rank   -- ← never go backwards
RETURNING id
```
Single statement = race-safe (no read-then-write). Tested with the real Circle fixtures in forward
and reversed order, and all 24 orderings of the states.

### 5.3 Rules — pure functions

`server/src/rules/rules.ts` — no I/O, no clock reads; point-in-time via `asOf`. That's what makes
**streaming == replay == backtest**. Velocity, trimmed:

```ts
export function velocitySpike(customer, history, cfg, version): AlertCandidate[] {
  ...
  const volume = window.reduce((s, t) => s + t.amountMinor, 0);          // last 24h
  const baseline = /* 30-day daily average before the window */;
  if (volume >= cfg.minVolumeMinor && volume > cfg.multiplier * baseline) {
    out.push({
      ruleId: 'velocity_spike', ruleVersion: version,
      dedupeKey: `velocity_spike:v${version}:${customer.id}:${txs[i].id}`,  // anchored on a tx id
      ...
    });
  }
}
```
**Dedupe keys are anchored on transaction IDs**, so re-running a rule never duplicates an alert.

### 5.4 The durable job queue

`server/src/pipeline/in-process.ts` — every `enqueue` writes a `jobs` row **before** returning;
the worker runs, failures retry with exponential backoff, after 5 attempts → `dead_lettered`.
On startup, `recover()` re-runs anything left `queued/running` by a crash or a Render spin-down.
The Pipeline page shows it, with a Retry button.

### 5.5 Screening — sanctions near-matches

`server/src/screening/match.ts` — normalise names (diacritics, punctuation, particles), then the max
of Jaro-Winkler on the full string and an order-insensitive token match. Threshold **0.85** →
`pending_review` → `potential_sanctions_match` alert (high severity). Demo: customer pays
"Ali Hassan Mohamed"; watchlist has "Ali Hasan Mohammed" → **0.98**. A test scans every
counterparty in the dataset: exactly one match.

### 5.6 Mule-ring detection — the graph

`server/src/network/detect.ts` (pure): customers sharing a device/phone hash are linked (depth ≤3,
≤20 members). Features over 72h: members, distinct senders, share of inflow forwarded, distinct
final beneficiaries. Policy **mule@1**: ≥3 members, ≥10 senders, ≥80% forwarded, ≤2 beneficiaries.
The planted ring (3 accounts, one device, forward ~92% to one collector) fires; the planted
**family** (shared phone, small transfers between them) does **not** — low forwarding.

### 5.7 AI investigation

- `ai/case-file.ts` builds the **only** thing Gemini sees: alerts, profile (no wallet addresses,
  no names), 90-day aggregates, the alert's transactions, screening, cluster, prior alerts — plus
  the list of IDs it may cite. Free text (names/memos) capped at 200 chars.
- `ai/gemini.ts`: REST `generateContent` with `responseJsonSchema` (structured JSON), 30s timeout,
  calls spaced 5s, retries transient errors, falls back Flash-Lite → Flash, stops on daily quota.
- `ai/validate.ts` — zod schema + evidence check:
  ```ts
  const allowed = new Set(caseFile.evidenceIds);
  const unknownIds = [...cited].filter((id) => !allowed.has(id));
  if (unknownIds.length > 0) {
    return { ok: false, reason: `cites evidence IDs not in the case file: ...`, analysis };
  }
  ```
- Stored in `ai_analyses` with `model`, `prompt_version`, `validated`. Rejected output is kept in
  the audit log with the reason.

### 5.8 Clearance policy payroll@1 (deterministic)

`server/src/disposition/payroll.ts` — all alerts are velocity spikes; the window contains a payment
from the customer's employer; **≥2 prior payments** from that employer on a similar day-of-month
(±2 days) and amount (±20%); no other unresolved alerts; screening clear; not in a ring. Strict per
alert. Honest result in the demo data: the first flagged payday only has 1 prior payment, so the
agent routes it to a human even when the AI says "clear" — **the policy blocking the AI on camera.**

### 5.9 Cases, SAR, Telegram

- `disposition/cases.ts` groups a customer's alerts within 72h (transaction time) into one case;
  a ring's alerts share a case. Advisory lock + unique index = one case per alert.
- Escalation → Gemini drafts a SAR (marked DRAFT — officer approves/rejects in the UI, audited).
- `notify` worker → Telegram: case id, customer id, rules, severity, link. **No names or wallet
  addresses** leave the system. Idempotent per message key.

### 5.10 Backtesting

`server/src/backtest/backtest.ts` — run `evaluateAll` in memory with a proposed config, compare to
live alerts with the version segment stripped from dedupe keys:
```ts
const removed = live.filter((a) => !proposedKeys.has(a.key)).map((a) => ({
  ..., benign: !suspicious.has(a.customerId) }));          // benign = false positive avoided
// newlyMissed: planted scenarios expecting this rule that no longer fire
```
Current config → zero diff (correctness test). Velocity multiplier 5 → 8 → removes the `cus_034`
false positive, misses nothing. Approve → new active `velocity_spike@2`, audited; a stale backtest
(rule changed since) is rejected with 409.

---

## 6. Frontend (web/src)

| Page | What to show |
|---|---|
| `pages/Queue.tsx` | risk × severity ranking, SLA countdown, "Needs officer" filter, auto-refresh 10s, j/k keys |
| `pages/Case.tsx` | header + sticky decision bar (note required) · evidence · transactions · **AI memo** (risk vs mitigating factors, evidence chips jump to the transaction, "Advisory only", REJECTED banner) · screening · ring graph · risk score + override · SAR editor · audit timeline |
| `components/ClusterGraph.tsx` | plain SVG: members coloured by risk, dashed = shared device, solid = payments |
| `pages/Rules.tsx` | performance per rule version · backtest form · verdict · approve |
| `pages/Pipeline.tsx` | job health per queue, dead-letters with Retry, webhook counts |

Frontend and backend share types: `server/src/api/contract.ts` is imported type-only by the web
app, so an API change that breaks the UI fails the TypeScript build.

---

## 7. Numbers to quote

- **Evaluation** (`npm run evaluate`): recall **13/13** planted suspicious cases (9 rule + 1
  sanctions + 3 mule); **1 false positive** on 45 benign customers (`cus_034`) — which the backtest
  removes; **0 wrongful auto-clears**; family cluster doesn't fire.
- **Data:** 56 customers, ~8,400 USDC transactions over 90 days, 6 planted scenarios, seeded
  (deterministic).
- **Tests:** ~205 passing; `tsc` strict clean.
- **Live:** Circle A→B (5 USDC) → C (4 USDC): 11 signed webhooks, all verified, 4 completed legs,
  out-of-order events handled.
- **Free tier:** Gemini Flash-Lite 500 req/day; ~18 calls investigate the whole history.

---

## 8. Honest trade-offs (say them before they're asked)

1. **Strict payroll policy → few auto-clears.** Chosen on purpose: a wrongful auto-clear in AML is
   worse than extra human review. The policy is versioned, so it can be relaxed *with a backtest*.
2. **Gemini free tier.** Flash is 20 req/day; Flash-Lite 500/day. Calls are spaced, retried, and
   quota errors fail safe (alert stays open). A deterministic stand-in (`model=fake`) exists for
   tests/offline, clearly labelled.
3. **Render instead of Cloud Run** (no-card rule). Free instance sleeps after 15 min idle → first
   request ~1 min; the durable queue + `recover()` make restarts safe; GitHub Actions is the cron.
4. **In-process queue, single instance.** Fine for the demo; multi-instance needs leases or Cloud
   Tasks (interface already in place).
5. **No auth** — single-officer demo, stated in the UI banner.
6. **Synthetic watchlist** for screening (hosted sanctions APIs weren't verified in time).

---

## 9. Likely questions — short answers

- **Can the AI clear an alert?** No. `decide()` only auto-clears when the deterministic payroll
  policy passes *and* the AI says clear. Sanctions → human, ring → escalate, regardless of AI.
- **What if Gemini is down / over quota?** The job throws, retries with backoff, then dead-letters;
  alerts are reverted to `open`. Nothing is cleared. Visible on the Pipeline page.
- **What if the AI hallucinates an evidence ID?** `validateAnalysis` rejects it → escalated, and
  the rejected output + reason are in the audit log.
- **Webhooks out of order / duplicated?** Rank guard in one SQL statement; dedupe on
  `notificationId`.
- **How do you know replay = live?** Rules are pure and both go through the same `ingest()`;
  a test proves replayed alerts == `evaluateAll` alerts exactly.
- **How do you change a threshold safely?** Backtest on stored history, see FP avoided and cases
  missed, officer approves → new version, audited. Old alerts keep their version.
- **Why money as integers?** Floating point can't represent 0.1; all amounts are minor units
  (USDC 6 decimals), parsed from strings.
- **What leaves the system?** To Gemini: the case file (no names/addresses). To Telegram: ids,
  rules, severity, link. Nothing to customers or regulators.

---

## 10. Demo order (~4 min) + code walkthrough (~2 min)

1. **Problem (20s):** L1 analysts drown in false positives; investigation & documentation is the cost.
2. **Queue (20s):** risk-ranked, SLA, "Needs officer".
3. **Structuring case `cus_046` (40s):** one case for 3 alerts → Gemini narrative, evidence chips →
   SAR draft → edit → approve with note → timeline + Telegram message.
4. **Sanctions `cus_050` (20s):** 0.98 near-match → always a human.
5. **Payroll `cus_043` (30s):** AI says clear, policy blocks (only 1 prior payday) → human. *"AI
   can only make outcomes stricter."*
6. **Mule ring `cus_051` (30s):** graph, 3 accounts, one device, 92% forwarded to one collector.
7. **Rules → backtest (40s):** multiplier 50 → misses cases (red) · 8 → "Removes 1 false positive,
   misses nothing" → approve.
8. **Live Circle (20s):** run a transfer → Render logs `[webhook] circle processed` → Pipeline counts.
9. **Resilience (10s):** Pipeline page; mention retries/dead-letter/recover.
10. **Digest (10s):** Telegram 08:00 digest (GitHub Actions cron).

**Code walkthrough:** `decide()` → `validateAnalysis()` → rank-guard SQL → a pure rule →
`contract.ts` shared by frontend and backend.
