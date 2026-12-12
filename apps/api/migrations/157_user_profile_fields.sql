-- Forward-only. User self-service profile fields (W2.17) and avatar object link (F4):
-- adds optional second_phone (parents' alternate phone) and avatar_object_id to public.users,
-- with explicit column-level SELECT and UPDATE grants to figbloom_app (matching migration 011).

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS second_phone text,
  ADD COLUMN IF NOT EXISTS avatar_object_id uuid;

ALTER TABLE public.users
  ADD CONSTRAINT users_phone_len_chk CHECK (phone IS NULL OR char_length(phone) <= 40),
  ADD CONSTRAINT users_second_phone_len_chk CHECK (second_phone IS NULL OR char_length(second_phone) <= 40);

GRANT SELECT (second_phone, avatar_object_id) ON TABLE public.users TO figbloom_app;
GRANT UPDATE (full_name, phone, second_phone, avatar_object_id, updated_at) ON TABLE public.users TO figbloom_app;
