# Recording Preparation — checklist

Do this top to bottom ~20 minutes before you hit record. Target video: **~6 minutes**
(4 min demo + 2 min code). Deadline: **Fri 11 Dec 2026, 23:59 (UTC+3)** — email to kidus@brain3.ai.

---

## 1. State of the system (already done — just know it)

| Thing | State |
|---|---|
| App | **https://aml-agent.onrender.com** (Render free; API + webhooks + UI) |
| Database | Neon Postgres, freshly replayed with **real Gemini** (`gemini-3.5-flash-lite`, prompt v2) |
| Data | 56 customers · 8,435 transactions · 23 alerts · 15 cases · 13 Telegram messages |
| Scheduler | GitHub Actions: hourly sweep, 08:00 Addis digest (`Actions → scheduler`) |
| Gemini quota | Flash-Lite 500/day; ~25 used today → plenty for on-camera re-runs |
| Code | `main` on github.com/eyuDark/aml-agent · 206 tests green |

Expected outcomes you'll show:

| Customer | Story | Disposition |
|---|---|---|
| `cus_046` | structuring (3 alerts, 1 case) | escalated + SAR |
| `cus_049` | rapid pass-through — **AI said needs_info, rule escalated anyway** | escalated + SAR |
| `cus_043` | payroll — **AI says clear, policy keeps a human** | human review |
| `cus_034` | merchant false positive — AI clear, policy not met | human review |
| `cus_050` | sanctions near-match (0.98) | human review |
| `cus_051–053` | mule ring, one case | escalated + SAR |

---

## 2. 20 minutes before

1. **Wake Render** (free tier sleeps after 15 min idle; first hit ~30–60 s):
   open https://aml-agent.onrender.com and wait for the queue to load. Keep this tab open; click
   around every few minutes so it doesn't sleep.
2. **Telegram:** delete old test messages in AML-Notify so only the 13 current case messages
   (+ digest) remain. Keep Telegram Desktop open beside the browser.
3. **Render logs tab:** dashboard.render.com → aml-agent → **Logs** (for the live Circle moment).
4. **GitHub tab:** github.com/eyuDark/aml-agent/actions → *scheduler* (to show the cron + a green run).
5. **Terminal** in `~/Work/Personal/circle-spike` (for `npm run transfer`). Run nothing yet.
6. **Editor (VS Code)** with these files open in tabs, in this order:
   1. `server/src/pipeline/workers/investigate.ts` (scroll to `decide()`)
   2. `server/src/ai/validate.ts`
   3. `server/src/ingest/upsert.ts` (rank-guard SQL)
   4. `server/src/rules/rules.ts` (`velocitySpike`)
   5. `server/src/api/contract.ts` (shared types)
   6. `web/src/pages/Case.tsx` (top: decision bar / AI panel)
7. **Find the case URLs** (click from the queue once so they're in browser history):
   `cus_046`, `cus_049`, `cus_043`, `cus_050`, `cus_051`. Note them on paper.
8. **Rules page:** open once — check `velocity_spike` shows **@1 active**. (If you rehearse the
   backtest approve, it becomes @2 — then rehearse with "Run backtest" only, don't approve.)
9. **Screen:** browser zoom 110–125 %, hide bookmarks bar, close noisy apps, Do Not Disturb on,
   1920×1080, mic check.

---

## 3. Dry run (5 min, no recording)

- Open `cus_043` → **Re-run investigation** once → wait ~15 s → AI panel shows a new
  `gemini-3.5-flash-lite` analysis. (Proves Gemini works today.)
- Rules → velocity_spike → set `multiplier` = 8 → **Run backtest** → verdict green
  "Removes 1 false positive, misses nothing". **Don't approve** (save it for the take).
- Don't run the Circle transfer yet.

---

## 4. If something goes wrong on camera

| Problem | What to do / say |
|---|---|
| Render loading page (~1 min) | "Free tier spins down after 15 minutes; the durable queue resumes on start-up." Cut it in editing. |
| Gemini 503 / slow on re-run | Show the Render log line: "Model overloaded — the job retries; the alert stays **open**. AI failure never clears anything." Move on. |
| Circle transfer slow | Webhooks arrive within ~5–20 s; show Pipeline page webhook counts. If nothing in 60 s, skip and show the logs from earlier — it's the same path. |
| Telegram message doesn't arrive | Show the existing 13 messages; mention notifications are idempotent per case. |
| You approved the backtest during rehearsal | Show the version history (@1 → @2) as the "approve" result; that's fine. |

---

## 5. Numbers to have on a sticky note

- Recall **13/13** planted cases · **1** false positive (cus_034) → removed by backtest 5→8 · **0** wrongful auto-clears
- **206** tests · TypeScript strict · ~8,400 tx / 90 days / 56 customers
- Live Circle: signed ECDSA webhooks, out-of-order events handled by a rank guard
- Free tier everywhere, no credit card: Render · Neon · GitHub Actions · Gemini Flash-Lite (500/day) · Telegram · Circle testnet

---

## 6. After recording

1. Upload the video (YouTube unlisted / Google Drive "anyone with link").
2. Send the email (template in `docs/PRESENTATION.md` §6).
3. Afterwards: rotate the **Neon password**, the **Circle API key**, and set a longer **JOBS_SECRET**.
