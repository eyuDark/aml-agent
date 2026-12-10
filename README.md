# AML Alert Analyst Agent

An AI analyst for a digital wallet: it watches every payment, runs deterministic AML rules, uncovers
money-mule networks, investigates alerts with Gemini, auto-clears only documented false positives and
hands compliance officers a risk-ranked queue with the SAR already drafted.

See `HANDOFF.md` for full context and remaining work, `PLAN.md` for the build plan, and `docs/solution-design-v2.docx` for the approved design.

## Quick start

```bash
npm install
npm test              # unit + dataset tests (embedded Postgres, no setup needed)
npm run generate      # writes server/data/generated/dataset.json and labels.json
npm run evaluate      # rule recall and false positives against the labelled scenarios
```

Requires Node.js 22+. Copy `.env.example` to `.env` for integrations; with no `DATABASE_URL`
the server uses an embedded Postgres (PGlite) stored in `.data/`.

## Status

- [x] Schema and migrations (Postgres / PGlite)
- [x] Labelled synthetic dataset (56 customers, ~8,400 transactions, 6 scenarios)
- [x] Rules engine: structuring, velocity spike, rapid pass-through (100% recall on planted cases)
- [ ] Ingestion: Circle webhooks, replay source, pipeline
- [ ] Screening, AI investigation, disposition
- [ ] Web UI, Telegram, risk score, network detection, backtesting, deployment
