-- Forward-only. Phase 3 FIG-1883 school operations:
--   1. Learner NEMIS sync metadata (`learners.nemis_synced_at`, reusing existing `upi_no` and `birth_cert_no` from migration 158)
--   2. Idempotent arrears carry-forward ledger (`finance_arrears_carry_forwards`)
--   3. Learner exeats (`learner_exeats`)
--   4. Library catalogue & circulation (`library_books`, `library_loans`)
--   5. Boarding houses & bed allocations (`boarding_houses`, `boarding_allocations`)
-- All new tables carry ENABLE + FORCE ROW LEVEL SECURITY, tenant + owner policies, and column-level UPDATE grants only (no DELETE).

-- ---------------------------------------------------------------------------------------------------
-- 1. Learners NEMIS sync timestamp
ALTER TABLE learners
  ADD COLUMN IF NOT EXISTS nemis_synced_at timestamptz;

CREATE INDEX IF NOT EXISTS learners_tenant_upi_no_idx
  ON learners (tenant_id, upi_no)
  WHERE upi_no IS NOT NULL;

GRANT UPDATE (nemis_synced_at) ON learners TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------
-- 2. Arrears carry-forward ledger
CREATE TABLE finance_arrears_carry_forwards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  source_invoice_id uuid NOT NULL,
  source_term_id uuid NOT NULL,
  target_invoice_id uuid NOT NULL,
  target_term_id uuid NOT NULL,
  charge_id uuid NOT NULL,
  learner_id uuid NOT NULL,
  amount_minor bigint NOT NULL,
  created_by uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT finance_arrears_cf_source_uniq UNIQUE (tenant_id, source_invoice_id, target_term_id),
  CONSTRAINT finance_arrears_cf_src_inv_fk FOREIGN KEY (source_invoice_id, tenant_id) REFERENCES finance_invoices (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_arrears_cf_tgt_inv_fk FOREIGN KEY (target_invoice_id, tenant_id) REFERENCES finance_invoices (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_arrears_cf_src_term_fk FOREIGN KEY (source_term_id, tenant_id) REFERENCES academic_terms (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_arrears_cf_tgt_term_fk FOREIGN KEY (target_term_id, tenant_id) REFERENCES academic_terms (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_arrears_cf_charge_fk FOREIGN KEY (charge_id, tenant_id) REFERENCES finance_charges (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_arrears_cf_learner_fk FOREIGN KEY (learner_id, tenant_id) REFERENCES learners (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_arrears_cf_diff_terms_chk CHECK (source_term_id <> target_term_id),
  CONSTRAINT finance_arrears_cf_amount_chk CHECK (amount_minor > 0 AND amount_minor <= 100000000000 AND amount_minor % 100 = 0)
);
CREATE INDEX finance_arrears_cf_target_idx ON finance_arrears_carry_forwards (tenant_id, target_term_id, created_at DESC);

ALTER TABLE finance_arrears_carry_forwards ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_arrears_carry_forwards FORCE ROW LEVEL SECURITY;

CREATE POLICY finance_arrears_carry_forwards_tenant ON finance_arrears_carry_forwards
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY finance_arrears_carry_forwards_owner ON finance_arrears_carry_forwards
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'finance_arrears_carry_forwards'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'finance_arrears_carry_forwards'
  ));

REVOKE ALL ON finance_arrears_carry_forwards FROM PUBLIC, figbloom_app, figbloom_worker;
GRANT SELECT, INSERT ON finance_arrears_carry_forwards TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------
-- 3. Learner exeats
CREATE TABLE learner_exeats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  learner_id uuid NOT NULL,
  reason text NOT NULL,
  destination text NOT NULL,
  guardian_contact text,
  departure_at timestamptz NOT NULL,
  expected_return_at timestamptz NOT NULL,
  returned_at timestamptz,
  status text NOT NULL DEFAULT 'requested',
  requested_by uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  decided_by uuid REFERENCES users (id) ON DELETE RESTRICT,
  decided_at timestamptz,
  decision_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT learner_exeats_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT learner_exeats_learner_fk FOREIGN KEY (learner_id, tenant_id) REFERENCES learners (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT learner_exeats_reason_len CHECK (char_length(btrim(reason)) BETWEEN 2 AND 300),
  CONSTRAINT learner_exeats_dest_len CHECK (char_length(btrim(destination)) BETWEEN 2 AND 200),
  CONSTRAINT learner_exeats_contact_len CHECK (guardian_contact IS NULL OR char_length(btrim(guardian_contact)) <= 60),
  CONSTRAINT learner_exeats_note_len CHECK (decision_note IS NULL OR char_length(btrim(decision_note)) <= 300),
  CONSTRAINT learner_exeats_window_chk CHECK (expected_return_at >= departure_at),
  CONSTRAINT learner_exeats_status_chk CHECK (status IN ('requested', 'approved', 'rejected', 'out', 'returned', 'cancelled'))
);
CREATE INDEX learner_exeats_tenant_status_idx ON learner_exeats (tenant_id, status, departure_at DESC);
CREATE INDEX learner_exeats_learner_idx ON learner_exeats (tenant_id, learner_id, departure_at DESC);

ALTER TABLE learner_exeats ENABLE ROW LEVEL SECURITY;
ALTER TABLE learner_exeats FORCE ROW LEVEL SECURITY;

CREATE POLICY learner_exeats_tenant ON learner_exeats
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY learner_exeats_owner ON learner_exeats
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'learner_exeats'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'learner_exeats'
  ));

REVOKE ALL ON learner_exeats FROM PUBLIC, figbloom_app, figbloom_worker;
GRANT SELECT, INSERT ON learner_exeats TO figbloom_app;
GRANT UPDATE (status, decided_by, decided_at, decision_note, returned_at, updated_at) ON learner_exeats TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------
-- 4. Library books and loans
CREATE TABLE library_books (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  isbn text,
  title text NOT NULL,
  author text,
  category text,
  accession_code text NOT NULL,
  copies_total integer NOT NULL DEFAULT 1,
  copies_available integer NOT NULL DEFAULT 1,
  shelf_location text,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT library_books_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT library_books_accession_uniq UNIQUE (tenant_id, accession_code),
  CONSTRAINT library_books_title_len CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  CONSTRAINT library_books_accession_len CHECK (char_length(btrim(accession_code)) BETWEEN 1 AND 60),
  CONSTRAINT library_books_isbn_len CHECK (isbn IS NULL OR char_length(btrim(isbn)) <= 32),
  CONSTRAINT library_books_author_len CHECK (author IS NULL OR char_length(btrim(author)) <= 120),
  CONSTRAINT library_books_category_len CHECK (category IS NULL OR char_length(btrim(category)) <= 80),
  CONSTRAINT library_books_shelf_len CHECK (shelf_location IS NULL OR char_length(btrim(shelf_location)) <= 60),
  CONSTRAINT library_books_copies_chk CHECK (copies_total >= 1 AND copies_total <= 10000 AND copies_available >= 0 AND copies_available <= copies_total)
);
CREATE INDEX library_books_tenant_title_idx ON library_books (tenant_id, lower(title)) WHERE archived_at IS NULL;

ALTER TABLE library_books ENABLE ROW LEVEL SECURITY;
ALTER TABLE library_books FORCE ROW LEVEL SECURITY;

CREATE POLICY library_books_tenant ON library_books
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY library_books_owner ON library_books
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'library_books'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'library_books'
  ));

REVOKE ALL ON library_books FROM PUBLIC, figbloom_app, figbloom_worker;
GRANT SELECT, INSERT ON library_books TO figbloom_app;
GRANT UPDATE (title, author, category, isbn, shelf_location, copies_total, copies_available, archived_at, updated_at) ON library_books TO figbloom_app;

CREATE TABLE library_loans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  book_id uuid NOT NULL,
  learner_id uuid,
  staff_user_id uuid REFERENCES users (id) ON DELETE RESTRICT,
  borrowed_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL,
  returned_at timestamptz,
  status text NOT NULL DEFAULT 'borrowed',
  condition_note text,
  issued_by uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  returned_by uuid REFERENCES users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT library_loans_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT library_loans_book_fk FOREIGN KEY (book_id, tenant_id) REFERENCES library_books (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT library_loans_learner_fk FOREIGN KEY (learner_id, tenant_id) REFERENCES learners (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT library_loans_borrower_chk CHECK ((learner_id IS NOT NULL) <> (staff_user_id IS NOT NULL)),
  CONSTRAINT library_loans_status_chk CHECK (status IN ('borrowed', 'returned', 'lost')),
  CONSTRAINT library_loans_note_len CHECK (condition_note IS NULL OR char_length(btrim(condition_note)) <= 300)
);
CREATE INDEX library_loans_tenant_status_idx ON library_loans (tenant_id, status, due_at);
CREATE INDEX library_loans_book_idx ON library_loans (tenant_id, book_id, borrowed_at DESC);

ALTER TABLE library_loans ENABLE ROW LEVEL SECURITY;
ALTER TABLE library_loans FORCE ROW LEVEL SECURITY;

CREATE POLICY library_loans_tenant ON library_loans
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY library_loans_owner ON library_loans
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'library_loans'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'library_loans'
  ));

REVOKE ALL ON library_loans FROM PUBLIC, figbloom_app, figbloom_worker;
GRANT SELECT, INSERT ON library_loans TO figbloom_app;
GRANT UPDATE (status, returned_at, returned_by, condition_note) ON library_loans TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------
-- 5. Boarding houses and bed allocations
CREATE TABLE boarding_houses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  name text NOT NULL,
  gender text NOT NULL DEFAULT 'mixed',
  capacity integer NOT NULL,
  patron_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT boarding_houses_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT boarding_houses_name_uniq UNIQUE (tenant_id, name),
  CONSTRAINT boarding_houses_name_len CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT boarding_houses_gender_chk CHECK (gender IN ('mixed', 'boys', 'girls')),
  CONSTRAINT boarding_houses_capacity_chk CHECK (capacity >= 1 AND capacity <= 5000)
);
CREATE INDEX boarding_houses_tenant_active_idx ON boarding_houses (tenant_id, active, name);

ALTER TABLE boarding_houses ENABLE ROW LEVEL SECURITY;
ALTER TABLE boarding_houses FORCE ROW LEVEL SECURITY;

CREATE POLICY boarding_houses_tenant ON boarding_houses
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY boarding_houses_owner ON boarding_houses
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'boarding_houses'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'boarding_houses'
  ));

REVOKE ALL ON boarding_houses FROM PUBLIC, figbloom_app, figbloom_worker;
GRANT SELECT, INSERT ON boarding_houses TO figbloom_app;
GRANT UPDATE (name, gender, capacity, patron_user_id, active, updated_at) ON boarding_houses TO figbloom_app;

CREATE TABLE boarding_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  house_id uuid NOT NULL,
  learner_id uuid NOT NULL,
  academic_year_id uuid,
  bed_label text NOT NULL,
  allocated_at timestamptz NOT NULL DEFAULT now(),
  vacated_at timestamptz,
  status text NOT NULL DEFAULT 'active',
  notes text,
  allocated_by uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT boarding_allocations_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT boarding_allocations_house_fk FOREIGN KEY (house_id, tenant_id) REFERENCES boarding_houses (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT boarding_allocations_learner_fk FOREIGN KEY (learner_id, tenant_id) REFERENCES learners (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT boarding_allocations_year_fk FOREIGN KEY (academic_year_id, tenant_id) REFERENCES academic_years (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT boarding_allocations_bed_len CHECK (char_length(btrim(bed_label)) BETWEEN 1 AND 60),
  CONSTRAINT boarding_allocations_notes_len CHECK (notes IS NULL OR char_length(btrim(notes)) <= 300),
  CONSTRAINT boarding_allocations_status_chk CHECK (status IN ('active', 'vacated'))
);
CREATE UNIQUE INDEX boarding_allocations_active_learner_uidx ON boarding_allocations (tenant_id, learner_id) WHERE status = 'active';
CREATE INDEX boarding_allocations_house_idx ON boarding_allocations (tenant_id, house_id, status);

ALTER TABLE boarding_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE boarding_allocations FORCE ROW LEVEL SECURITY;

CREATE POLICY boarding_allocations_tenant ON boarding_allocations
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY boarding_allocations_owner ON boarding_allocations
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'boarding_allocations'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'boarding_allocations'
  ));

REVOKE ALL ON boarding_allocations FROM PUBLIC, figbloom_app, figbloom_worker;
GRANT SELECT, INSERT ON boarding_allocations TO figbloom_app;
GRANT UPDATE (status, vacated_at, bed_label, notes, updated_at) ON boarding_allocations TO figbloom_app;
