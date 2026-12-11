# AML Alert Analyst Agent

An AI agent that does the work of a **Level-1 AML (anti-money-laundering) transaction-monitoring
analyst** for a digital wallet. It watches every payment, runs deterministic rules, screens
counterparties against sanctions lists, finds money-mule rings, has **Gemini investigate each
case and draft the SAR**, and hands compliance officers a risk-ranked queue — while a
**deterministic policy, never the AI, decides** what can be closed.

- **Live app:** https://aml-agent.onrender.com (free tier — the first load after idle takes ~1 min)
- **Docs:** [solution design (approved)](docs/solution-design-v2.docx) ·
  [code guide](docs/CODE_GUIDE.md) · [presentation script](docs/PRESENTATION.md)

---

## What it does

| | |
|---|---|
| **Ingests payments** | Live **Circle** testnet wallets (signed ECDSA webhooks) + a replayed 90-day synthetic history, through the same path |
| **Detects** | Pure, versioned rules: structuring, velocity spike, rapid pass-through |
| **Screens** | Counterparty names vs a watchlist (Jaro-Winkler + token matching; near-matches ≥ 0.85) |
| **Finds rings** | Accounts linked by shared device/phone; flags fan-in + forward-out patterns (mule@1) |
| **Investigates** | Builds a case file → **Gemini** writes a narrative with evidence-cited risk/mitigating factors and a recommendation → validated → SAR draft on escalation |
| **Decides** | `decide()`: rings and known typologies always escalate; sanctions always go to a human; auto-clear only if the payroll@1 policy passes **and** the AI agrees |
| **Notifies** | Telegram escalations + an 08:00 daily digest (computed from the DB, not the LLM) |
| **Improves** | Backtests a proposed rule threshold on stored history before an officer approves a new version |
| **Officer UI** | Risk-ranked queue with SLA timers and search · case view (evidence, AI memo, ring graph, risk score, SAR editor, audit timeline) · rules & backtests · pipeline health |

## Safety rules — enforced in code

- **AI never authorises a clearance;** it can only make an outcome stricter (`server/src/pipeline/workers/investigate.ts` → `decide()`).
- **Sanctions near-matches always go to a human; mule rings and known typologies always escalate.**
- **If Gemini or screening fails, the alert stays open** (retries → dead-letter; never cleared).
- **AI output citing an ID not in the case file is rejected** → escalated (`server/src/ai/validate.ts`).
- **AI never sets a risk score or changes a rule**; rules change only via an officer-approved backtest.
- **Every automated and officer action is audited** in an append-only table (DB trigger).
- No real funds (testnet), no regulator filing, no customer contact; SARs are drafts an officer approves.

## Results (synthetic dataset: 56 customers, ~8,400 USDC transactions, 6 planted scenarios)

| Metric | Value |
|---|---|
| Recall on planted suspicious cases | **13 / 13** (9 rule + 1 sanctions + 3 mule-ring) |
| False positives | 1 alert on 45 benign customers (`cus_034`) — **removed by backtest** (velocity multiplier 5 → 8, nothing missed) |
| Wrongful auto-clears | **0** |
| Innocent look-alike (family sharing a phone) | not flagged |
| Tests | ~206 (vitest), TypeScript strict |
| Live Circle test | A → B → C testnet transfers: 11 signed webhooks verified, out-of-order events handled |

## Architecture

```
Circle webhooks ─┐                    durable job queue (Postgres jobs table: retries, dead-letter, recover)
Replay history ──┴─▶ ingest ─▶ detect ─▶ screen ─▶ network ─▶ investigate (Gemini) ─▶ notify (Telegram)
                                                                   │
                     Express API ◀── React UI           alerts · cases · ai_analyses · audit_events
                     GitHub Actions cron ─▶ /api/jobs/sweep (hourly) · /api/jobs/digest (08:00 Addis)
```

**Stack:** Node.js 22 + TypeScript + Express 5 · React 19 + Vite · PostgreSQL (Neon; PGlite locally) ·
zod · vitest. **Integrations (all free, no card):** Circle developer-controlled wallets (testnet),
Gemini API (AI Studio), Telegram Bot API, Render, Neon, GitHub Actions.

Code map and walkthrough: **[docs/CODE_GUIDE.md](docs/CODE_GUIDE.md)**.

## Run it locally

```bash
npm install
cp .env.example .env          # all variables are optional locally
npm run demo:reset            # fresh local DB, seed, replay history (deterministic stand-in AI)
npm run dev                   # API + webhooks on :3000 (serves web/dist if built)
npm run dev -w web            # UI with hot reload (proxies /api → :3000)
npm test                      # ~206 tests, in-memory Postgres, no setup
npm run evaluate              # recall / false-positive table
```

With no `DATABASE_URL` the server uses an embedded Postgres (PGlite) in `server/.data/`.
Set `GEMINI_API_KEY` for real AI (`npm run demo:reset:gemini`), `TELEGRAM_BOT_TOKEN` /
`TELEGRAM_CHAT_ID` for notifications, `CIRCLE_API_KEY` for live webhooks. See `.env.example`.

## Deployment

`render.yaml` (one free web service: API + webhooks + UI) · Neon Postgres (`DATABASE_URL`) ·
`.github/workflows/scheduler.yml` (hourly sweep + 08:00 digest; secrets `APP_URL`, `JOBS_SECRET`).
Seed a hosted DB from a workstation: `scripts/reset-db.ts --yes`, `seed`, `replay --bulk --ai gemini`.

## Decisions and known limitations

- **Render instead of Cloud Run / Cloud Scheduler:** GCP required a billing account; the brief
  requires no card. The approved design's fallback is a free container host. The queue sits behind
  a `JobQueue` interface, so Cloud Tasks is a drop-in. Free Render instances sleep after 15 min
  idle; the durable queue resumes work on start-up.
- **Gemini free tier:** Gemini 2.5 Flash isn't available to new keys; 3.x Flash allows 20
  requests/day. The agent uses **3.5 Flash-Lite** (500/day) with Flash as fallback, paces calls,
  retries transient errors and fails safe on quota. A deterministic stand-in (`model=fake`) is
  used for tests and offline runs and is labelled as such.
- **Strict clearance policy:** few auto-clears by design — in AML a wrongful clearance is worse
  than extra human review. Policies are versioned, so they can be relaxed with evidence.
- **Single instance, in-process queue;** multi-instance would need leases or Cloud Tasks.
- **No authentication** (single-officer demo, stated in the UI).
- **Synthetic watchlist** for screening; hosted sanctions APIs were not integrated.
