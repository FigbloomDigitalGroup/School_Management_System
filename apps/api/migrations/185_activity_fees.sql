-- Activity fees (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 3). Forward-only. No earlier migration is edited.
--   1. activities.fee_id: the fee (finance_fees, source 'activity') an activity is billed under; activities.price_minor: the activity's own price
--      (whole shillings, more than zero) that replaces the fee item's amount for its members. Both are NULL for every activity that exists today.
--   2. "One activity per fee": a learner may be a member of ONE activity of a given fee (the learner picks Karate OR Skating OR Ballet for the
--      activity fee). Activities without a fee, and activities of other fees, are unrestricted. Two guards, both INVOKER triggers under RLS:
--        activity_members_one_per_fee   BEFORE INSERT on activity_members: the activity has a fee and the learner is already a member of ANOTHER
--                                       activity with the same fee -> 23514
--        activities_fee_guard           BEFORE INSERT OR UPDATE OF fee_id on activities: the fee must be an 'activity' fee of the school, and no
--                                       learner of the activity may already be in another activity of that fee -> 23514
--      Both take the same transaction advisory lock per fee, so two requests that would put one learner into two activities of one fee queue on each
--      other instead of both passing. Nothing is backfilled: no existing row changes.
-- All additive. Nothing the CHANGELOG lists as live is removed, renamed or given other arguments or returned columns.

ALTER TABLE activities
  ADD COLUMN fee_id uuid,
  ADD COLUMN price_minor bigint;
ALTER TABLE activities
  ADD CONSTRAINT activities_fee_fk FOREIGN KEY (fee_id, tenant_id) REFERENCES finance_fees (id, tenant_id) ON DELETE RESTRICT,
  -- whole shillings, like a fee item's amount
  ADD CONSTRAINT activities_price_chk CHECK (price_minor IS NULL OR (price_minor > 0 AND price_minor <= 100000000000 AND price_minor % 100 = 0)),
  -- a price only means something under a fee
  ADD CONSTRAINT activities_price_needs_fee_chk CHECK (price_minor IS NULL OR fee_id IS NOT NULL);
CREATE INDEX activities_fee_idx ON activities (tenant_id, fee_id) WHERE fee_id IS NOT NULL;

GRANT UPDATE (fee_id, price_minor) ON activities TO figbloom_app;

-- a member joins an activity: not when they are already in another activity of the same fee
CREATE FUNCTION public.activity_members_one_per_fee() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_fee uuid;
BEGIN
  SELECT a.fee_id INTO v_fee FROM public.activities a WHERE a.id = NEW.activity_id AND a.tenant_id = NEW.tenant_id;
  IF v_fee IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('activity-fee:' || v_fee::text, 0));
  IF EXISTS (
    SELECT 1
      FROM public.activity_members m
      JOIN public.activities o ON o.id = m.activity_id AND o.tenant_id = m.tenant_id
     WHERE m.tenant_id = NEW.tenant_id AND m.learner_id = NEW.learner_id
       AND o.fee_id = v_fee AND o.id <> NEW.activity_id
  ) THEN
    RAISE EXCEPTION 'the learner is already in another activity of this fee'
      USING ERRCODE = '23514', CONSTRAINT = 'activity_members_one_per_fee';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER activity_members_one_per_fee BEFORE INSERT ON activity_members
  FOR EACH ROW EXECUTE FUNCTION public.activity_members_one_per_fee();

-- an activity is linked to a fee: an 'activity' fee, and the members it already has must not be in another activity of that fee
CREATE FUNCTION public.activities_fee_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.fee_id IS NULL OR (TG_OP = 'UPDATE' AND NEW.fee_id IS NOT DISTINCT FROM OLD.fee_id) THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.finance_fees f WHERE f.id = NEW.fee_id AND f.tenant_id = NEW.tenant_id AND f.source = 'activity') THEN
    RAISE EXCEPTION 'an activity can only be linked to an activity fee of its school' USING ERRCODE = '23514', CONSTRAINT = 'activities_fee_source';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('activity-fee:' || NEW.fee_id::text, 0));
    IF EXISTS (
      SELECT 1
        FROM public.activity_members m
        JOIN public.activity_members x ON x.tenant_id = m.tenant_id AND x.learner_id = m.learner_id AND x.activity_id <> m.activity_id
        JOIN public.activities o ON o.id = x.activity_id AND o.tenant_id = x.tenant_id
       WHERE m.tenant_id = NEW.tenant_id AND m.activity_id = NEW.id AND o.fee_id = NEW.fee_id
    ) THEN
      RAISE EXCEPTION 'a learner of this activity is already in another activity of this fee'
        USING ERRCODE = '23514', CONSTRAINT = 'activity_members_one_per_fee';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER activities_fee_guard BEFORE INSERT OR UPDATE OF fee_id ON activities
  FOR EACH ROW EXECUTE FUNCTION public.activities_fee_guard();

DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['activity_members_one_per_fee()', 'activities_fee_guard()']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM figbloom_app', f);
  END LOOP;
END $$;
