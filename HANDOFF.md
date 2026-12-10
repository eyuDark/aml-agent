# Handoff — AML Alert Analyst Agent

You are picking up a take-home build for a **Full Stack AI Web Developer** role at Brain3.ai.
The design was approved by the reviewer (Kidus). Your job is to finish the implementation so the
owner (Eyuel) can record a demo video and submit.

**Hard deadline: Friday 11 December 2026, 23:59 Africa/Addis_Ababa (UTC+3).**
Submission = demo video + source code + docs, emailed to the reviewer.

Read in this order: this file → `PLAN.md` → `docs/solution-design-v2.docx` (approved design; this
file summarises everything you need from it, so read the .docx only if something here is unclear).

---

## 1. What the product is

An AI analyst for a digital wallet's compliance team (Level 1 AML / transaction-monitoring analyst):

1. Watches every payment (live provider webhooks + a replayed synthetic history).
2. Runs **deterministic rules** that decide what is an alert.
3. Finds **money-mule rings** by linking accounts through shared devices/phones/counterparties.
4. Screens counterparties against sanctions/PEP lists.
5. Keeps a **0–100 risk score** per customer; the alert queue is ranked by it.
6. **Gemini investigates** each alert and writes a narrative + recommended disposition.
7. **Auto-clears only** alerts that meet a deterministic clearance policy; escalates everything else
   with a drafted SAR (suspicious activity report) and a Telegram alert to the compliance officer.
8. Measures rule precision and **backtests** threshold changes before they go live.
9. Posts a 08:00 Telegram digest. Every automated action is audited.

### Non-negotiable safety rules (the reviewer will look for these in code, not prompts)
- **AI never authorises, triggers or overrides a clearance.** AI can only *block* one (recommend
  escalate / needs_info, or flag uncertainty → goes to a human).
- AI never sets a risk score, never changes a rule.
- Potential sanctions matches and network (mule-ring) alerts **always** go to a human.
- If Gemini or screening fails, the alert stays **open**, never cleared.
- AI output citing a transaction/customer ID not in the case file is rejected → alert escalated.
- Every automated action writes an `audit_events` row with the policy/rule version and evidence.
- No action on real funds, no regulator filing, no customer contact.

---

## 2. Current state (done, tested)

Repo: `~/Work/Personal/aml-agent` (npm workspaces; only `server/` exists so far).

| Area | Files | Notes |
|---|---|---|
| Domain types | `server/src/domain/types.ts` | `Customer`, `Transaction`, `AlertCandidate`, money helpers |
| DB layer | `server/src/db/index.ts` | `Db` interface; `openPglite()` (local/tests, in-memory if no dir), `openPg()` (Neon), `openDb()` picks by `DATABASE_URL`; `migrate()` applies `migrations/*.sql` once |
| Schema | `server/src/db/migrations/001_core.sql` | **All 18 tables already exist** (alerts, cases, screening, risk, network, backtest, job_runs, audit…). Add new migrations as `002_*.sql`; never edit 001 after it is applied anywhere |
| Synthetic data | `server/src/synthetic/generate.ts` | Seeded (same output every run). 56 customers, ~8,400 tx, 90 days ending 2026-12-10, USDC. Returns `labels` with expected outcomes |
| Rules | `server/src/rules/{config,rules,engine,evaluation}.ts` | Pure functions. `evaluateAll(customers, txs, configs)`; `evaluate(dataset, alerts)` → recall/FP report |
| Tests | `server/test/*.test.ts` | 19 passing (`npm test`) |
| Scripts | `npm run generate`, `npm run evaluate` | evaluate prints the scenario table |

### Planted scenarios (customer IDs are stable for seed 20261210)

| Scenario | Customers | Expected rules | Expected outcome |
|---|---|---|---|
| payroll_spike | cus_043–045 | velocity_spike | **auto_clear** (payroll policy) |
| structuring | cus_046–047 | structuring, rapid_pass_through | escalate |
| rapid_pass_through | cus_048–049 | rapid_pass_through | escalate |
| sanctions_near_match | cus_050 (pays "Ali Hassan Mohamed"; watchlist has "Ali Hasan Mohammed") | potential_sanctions_match | human_review |
| mule_ring | cus_051–053 (share one device hash, forward ~92% to "Collector Wallet") | mule_network | escalate |
| family_cluster | cus_054–056 (share one phone hash, small transfers between them) | none | none |

Current results: recall 9/9 on rules in the engine; **1 false positive**: `cus_034`, a merchant whose
weekly supplier payment trips velocity (7.2x). **Keep it** — it is the backtesting demo: raising the
velocity multiplier 5 → 8 removes it with no planted case missed.

---

## 3. Conventions and gotchas

- **ESM + TypeScript**, run with `tsx`. Relative imports in TS use the **`.js` extension**
  (`import { x } from './rules.js'`). `tsx -e` uses CJS and breaks top-level await — write a `.mts`/script file instead.
- Installed versions: TypeScript 7, vitest 5, Express **5** (async handler errors propagate natively),
  zod 4, `@electric-sql/pglite` 0.6, `pg` 8. Check APIs against these versions.
- **Money is integer minor units in a JS `number`**, asserted safe. USDC = 6 decimals, ETB = 2.
  Parse provider decimal strings (e.g. `"0.001052425"`) **with string arithmetic**, not `parseFloat * 1e6`.
  BIGINT comes back as `number` from both PGlite (verified) and `pg` (type parser in `openPg`).
- **Rules must stay pure**: no I/O, no `Date.now()`. Point-in-time via `asOf`. This is what makes
  streaming == replay == backtest. Dedupe keys are derived from anchor transaction IDs.
- One PGlite instance per process (it is single-connection). Tests use in-memory (`openPglite()`).
- Do not commit `.env`, `.data/`, `server/data/generated/`. `.env.example` lists every variable; add new ones there.
- Keep `npm test` and `npx tsc --noEmit` (in `server/`) green after every milestone.
- The owner commits with git himself; make small, coherent changes per milestone.

---

## 4. Live integration facts (validated 9 Dec against Circle testnet)

The owner has a working spike in `~/Work/Personal/circle-spike` (scripts: `fund`, `transfer`,
`subscribe`, `receiver`, `balance`). **`receiver.ts` there contains working ECDSA signature
verification — port it.** Real payloads are in `server/test/fixtures/circle/` (11 files + `wallets.json`).

- Provider: **Circle developer-controlled wallets**, blockchain `ARC-TESTNET`, SDK
  `@circle-fin/developer-controlled-wallets` (needs `CIRCLE_API_KEY`, `CIRCLE_ENTITY_SECRET`).
  USDC token address on Arc testnet: `0x3600000000000000000000000000000000000000`.
- Webhook body: `{ subscriptionId, notificationId, notificationType, notification, timestamp, version }`.
  Types seen: `webhooks.test` (on subscribe — ignore, return 200), `transactions.outbound`, `transactions.inbound`.
- Signature: headers `X-Circle-Signature` (base64 DER ECDSA) + `X-Circle-Key-Id`. Public key via
  `client.getNotificationSignature(keyId)` → `data.publicKey` (base64 DER SPKI). Verify
  `crypto.verify('sha256', rawBody, key, sig)` over the **raw request body** (use `express.raw`).
  Cache keys by ID. Fixtures store the parsed body, so they **cannot** be used to re-verify signatures —
  test signature logic with a locally generated EC key pair instead.
- **Events arrive out of order**: a `COMPLETE` came before `QUEUED`/`SENT` for the same transfer.
  State ranks: INITIATED 1, CLEARED 2, QUEUED 3, SENT 4, CONFIRMED 5, COMPLETE 6; FAILED/CANCELLED/DENIED 7.
  Apply an update only if the new rank is higher (`transactions.status_rank`). COMPLETE → `complete`,
  FAILED/CANCELLED/DENIED → `failed`, else `pending`.
- **Each transfer = ~4 outbound events (sender) + 1 inbound event (receiver).** Dedupe deliveries on
  `notificationId` (`webhook_events.delivery_id`).
- **Payment key** (`transactions.payment_key`): early outbound events have **no `txHash`**. Use the
  outbound Circle transaction ID: for OUTBOUND use `notification.id`; for INBOUND use
  `notification.outboundTransactionId` when present (wallet-to-wallet), else `txHash` (external deposit,
  e.g. faucet). This supersedes "key = txHash" in the design doc.
- Customer resolution: OUTBOUND → owner of `sourceAddress`; INBOUND → owner of `destinationAddress`
  (match `customers.wallet_address`, lower-case both). Counterparty = the other address; name it after
  the customer if it is one of ours, else the address.
- Amount: `amounts[0]` (decimal string). Fee: `networkFee` (decimal string, may be absent on early states).
- **Token IDs differ between legs** (outbound fixture `tokenId` ef87c8c3…, inbound 15dc2b5d…) and
  balances list USDC twice. Do **not** filter on one token ID. Accept a configured set
  `CIRCLE_USDC_TOKEN_IDS` (comma-separated) or resolve once with `client.getToken({ id })` and accept
  symbol `USDC`; cache the result.
- Only run rules when a transaction **becomes** `complete`.
- Public URL for webhooks during development: `cloudflared tunnel --url http://localhost:<port>`
  (URL changes on every restart → re-run `npm run subscribe -- <url>` in circle-spike).
- The three funded spike wallets (A/B/C) are in `test/fixtures/circle/wallets.json`. For the live
  demo, link them to three demo customers (script: set `customers.wallet_address`), e.g. A/B/C →
  extra customers "Live Demo A/B/C", or to the mule-ring customers to show a live ring.

---

## 5. Remaining work, in order

Each milestone ends demonstrable. Cut line if late: M10 → M11 (run locally + tunnel) → M9 polish.

### M4 — Ingestion + pipeline (do first)
- `src/ingest/`: `TransactionSource` interface; normalised `IngestEvent` →
  `upsertTransaction(db, event)` (idempotent, rank-guarded, returns `{becameComplete}`).
- `POST /api/webhooks/circle` (raw body, verify, store in `webhook_events`, map, upsert, enqueue `detect`
  when complete). `POST /api/webhooks/chapa` optional (HMAC-SHA256 of body with secret hash,
  header `x-chapa-signature`/`chapa-signature`; skip if time is short).
- **Replay source**: `scripts/seed.ts` loads customers + identifiers + rule_versions (from
  `DEFAULT_RULE_CONFIGS`, active) into the DB; `scripts/replay.ts --mode instant|paced` pushes the
  generated transactions through the **same** ingest path (provider `replay`).
- `src/pipeline/`: `JobQueue` interface `enqueue(queue, payload, { key })`. Implementations:
  `InProcessQueue` (dev/tests; retries with backoff; writes `job_runs`; dead-letter after N attempts) and
  `CloudTasksQueue` (prod; `@google-cloud/tasks`; HTTP target `POST /internal/jobs/:queue`,
  authenticated with header `x-jobs-secret: $JOBS_SECRET` or OIDC). Workers: `detect`, `screen`,
  `network`, `score`, `investigate`, `notify`.
- `detect` worker: load customer history, load active rule versions from `rule_versions`, run
  `evaluateCustomer`, persist via `AlertService.upsert(candidate)`: insert alert (+ `alert_transactions`)
  on new `dedupe_key`, else attach any new transaction IDs; `sla_due_at` = +24h high / +48h medium /
  +72h low; audit event; enqueue `investigate`.
- Tests: fixture-driven Circle mapping (out-of-order fixtures produce one `complete` row per leg);
  duplicate delivery ignored; replay of the full dataset produces the same alerts as `evaluateAll`.
- **Done when:** replayed history and a live A→B Circle transfer both create rows/alerts.

### M5 — Screening
- `ScreeningProvider.screen(name, entityType) → { bestScore 0..1, candidates[] }`.
  `SyntheticWatchlistProvider` (local JSON list incl. "Ali Hasan Mohammed" + ~20 invented names;
  Jaro-Winkler on normalised names). Optional hosted primary (dilisense, free 100 calls/month, key
  `DILISENSE_API_KEY`) with keyless fallback (sanctions.network) — **their exact endpoints were not
  verified**; check docs before coding, and keep the synthetic watchlist as the guaranteed path for the demo.
- Cache per `screening_subjects` (normalised name, type, country). Score ≥ 0.85 → `pending_review`
  → candidate `potential_sanctions_match` (severity high). Provider failure → alert stays open, flagged.
- Screen counterparties of outbound transfers in the `screen` worker (after `detect`).

### M6 — AI investigation + disposition
- Case builder → case file JSON: alert, rule version, evidence, customer profile + risk score + recent
  score events, 90-day aggregates (in/out totals, counts, top counterparties), the alert's transactions,
  screening results, cluster summary, prior alerts. **Only this goes to Gemini.**
- Gemini via `@google/genai`, `GEMINI_API_KEY`, a current Flash model (verify the model name in
  Google AI Studio), structured JSON output. Schema (validate with zod): `narrative`,
  `riskFactors[{factor, evidenceIds[]}]`, `mitigatingFactors[...]`,
  `recommendation: clear|escalate|needs_info`, `confidenceNote`. Reject if any evidence ID ∉ case file.
  Store in `ai_analyses` with `model`, `prompt_version`, `validated`. Rate-limit to the free tier
  (Cloud Tasks queue rate / InProcess limiter, ~10 req/min).
- **Clearance policy `payroll@1`** (deterministic): alert is `velocity_spike`; the window's inbound
  includes a payment from `customer.employerName`; at least 2 prior payments from the same employer on
  a day-of-month within ±2 days and amount within ±20%; no other open alerts; screening clear; not in a
  suspected cluster. If met **and** AI recommendation is `clear` → `auto_cleared` with policy version
  and evidence in audit. If AI says escalate/needs_info → human.
- Everything else → `escalated`, SAR draft (Gemini, from the case file; template fields: subject,
  activity summary, timeline, amounts, red flags, recommended action), enqueue `notify`.
- Group alerts of the same customer within 72h into one case (structuring produces 2–3 alerts → 1 case).
- **Done when:** payroll (cus_043–045) auto-clears; structuring/pass-through escalate with SAR;
  sanctions goes to human.

### M7 — Web UI (`web/`, React + TS + Vite; add to root workspaces)
Single officer, no auth (state this in README). Express serves `web/dist` in production.
- **Queue**: open/escalated alerts sorted by customer risk score × severity, SLA countdown, filters.
- **Case view**: summary + evidence, transactions table, AI narrative with risk/mitigating factors
  (each linked to evidence), screening panel, network graph (M9), timeline from `audit_events`,
  actions clear/escalate/reopen with mandatory note, SAR editor with approve/reject.
- **Rules**: per-rule performance + backtest panel (M10). **Pipeline**: `job_runs` health, retry button.
- API (Express): `GET /api/alerts`, `GET /api/alerts/:id`, `POST /api/alerts/:id/investigate`,
  `POST /api/alerts/:id/decision`, `PATCH /api/cases/:id/sar`, `GET /api/customers/:id/risk`,
  `GET /api/clusters/:id`, `POST /api/clusters/:id/decision`, `GET /api/rules/performance`,
  `POST /api/rules/:id/backtests`, `POST /api/rules/:id/versions`, `GET /api/pipeline/health`,
  `POST /api/jobs/sweep`, `POST /api/jobs/digest` (jobs: `x-jobs-secret` required).

### M8 — Telegram + scheduled jobs
- `notify`: Telegram `sendMessage` (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`), escalations and ring
  alerts with a link to the case; idempotency key per message (don't double-send on retry).
- `POST /api/jobs/digest` (08:00 Africa/Addis_Ababa): alerts raised, auto-cleared (with reasons),
  escalated, ageing > 48h, rings found — computed from DB, not from the LLM.
- `POST /api/jobs/sweep` (hourly): SLA ageing, retry dead-lettered jobs, re-screen, re-evaluate clusters.

### M9 — Risk score + mule-network detection
- Risk weights `v1`: onboarding low 10 / medium 25 / high 40; open alert +25 high / +15 medium / +5 low
  (reverse on resolution); screening pending +30; suspected ring member +25; linked to an escalated
  customer +10; SAR approved +20; documented false positive −5. Clamp 0–100. Every change →
  `risk_score_events` (component, delta, evidence_ref). Officer override with mandatory note, audited.
- Network: identifier edges from `customer_identifiers` sharing `value_hash`; bounded traversal
  (depth 3, max 20 members). Cluster features over 72h: members, distinct inbound senders, share of
  inflow forwarded, distinct final beneficiaries, shared identifiers. Policy `mule@1`: members ≥ 3,
  distinct senders ≥ 10, forwarded ≥ 80%, beneficiaries ≤ 2 → one `mule_network` alert per member,
  all with the same `cluster_id`, grouped into one case. The family cluster must **not** fire
  (low forwarding). Dismissals stored so a benign cluster doesn't re-alert unless behaviour changes.
- Graph in the case view (e.g. `react-force-graph-2d`): nodes = customers/counterparties, coloured by
  risk score; edges labelled with amounts / shared identifier type.
- Extend `evaluation.ts` so recall includes `mule_network` and `potential_sanctions_match`.

### M10 — Backtesting + rule performance
- Performance: per rule version, alerts, % escalated, % cleared as FP (from officer decisions + labels).
- Backtest: run `evaluateAll` over stored transactions with the proposed config **in memory**;
  diff against live alerts of that rule (compare dedupe keys with the version segment stripped);
  report added/removed, FP avoided, labelled scenarios newly missed; save `backtest_runs`.
  Approve → new `rule_versions` row, set active, audit.
- **Test:** backtest with the current config reproduces live alerts exactly (zero diff).
- Demo: velocity multiplier 5 → 8 removes the cus_034 false positive, misses nothing.

### M11 — Deploy
Cloud Run (one container: API + webhooks + `/internal/jobs/*` + static web), Neon Postgres
(`DATABASE_URL`), Cloud Tasks queues per stage, Cloud Scheduler: hourly sweep + 08:00 digest
(Africa/Addis_Ababa), secrets via env. **Fallback** (if GCP demands billing): run locally behind
`cloudflared` with `InProcessQueue` and a cron/`setInterval` for the two jobs. Must stay free tier.

### M12 — Demo + submission (owner records; you prepare)
- `npm run demo:reset` → fresh DB, seed, replay history, run pipeline; prints the evaluation table
  (recall incl. network + sanctions, FP rate, auto-cleared count, wrongful auto-clears = 0).
- Live part: Circle A→B→C transfers (and optionally a live mini-ring) on camera.
- README: setup, architecture diagram, safety rules, evaluation numbers, known limitations.
- Video (~4 min): payroll auto-clear → structuring escalation + Telegram → sanctions near-match →
  mule ring graph → screening API switched off, pipeline recovers → backtest 5→8 → 08:00 digest +
  SAR approval with audit trail. Then a short code walkthrough (rules purity, webhook rank guard,
  AI validation, clearance policy).

---

## 6. Environment variables (`.env.example`)

`DATABASE_URL` (empty → PGlite in `.data/`), `CIRCLE_API_KEY`, `CIRCLE_ENTITY_SECRET`,
`CIRCLE_USDC_TOKEN_IDS` (add; replaces the single-ID variable), `GEMINI_API_KEY`,
`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `JOBS_SECRET`; add `PUBLIC_BASE_URL` (links in Telegram),
`DILISENSE_API_KEY` (optional), `GCP_PROJECT`, `GCP_LOCATION`, `TASKS_QUEUE_PREFIX`.
The owner holds the real values (the Circle ones are in `circle-spike/.env`). The Circle test API key
was exposed in a chat and should be rotated; the entity secret is unaffected.

## 7. Definition of done
- `npm test` + typecheck green; `npm run demo:reset` reproduces the evaluation table.
- Planted outcomes: payroll auto-cleared; structuring, pass-through, mule ring escalated with SAR;
  sanctions near-match at human review; family cluster and wrongful auto-clears = 0.
- Live Circle transfer → alert visible in UI within seconds; Telegram escalation + digest arrive.
- Backtest demo works; README complete.
