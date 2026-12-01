-- Forward-only. Migrations 001-135 are not edited. Two indexes for the school-wide sick bay visit list and dose record list
-- (docs/SICK-BAY-LISTS.md). No table, column, grant, policy or function changes.
--
-- GET .../health/sick-bay/visits and GET .../health/medications/administrations read ONE school's rows for a range of days, newest
-- first, with a keyset cursor on (time, id). Every existing index on these tables leads with (tenant_id, learner_id, ...) or is
-- the partial board index (open visits only), so the planner read the whole table, every school's rows, to find one school's
-- week. Measured on a throwaway PostgreSQL 16 with a one-week range and a page of 51: 800,000 visits (two schools) 104 ms, and
-- 600,000 dose records (two schools) 64 ms, both parallel sequential scans that grow with the whole platform; with these indexes
-- the same reads are index range scans of 0.07 ms and 0.27 ms, and the second page of a cursor is the same scan.

CREATE INDEX sick_bay_visits_tenant_time_idx ON sick_bay_visits (tenant_id, time_in DESC, id DESC);

CREATE INDEX mar_tenant_scheduled_idx ON medication_administration_records (tenant_id, scheduled_for DESC, id DESC);
