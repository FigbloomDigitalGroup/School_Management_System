-- Fills the morning attendance register for every school weekday of the demo term, straight into the THROWAWAY load-test
-- database (the API takes one row per request and seeds this at about 19 rows a second; this is 66,000 rows in seconds).
-- Local only: connects as the database superuser, so row-level security does not apply. Run after scripts/load/seed.ts:
--   docker exec -i zza4-pg psql -U postgres -d figbloom_api -v ON_ERROR_STOP=1 -v term=<termId from test-results/load/users.json> \
--     < scripts/load/attendance-history.sql
INSERT INTO public.attendance (tenant_id, learner_id, class_id, term_id, taken_by, taken_on, mark, marked_at)
SELECT m.tenant_id, m.learner_id, m.class_id, :'term'::uuid, (SELECT id FROM public.users WHERE email = 'principal@alliance.sc.ke'), d::date,
       CASE WHEN r.h < 0.06 THEN 'absent' WHEN r.h < 0.10 THEN 'late' ELSE 'present' END, d::date + time '07:45'
FROM public.class_memberships m
CROSS JOIN (SELECT g AS d FROM generate_series('2026-01-12'::date, '2026-03-27'::date, '1 day') g WHERE extract(isodow FROM g) < 6) days
CROSS JOIN LATERAL (SELECT random() AS h) r
WHERE m.active
ON CONFLICT (learner_id, taken_on) DO NOTHING;
ANALYZE public.attendance;
