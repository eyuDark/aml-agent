# Presentation — video script (~6 min)

The brief asks for: problem & thought process → approach & solution design → the agent in action
via the UI → high-level code walkthrough (frontend + backend). Times are targets; speak naturally,
the **bold lines** are the ones worth saying close to verbatim.

---

## 0:00 – 0:40 · The problem

*Screen: the app's Queue page (or a title slide).*

- "I picked a **Level-1 AML transaction-monitoring analyst at a digital wallet**."
- "Every payment is checked by rules. Most alerts are false positives — but each one still needs an
  analyst to pull the history, check sanctions lists, write a narrative, and either clear it or
  draft a suspicious activity report. **Detection is cheap; investigation and documentation are
  the cost.** That's the part I automated."
- "The constraint that shaped everything: **in AML, a wrongly cleared alert is a regulatory
  failure.** So the AI investigates and documents, but it is never allowed to make the final call
  on its own."

## 0:40 – 1:30 · Solution design

*Screen: architecture diagram (docs/CODE_GUIDE.md §3) or just narrate over the Pipeline page.*

- "Payments come in from **Circle's testnet wallets as signed webhooks**, plus a replay of 90 days
  of synthetic history with planted scenarios — same ingest path."
- "Each payment flows through a **durable job queue**: deterministic **rules** → **sanctions
  screening** → **mule-ring detection** on a shared-device graph → **Gemini investigation** →
  **disposition** → **Telegram**."
- "**Rules and policies are pure, versioned functions** — that's what lets me replay history and
  backtest threshold changes."
- "Everything runs on free tiers, no card: Render, Neon Postgres, GitHub Actions as the scheduler,
  Gemini Flash-Lite, Telegram, Circle testnet."

## 1:30 – 4:30 · The agent in action

**1. Queue (15 s)** — *Queue page.*
"Alerts ranked by customer risk × severity, with SLA countdowns. 'Needs officer' are the ones the
agent handed to a human."

**2. Structuring — `cus_046` (45 s)** — *open the case.*
- "Three alerts — structuring, pass-through, velocity — grouped into **one case**."
- Point at the AI panel: "Gemini read the case file and wrote this narrative. Every risk factor
  cites evidence — click a chip — it jumps to the exact transaction."
- "**The AI can only cite IDs that are in the case file; anything else is rejected.**"
- Scroll to SAR: "It drafted a SAR. I edit it and approve with a mandatory note" → approve →
  timeline shows `sar_approved`. "**Every action — the agent's and mine — is in an append-only
  audit log.**"
- Show Telegram: the escalation message for this case.

**3. Rapid pass-through — `cus_049` (20 s)**
"Look at this one: **Gemini said 'needs info', but it's still escalated.** Rapid pass-through is a
known laundering typology, so a deterministic rule sets the floor. **The AI can make an outcome
stricter, never looser.**"

**4. Payroll — `cus_043` (30 s)**
"The opposite case. A salary from a known employer tripped the velocity rule. **Gemini recommends
clear.** But clearing is decided by a deterministic policy — payroll@1 — which needs two prior
paydays on the same day and amount. It finds one. So instead of a SAR, the officer gets a
one-click review with the AI's reasoning already written."
*(Optional: click **Re-run investigation**, wait ~15 s, new analysis appears.)*

**5. Sanctions — `cus_050` (15 s)**
"A payment to 'Ali Hassan Mohamed'; the watchlist has 'Ali Hasan Mohammed' — 98 % name match.
**Potential sanctions matches always go to a human,** whatever the AI says."

**6. Mule ring — `cus_051` (30 s)** — *scroll to Network.*
"Three accounts that each look normal alone. They share one device, receive from many senders
and forward 92 % to the same collector. The agent links them through the identifier graph, raises
**one case for the ring** and drafts a SAR. A family sharing a phone in the same dataset does
**not** fire — they don't forward money."

**7. Backtesting — Rules page (35 s)**
- "Rules change through backtests, not edits. Velocity has one false positive — a merchant's
  weekly supplier payment."
- Set multiplier **50** → Run → red: "too aggressive — it would miss planted cases."
- Set **8** → Run → green: "**removes the false positive, misses nothing.**" → note → Approve →
  "velocity_spike@2 is live, audited. **AI never changes a rule.**"

**8. Live payment (25 s)** — *terminal + Render logs.*
Run `npm run transfer` in `circle-spike` → Render logs show
`[webhook] circle processed` → "Signed by Circle, verified over the raw bytes, deduplicated.
Circle even sends events out of order — a rank guard only lets a payment move forward in its
lifecycle."

**9. Proactive (10 s)** — *GitHub Actions + Telegram digest.*
"Every hour a sweep checks SLAs and retries failed jobs; every morning at 8 a digest lands in
Telegram — computed from the database, not the LLM."

## 4:30 – 6:00 · Code walkthrough

*Screen: VS Code tabs in this order.*

1. **`investigate.ts` → `decide()` (35 s).** "The whole safety model in one function. Mule ring →
   escalate. Sanctions → human. Known typology → escalate. Rejected AI output → escalate. The only
   path to auto-clear: **policy met AND AI says clear.**"
2. **`validate.ts` (15 s).** "zod schema, then every cited evidence ID must be in the case file."
3. **`upsert.ts` (15 s).** "One SQL statement: insert, or update only if the new status is later
   in the lifecycle — race-free, handles out-of-order webhooks."
4. **`rules.ts` (15 s).** "Rules are pure functions — no I/O, no clock. Dedupe keys anchor on
   transaction IDs, so replaying never duplicates. That's why replay, live and backtest agree — a
   test proves replay equals the pure evaluation exactly."
5. **`contract.ts` + `Case.tsx` (15 s).** "Frontend and backend share these types, so an API
   change that would break the UI fails the build. The case view is React — decision bar with a
   mandatory note, the AI memo, the ring graph in plain SVG."

## 6:00 – 6:20 · Close

- "Recall 13 out of 13 planted cases, one false positive that the backtest removes, zero wrongful
  auto-clears, 206 tests, all on free tiers."
- "Trade-offs I chose: a strict clearance policy over more automation, and free-tier limits —
  Gemini is rate-limited, so the agent spaces calls, retries, and **fails safe**: if the model is
  down, alerts stay open."
- "**Would you hire it over a human?** For the first pass — investigation, documentation, SAR
  drafts, ring detection, and a morning briefing — yes. For the final call on suspicious cases,
  it hands a well-prepared file to a human. That's the right split in a regulated job."

---

## Likely follow-up questions (have answers ready)

See `docs/CODE_GUIDE.md` §9. Top three:
- *Can the AI clear an alert?* — Only if the deterministic policy passes too (`decide()`).
- *What if Gemini is down?* — Retries, dead-letter, alert stays open; visible on Pipeline page.
- *Why Render, not Cloud Run?* — GCP required billing; the brief requires no card; the design's
  fallback is a free container host; the queue interface makes Cloud Tasks a drop-in.

---

## 6. Submission email (template)

**To:** kidus@brain3.ai
**Subject:** AI Automation Assignment — AML Alert Analyst Agent (Eyuel Tefera)

> Hi Kidus,
>
> Here is my submission for the AI Automation Assignment: an AI agent that does the work of a
> Level-1 AML transaction-monitoring analyst for a digital wallet.
>
> - **Video (~6 min):** <link>
> - **Live app:** https://aml-agent.onrender.com (free tier — first load can take ~1 min)
> - **Source code:** https://github.com/eyuDark/aml-agent
> - **Docs:** solution design (approved) + README + code guide in `/docs`
>
> Highlights: Circle testnet wallets as a live, signed webhook source; deterministic rules,
> sanctions screening and mule-ring detection; Gemini investigates each case and drafts SARs,
> while a deterministic policy — never the AI — decides clearances; Telegram escalations and a
> scheduled morning digest; backtesting of rule changes. Recall 13/13 on planted scenarios,
> 0 wrongful auto-clears, everything on free tiers with no card.
>
> Free-tier notes: GCP required billing for Cloud Run, so I used the design's fallback (Render +
> Neon + GitHub Actions); Gemini 2.5 Flash isn't available to new keys, so the agent uses
> 3.5 Flash-Lite (500 req/day) with retries and safe failure.
>
> Thanks,
> Eyuel
