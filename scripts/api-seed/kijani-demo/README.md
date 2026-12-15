# Kijani Ridge demo seeder

Fills the **Kijani Ridge Academy** demo school (slug `kijani-ridge`) with the records a living school has (parents, fees and
payments, timetables, exams and report cards, homework, announcements, clubs, behaviour, sick bay, leave, visitors, buses,
stock), **through the school's own API, as its head teacher**. So the API's tenant, permission and audit rules apply to every
row. It is a tool for the demo school only: it refuses any other school.

```
# local rehearsal (a throwaway API; see "Rehearse first")
API_URL=http://127.0.0.1:4371 DEMO_ADMIN_PASSWORD=... DEMO_STEP_CODE=123456 \
  npx tsx scripts/api-seed/kijani-demo/run.ts [--only people,fees] [--list]

# a real API: both are required
API_URL=https://... DEMO_ADMIN_PASSWORD=... DEMO_STEP_CODE=123456 KIJANI_DEMO_CONFIRM=yes \
  npx tsx scripts/api-seed/kijani-demo/run.ts --allow-remote
```

`DEMO_ADMIN_EMAIL` defaults to `head@kijaniridge.sc.ke`. The head teacher is asked for a two-step code: `DEMO_STEP_CODE` (the fixed
six-digit demo code, migration 171) or `DEMO_TOTP_SECRET` (an authenticator key). The password and code are never printed.

## Safety (what `guard.ts` enforces on every request, whatever a module does)

- Additive. Never deletes (no `DELETE`), and the modules never edit or remove a row that is already there.
- Writes go to one school only, the one verified as "Kijani Ridge Academy" / `kijani-ridge` before the first write.
- Sends nothing to anyone: no invitations, accounts, password calls, M-Pesa prompts, "send invoice / report card", chat or
  notification calls. Announcements may use only the `in_app` channel (the API default would also push).
- No real contact detail: an e-mail is `null` or ends in `@kijaniridge-demo.invalid`; a phone is `null` or `+254 000 NNN NNN`
  (no Kenyan number starts with 0 after 254, so none can reach a person).
- The run lists every kind of write call it used, so a reviewer can see the whole surface before a real run.

## Re-running

Every module reads what is there and creates only what is missing, with stable choices (`ctx.rnd`) so the same learner is the
same learner on every run. A second run prints "0 added" everywhere. A failed step is reported and the run goes on; fix it and run
again.

## Rehearse first

The first real run was rehearsed on a throwaway local copy of the live school (a fresh Postgres, the API built from the same
commit, the school loaded with `scripts/supabase-to-api`, the head teacher's login made with `apps/api/scripts/demo-logins.mjs`),
then run twice: the second run changed nothing.

## Writing a module

`modules/<name>.ts` exports a `DemoModule` (`name`, `about`, `run(ctx)`); `modules/index.ts` lists them in run order. `ctx` (see
`lib.ts`) holds the verified school, the term the data lives in (`ctx.term`: the current real term, which may already be over:
**date everything inside it**, `ctx.schoolDays` are its teaching days up to today), classes, subjects, staff, learners, who is in
which class, teaching assignments, and helpers (`list`, `pool`, `rnd`, `pick`, `step`, `refresh`). Use the typed client for writes
(`ctx.client.post("/v1/tenants/{tenantId}/...", { ...ctx.t, body })`) so `tsc` checks every body against the API's schema:

```
npx tsc -p scripts/api-seed/kijani-demo/tsconfig.json
npx vitest run scripts/api-seed/kijani-demo
```
