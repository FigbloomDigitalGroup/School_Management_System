-- Forward-only. Migrations 001-138 are not edited. Taking a child's mark back on a trip (W2.5, docs/FLEET-READS.md).
--
-- The three reads of the slice (a route's stops, a route's riders, who drives which vehicle) need no database change: the tables, the
-- indexes and the grants are all there. This migration is only for "undo" on the driver's list.
--
-- trip_events (086) is an append-only ledger: the application has SELECT and INSERT and nothing else, one boarding, one drop-off and one
-- no-show per child per trip (trip_events_learner_once), and a guard trigger refuses a boarding after a no-show. So a child marked "got
-- off" or "not here" by a mis-tap could never be marked again. The live Supabase app lets the driver tap "Undo" on exactly those two
-- marks (got off -> back on the bus, not here -> waiting again) and allows no undo of "on the bus". This migration does the same, and
-- keeps the ledger append-only:
--
--   * trip_event_corrections: one row per mark taken back (the event, the child, the kind, who, in which role, when). INSERT and SELECT
--     only. The original event is never updated or deleted; it stays in trip_events for the school's records. A mark that has a
--     correction no longer counts: it is not the child's state, it is not "done" for the guard and the readers.
--   * trip_events.mark_round: which turn of the same mark this is for the child on this trip (0 for the first, then one more for every
--     time that kind of mark was taken back). The guard sets it, from the corrections. It lets the child be marked again: the unique
--     index trip_events_learner_once now says one event per (trip, child, kind, round), so a second "got off" after a take-back is a
--     new row, and a duplicate tap in the same round is still refused by the index (and answered as a replay by the API).
--   * trip_events_guard() is replaced (CREATE OR REPLACE, same signature, not a definer, same search_path): everything it checked is
--     kept; the only change is that a no-show that was taken back no longer blocks a boarding, and it sets mark_round.
--   * trip_event_corrections_guard(): the correction must be of a "got off" or a "not here" event of the same trip and child, and the
--     trip must still be active ("taken back while the trip is in progress").
--
-- No SECURITY DEFINER function is added, no policy calls has_perm, and no grant is widened: the new table is SELECT, INSERT only and the
-- existing tables keep exactly the grants they had. transport_fanout_notifications (a definer) is NOT changed: it reads "boarded"
-- events only (for the "bus arrived at school" notice), and a boarding is never taken back.

-- ================================================================ trip_event_corrections

CREATE TABLE trip_event_corrections (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  trip_id           uuid NOT NULL,
  -- the mark that was taken back; one correction per event, ever
  event_id          uuid NOT NULL,
  learner_id        uuid NOT NULL,
  -- the kind of the mark taken back (copied from the event; the guard checks they agree)
  event_type        text NOT NULL,
  corrected_by      uuid REFERENCES users (id) ON DELETE SET NULL,
  -- who did it: the driver of the trip, or the office (resource.transport.write); the user may go, the role stays
  corrected_by_mode text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT trip_event_corrections_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT trip_event_corrections_event_uniq UNIQUE (event_id),
  CONSTRAINT trip_event_corrections_trip_fk FOREIGN KEY (trip_id, tenant_id) REFERENCES trips (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT trip_event_corrections_event_fk FOREIGN KEY (event_id, tenant_id) REFERENCES trip_events (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT trip_event_corrections_learner_fk FOREIGN KEY (learner_id, tenant_id) REFERENCES learners (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT trip_event_corrections_type_chk CHECK (event_type IN ('learner_alighted', 'learner_not_boarded')),
  CONSTRAINT trip_event_corrections_mode_chk CHECK (corrected_by_mode IN ('driver', 'office'))
);

-- A trip's corrections in time order (the trip detail), the count a guard makes per (trip, child, kind), the learner foreign key, and
-- the ON DELETE SET NULL user column (as in 027: without an index each user deletion would scan the table).
CREATE INDEX trip_event_corrections_trip_idx ON trip_event_corrections (tenant_id, trip_id, created_at, id);
CREATE INDEX trip_event_corrections_mark_idx ON trip_event_corrections (trip_id, learner_id, event_type);
CREATE INDEX trip_event_corrections_learner_idx ON trip_event_corrections (learner_id, tenant_id);
CREATE INDEX trip_event_corrections_by_idx ON trip_event_corrections (corrected_by) WHERE corrected_by IS NOT NULL;

ALTER TABLE trip_event_corrections ENABLE ROW LEVEL SECURITY;
ALTER TABLE trip_event_corrections FORCE ROW LEVEL SECURITY;

CREATE POLICY trip_event_corrections_tenant ON trip_event_corrections
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY trip_event_corrections_owner ON trip_event_corrections
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'trip_event_corrections'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'trip_event_corrections'
  ));

-- Append-only, like the ledger it corrects: no UPDATE (not even a column), no DELETE.
GRANT SELECT, INSERT ON trip_event_corrections TO figbloom_app;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON trip_event_corrections FROM figbloom_app;
REVOKE ALL ON trip_event_corrections FROM figbloom_worker;

-- ================================================================ trip_events.mark_round

-- Which turn of this mark it is. Set by trip_events_guard() from the corrections (the application cannot choose it), 0 for every row
-- that exists today and for every event that is not a child's mark. The column is covered by the INSERT grant the table already has.
ALTER TABLE trip_events ADD COLUMN mark_round integer NOT NULL DEFAULT 0;
ALTER TABLE trip_events ADD CONSTRAINT trip_events_mark_round_chk CHECK (mark_round >= 0);

DROP INDEX public.trip_events_learner_once;
CREATE UNIQUE INDEX trip_events_learner_once ON trip_events (trip_id, learner_id, event_type, mark_round) WHERE learner_id IS NOT NULL;

-- ================================================================ guards

-- 086's guard, unchanged except for the two marked lines: a no-show that was taken back does not count against a boarding, and
-- mark_round is set. ("Boarded" is never taken back, and a drop-off that was taken back leaves the boarding in place, so the other
-- checks need no change.)
CREATE OR REPLACE FUNCTION public.trip_events_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  t public.trips%ROWTYPE;
BEGIN
  SELECT * INTO t FROM public.trips WHERE id = NEW.trip_id AND tenant_id = NEW.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Trip not found' USING ERRCODE = '23503';
  END IF;
  -- terminal events are written in the same transaction that closes the trip
  IF NEW.event_type NOT IN ('trip_completed', 'trip_cancelled') AND t.status <> 'active' THEN
    RAISE EXCEPTION 'The trip is not active' USING ERRCODE = '23514';
  END IF;
  IF NEW.event_type = 'school_arrived' AND t.direction <> 'to_school' THEN
    RAISE EXCEPTION 'school_arrived is only valid on a to_school trip' USING ERRCODE = '23514';
  END IF;
  IF NEW.stop_id IS NOT NULL AND (t.route_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.route_stops s WHERE s.id = NEW.stop_id AND s.tenant_id = NEW.tenant_id AND s.route_id = t.route_id)) THEN
    RAISE EXCEPTION 'The stop does not belong to the trip route' USING ERRCODE = '23514';
  END IF;
  IF NEW.learner_id IS NOT NULL THEN
    IF t.route_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM public.learner_transport lt
          WHERE lt.learner_id = NEW.learner_id AND lt.tenant_id = NEW.tenant_id AND lt.route_id = t.route_id) THEN
      RAISE EXCEPTION 'The learner is not assigned to this trip route' USING ERRCODE = '23514';
    END IF;
    IF NEW.event_type = 'learner_alighted' AND NOT EXISTS (
         SELECT 1 FROM public.trip_events b
          WHERE b.trip_id = NEW.trip_id AND b.learner_id = NEW.learner_id AND b.event_type = 'learner_boarded') THEN
      RAISE EXCEPTION 'A learner cannot be dropped off before boarding' USING ERRCODE = '23514';
    END IF;
    -- CHANGED: only a no-show that has not been taken back blocks a boarding.
    IF NEW.event_type = 'learner_boarded' AND EXISTS (
         SELECT 1 FROM public.trip_events b
          WHERE b.trip_id = NEW.trip_id AND b.learner_id = NEW.learner_id AND b.event_type = 'learner_not_boarded'
            AND NOT EXISTS (SELECT 1 FROM public.trip_event_corrections c WHERE c.event_id = b.id AND c.tenant_id = b.tenant_id)) THEN
      RAISE EXCEPTION 'The learner was already recorded as not boarded' USING ERRCODE = '23514';
    END IF;
    IF NEW.event_type = 'learner_not_boarded' AND EXISTS (
         SELECT 1 FROM public.trip_events b
          WHERE b.trip_id = NEW.trip_id AND b.learner_id = NEW.learner_id AND b.event_type IN ('learner_boarded', 'learner_alighted')) THEN
      RAISE EXCEPTION 'The learner already boarded this trip' USING ERRCODE = '23514';
    END IF;
    -- NEW: the turn of this mark = how many times this kind of mark was taken back for this child on this trip.
    NEW.mark_round := (
      SELECT count(*)::integer FROM public.trip_event_corrections c
       WHERE c.trip_id = NEW.trip_id AND c.tenant_id = NEW.tenant_id AND c.learner_id = NEW.learner_id AND c.event_type = NEW.event_type);
  ELSE
    NEW.mark_round := 0;
  END IF;
  RETURN NEW;
END;
$$;

-- A correction is of a "got off" or a "not here" event of the same trip and child, and only while the trip is active.
CREATE FUNCTION public.trip_event_corrections_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  e public.trip_events%ROWTYPE;
  t public.trips%ROWTYPE;
BEGIN
  SELECT * INTO e FROM public.trip_events WHERE id = NEW.event_id AND tenant_id = NEW.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Trip event not found' USING ERRCODE = '23503';
  END IF;
  IF e.trip_id IS DISTINCT FROM NEW.trip_id THEN
    RAISE EXCEPTION 'The event does not belong to this trip' USING ERRCODE = '23514';
  END IF;
  IF e.event_type NOT IN ('learner_alighted', 'learner_not_boarded') THEN
    RAISE EXCEPTION 'Only a child''s drop-off or not-boarded mark can be taken back' USING ERRCODE = '23514';
  END IF;
  IF NEW.learner_id IS DISTINCT FROM e.learner_id OR NEW.event_type IS DISTINCT FROM e.event_type THEN
    RAISE EXCEPTION 'The correction does not match the event it takes back' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO t FROM public.trips WHERE id = NEW.trip_id AND tenant_id = NEW.tenant_id;
  IF NOT FOUND OR t.status <> 'active' THEN
    RAISE EXCEPTION 'The trip is not active' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trip_event_corrections_guard BEFORE INSERT ON trip_event_corrections
  FOR EACH ROW EXECUTE FUNCTION public.trip_event_corrections_guard();
