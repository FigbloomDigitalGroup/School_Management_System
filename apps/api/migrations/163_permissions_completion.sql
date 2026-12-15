-- Forward-only. Catalogues the two permission codes the storage owner type `chat_attachment` (migration 161) names but
-- no migration ever inserted: `resource.chat.read` and `resource.chat.write` (apps/api/src/modules/storage/ownerTypes.ts).
-- Until now the codes were absent from `permissions`, so nobody held them and the permission registry test failed.
--
-- WHO HOLDS THEM: only `super_admin`, like every other catalogued permission (platform super administrators hold every
-- catalogued permission; migrations 099, 103, 106, 110). NO school role is granted them on purpose:
--   * a holder of the staff permission reaches EVERY object of the owner type in the school, and chat is private between its
--     participants (the school audit log hides private chat starts for the same reason, migration 106), so granting them to
--     school_admin, teacher or staff would let a whole role read other people's conversations' files;
--   * parent, student and driver may not hold any write permission through the role catalogue (permissions.registry test).
-- A chat participant's own path (the sender, and the other member of the conversation, as `avatar` has its self path in
-- ownerTypes.ts) is not built yet; it is an owner decision, so until it is, only a super administrator can upload or read
-- chat attachments, which is exactly the access that existed before this migration (the codes were held by nobody).
--
-- Idempotent: a re-run changes nothing.

INSERT INTO permissions (code, description) VALUES
  ('resource.chat.read', 'Read stored chat attachment metadata and get a download link (staff path; participants use their own path)'),
  ('resource.chat.write', 'Start, finish and delete uploads of chat attachments (staff path; participants use their own path)')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role, permission_code) VALUES
  -- platform super administrators hold every catalogued permission; no school role is granted these (see above)
  ('super_admin', 'resource.chat.read'),
  ('super_admin', 'resource.chat.write')
ON CONFLICT DO NOTHING;
