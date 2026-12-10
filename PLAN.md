# AML Alert Analyst Agent — Build Plan

Deadline: **Friday 11 December 2026, 23:59** (submission email to Kidus with video, code and docs).
Source of truth for scope: *AML Alert Analyst Agent — Solution Design v2* (section 11, build order).

The rule for the whole build: **every milestone ends in something demonstrable.** If time runs out,
we cut from the bottom of the list, never leave a half-built layer in the middle.

## Repository layout

```
aml-agent/
  server/                 Node.js + TypeScript + Express API and pipeline workers
    src/
      db/                 connection (pg for Neon, PGlite locally), migrations, repositories
      domain/             types shared by rules, network, risk, investigation
      rules/              pure rule functions + registry + versioned config
      synthetic/          seeded dataset generator with labelled scenarios
      ingest/             webhook handlers (Circle, Chapa), replay source, TransactionSource
      pipeline/           JobQueue interface, Cloud Tasks + in-process implementations, workers
      screening/          ScreeningProvider adapters + synthetic watchlist
      network/            identifier graph, cluster detection
      risk/               risk score components and events
      ai/                 case builder, Gemini investigator, schema validation
      disposition/        clearance policies, SAR drafts
      notify/             Telegram
      backtest/           replay + diff
      api/                Express routes
    test/                 vitest
    scripts/              generate data, evaluate rules, seed, replay
  web/                    React + TypeScript + Vite UI
  PLAN.md
  README.md
```

## Milestones

| # | Milestone | Done when | Est. |
|---|---|---|---|
| **Day 1 — Thursday 10 Dec** ||||
| M1 | Scaffold, schema, local DB (PGlite) | `npm test` runs; migrations apply cleanly | 1 h |
| M2 | Synthetic dataset with labelled scenarios | generator is deterministic (seeded); scenario labels file written | 1 h |
| M3 | Rules engine (structuring, velocity, pass-through) | eval script: 100% recall on planted suspicious cases, false-positive rate reported | 1.5 h |
| M4 | Ingestion + pipeline (replay source, Circle webhook, JobQueue, workers) | replayed history and a live Circle transfer both produce alerts; out-of-order events handled | 2 h |
| M5 | Screening adapter + synthetic watchlist + potential-match alert | sanctions near-match always reaches a human | 1 h |
| M6 | Gemini investigation with schema validation + clearance policies | payroll false positive auto-clears with policy version; structuring escalates with SAR draft | 2 h |
| **Day 2 — Friday 11 Dec** ||||
| M7 | Web UI: risk-ranked queue, case view, SAR approval, audit trail | officer can approve a SAR end to end in the browser | 2.5 h |
| M8 | Telegram escalations + morning digest + scheduler endpoints | escalation and digest arrive on Telegram | 1 h |
| M9 | Risk score + mule-network detection + graph view | ring of 3 detected, family cluster not; graph visible in case view | 2 h |
| M10 | Backtesting + rule performance screen | replay with current config reproduces live alerts exactly | 1.5 h |
| M11 | Deploy (Cloud Run + Cloud Tasks + Scheduler, or fallback) | public URL works; scheduler jobs fire | 1 h |
| M12 | Demo dataset run, video recording, README, submission | email sent before 23:59 | 2 h |

**Cut line if behind schedule:** M10 → M11 (run locally with tunnel) → graph polish in M9.
Core (M1–M8) is never cut.

## Engineering rules

- Money is integer minor units (`number`, asserted safe integer). USDC = 6 decimals.
- Rules are pure functions of `(customer, transactions, config, asOf)`. No I/O, no clock reads.
  This is what makes backtesting and tests trustworthy.
- AI never authorises a clearance, never sets a risk score, never changes a rule.
- Every automated action writes an `audit_events` row with policy/rule version and evidence.
- Every webhook: verify signature → store delivery once → apply state only if later in lifecycle.
- No secrets in git. `.env` is local only; `.env.example` documents every variable.

## Integration facts (validated in the Circle spike, 9 Dec)

- Events arrive out of order (COMPLETE before QUEUED) → `status_rank` guard.
- Sender outbound and receiver inbound have different IDs, same `txHash` → payment key = txHash.
- ~4 outbound events + 1 inbound per transfer → dedupe on `notificationId`.
- `networkFee` separate → `fee_minor` column.
- USDC can appear under two token entries → filter on configured USDC `tokenId`.
