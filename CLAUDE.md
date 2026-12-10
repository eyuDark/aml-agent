# Agent instructions

Start with `HANDOFF.md` (full context, safety rules, integration facts, remaining milestones),
then `PLAN.md`. Work milestone by milestone in the order given (M4 first).

- Commands (from repo root): `npm install`, `npm test`, `npm run evaluate`; type-check with
  `npx tsc --noEmit` in `server/`. Keep both green after every change.
- ESM TypeScript: relative imports end in `.js`. Money = integer minor units. Rules stay pure.
- Never weaken the safety rules in HANDOFF.md §1 (AI cannot clear alerts; sanctions and network
  alerts always go to a human; failures leave alerts open; everything audited).
- Don't commit secrets, `.env`, `.data/` or generated data. Add new env vars to `.env.example`.
- New schema changes go in a new migration file (`002_*.sql`), never by editing `001_core.sql`.
- Before using an external API (Gemini model name, Cloud Tasks, screening providers), check its
  current docs; versions in this repo are recent (Express 5, zod 4, vitest 5, TypeScript 7).
