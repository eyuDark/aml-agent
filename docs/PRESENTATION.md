# Presentation — video script (~6 min)

Written the way you'd say it. Don't read it word for word — glance at it, then talk. Text in
*[brackets]* is what to do on screen. Pauses are fine; you can cut them later.

---

## 1. Intro and the problem (~40 s)

*[Queue page open on aml-agent.onrender.com]*

> Hi, I'm Eyuel. For this assignment I built an AI agent that does the job of a first-line
> anti-money-laundering analyst at a digital wallet.
>
> Here's the problem. Every wallet runs rules on its payments, and those rules fire a lot. Most of
> the alerts turn out to be nothing — but someone still has to open each one, look at the
> customer's history, check sanctions lists, write up what they found, and either close it or
> draft a suspicious activity report. So the expensive part isn't spotting the alert. It's the
> investigation and the paperwork. That's what I automated.
>
> One thing shaped every decision: in AML, closing an alert that should have been reported is a
> real regulatory problem. So the AI investigates and writes things up — but it never gets the
> final say on its own.

## 2. How it's built (~50 s)

*[Stay on the queue, or open docs/CODE_GUIDE.md §3 for the diagram]*

> Payments come in two ways. Live ones come from Circle's testnet wallets as signed webhooks.
> And to have something realistic to work with, I generated ninety days of wallet history — about
> eight and a half thousand transactions — with a few known cases hidden in it: structuring, a
> mule ring, a sanctions near-match, and some innocent look-alikes.
>
> Both go through the same pipeline. First, plain rules flag anything unusual. Then the
> counterparties get screened against a watchlist, and a graph check looks for accounts that are
> linked — say, sharing a device. If something's flagged, the agent builds a case file and Gemini
> investigates it. Then a fixed set of rules decides what happens next, and Telegram gets told.
>
> The rules are plain functions with version numbers, which means I can replay history through
> them — and test a change before it goes live.
>
> And it all runs on free tiers, no credit card: Render, Neon for Postgres, GitHub Actions as the
> scheduler, Gemini, Telegram and Circle's testnet.

## 3. Demo (~3 min)

**The queue** *[Queue page]*
> This is the officer's queue. It's sorted by how risky the customer is and how serious the alert
> is, and each one has a countdown to its deadline. The ones marked "Needs officer" are cases the
> agent decided a person should look at.

**Structuring** *[search `cus_046`, open it]*
> This customer made a few transfers just under the reporting limit and then moved the money out.
> Three rules fired, and the agent grouped them into one case.
>
> *[AI panel]* Gemini read the case file and wrote this summary. Every point it makes is tied to
> evidence — if I click this, it takes me straight to the transaction it's talking about. And it
> can only point at things that are actually in the case. If it makes something up, the whole
> answer gets thrown out.
>
> *[SAR section]* It also drafted the report. I can edit it, and I have to leave a note when I
> approve. *[approve]* And that's recorded here in the timeline — everything the agent does and
> everything I do ends up in a log that can't be edited.
>
> *[Telegram]* The compliance channel got pinged when this was escalated.

**Pass-through** *[search `cus_049`]*
> This one's interesting. Gemini said "needs more info" — but the case is escalated anyway. Money
> in and straight back out is a known laundering pattern, so a rule makes that call, not the
> model. The AI can make an outcome stricter. It can't make it softer.

**Payroll** *[search `cus_043`]*
> And here's the opposite. This person got their salary, and because it's a big jump compared to
> a normal day, the volume rule fired. Gemini looked at it and said, "this is a salary, it's
> fine." But the AI doesn't get to close it. Closing is decided by a fixed policy — it wants to
> see the same employer pay at least twice before, around the same day, about the same amount.
> It only finds one. So instead of a report, the officer gets a quick review with the reasoning
> already written for them.
>
> *[Re-run investigation, wait ~15 s]* I can also ask the agent to look again — it rebuilds the
> case and Gemini writes a fresh analysis.

**Sanctions** *[search `cus_050`]*
> This customer paid "Ali Hassan Mohamed". The watchlist has "Ali Hasan Mohammed" — different
> spelling, 98 percent match. Anything that might be a sanctions hit always goes to a person, no
> matter what the AI says.

**Mule ring** *[search `cus_051`, scroll to Network]*
> These three accounts look completely normal one by one. But they're all on the same device,
> they get money from lots of different people, and they forward almost all of it to one wallet.
> The agent connects them, opens a single case for the whole ring, and drafts a report.
> In the same data there's a family sharing a phone — that one doesn't get flagged, because
> they're not passing money through.

**Changing a rule** *[Rules page → velocity_spike]*
> Rules don't get edited directly. Right now the volume rule flags one merchant who pays a
> supplier every week — a false positive. *[multiplier 50 → Run backtest]* If I crank it up too
> far, the backtest tells me I'd miss real cases. *[multiplier 8 → Run backtest]* At eight, it
> drops that false positive and still catches everything. *[note → Approve]* So I approve it, and
> it becomes version two — logged, with my note. The AI never touches the rules.

**A live payment** *[terminal: `npm run transfer` in circle-spike, then Render logs]*
> Now a real payment on Circle's testnet. *[wait]* There it is — the webhook came in, the
> signature checked out, and it went through the same pipeline. Circle sometimes sends these
> events out of order, so the system only lets a payment move forward in its lifecycle, never
> back.

**The scheduled side** *[GitHub Actions run, then the Telegram digest]*
> And it doesn't just wait for me. Every hour it checks deadlines and retries anything that
> failed, and every morning at eight it posts a summary to Telegram — straight from the
> database, not written by the AI.

## 4. Code walkthrough (~1.5 min)

*[VS Code, tabs in order]*

**`investigate.ts` → `decide()`**
> If you only look at one function, it's this one. It's the whole safety model. A mule ring
> always escalates. A possible sanctions hit always goes to a person. Known laundering patterns
> always escalate. If the AI's answer doesn't check out, it escalates. And the only way anything
> gets closed automatically is if the policy passes *and* the AI agrees.

**`validate.ts`**
> This is where the AI's answer gets checked — the shape of it, and then every piece of evidence
> it cites has to exist in the case.

**`upsert.ts`**
> This is how out-of-order webhooks are handled. It's one SQL statement: insert the payment, or
> update it — but only if the new status is further along than the one we already have.

**`rules.ts`**
> The rules don't touch the database or the clock, so the same history always gives the same
> alerts. There's a test that replays everything and checks it matches exactly.

**`contract.ts` and `Case.tsx`**
> The frontend and backend share these types, so if I change the API in a way that would break
> the UI, the build fails. And this is the case page in React — the decision bar, the AI summary,
> the ring graph.

## 5. Wrap-up (~25 s)

> So, where it ended up: it catches all thirteen of the planned cases, it has one false positive
> that the backtest gets rid of, and it never closed anything it shouldn't have. About two hundred
> tests, all on free tiers.
>
> I made a couple of deliberate trade-offs. The rule for closing cases is strict, so more things
> go to a person — in this job that's the right side to err on. And Gemini's free tier is
> limited, so the agent paces itself, retries, and if the model's down, the alert simply stays
> open.
>
> Would I hire it over a person? For the first pass — investigating, writing it up, drafting
> reports, spotting rings, the morning summary — yes. For the final call on something suspicious,
> it hands a person a case that's already done. In a regulated job, I think that's the right
> split. Thanks for watching.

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
