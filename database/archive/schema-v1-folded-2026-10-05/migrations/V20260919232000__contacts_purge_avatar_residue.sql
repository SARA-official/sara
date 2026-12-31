-- Contacts W06-A1 / C010 / C041: what a purged contact leaves in private avatar storage.
--
-- Purging a contact deletes its rows. The avatar it had is not a row: it is an object in a
-- private bucket, referenced by `person.avatar_storage_bucket` and `person.avatar_storage_path`,
-- and those two columns disappear with the person. Until now nothing recorded them, so a purge
-- silently orphaned the object -- personal data that outlives the deletion it was supposed to
-- complete, and nobody holding a list of what to remove.
--
-- `contact_lifecycle_tombstone` is the one record that deliberately survives a purge, so the
-- reference goes there. It carries no cleartext address and no name; a bucket and a path are the
-- minimum a storage owner needs to find the object and prove it is the right one.
--
-- Deleting the object itself is deliberately NOT done here and not by the purge: the purge plan
-- (apps/core/src/services/contacts/lifecycle/purge-plan.md) requires "an idempotent avatar-owner
-- handoff with reference proof", because an object may be shared and a DB purge must not delete an
-- unverified shared object. This migration creates the worklist; the storage owner clears it and
-- stamps `avatar_cleanup_done_at`.
--
-- Core checks for these columns at runtime. Until they exist, a purge of a contact that has an
-- avatar refuses with `AVATAR_RESIDUE_SCHEMA_PENDING` and is retried by the lane rather than
-- dropping the reference; a contact without an avatar purges unaffected.
--
-- Nothing here changes an existing row.

ALTER TABLE public.contact_lifecycle_tombstone
  ADD COLUMN avatar_storage_bucket text,
  ADD COLUMN avatar_storage_path text,
  ADD COLUMN avatar_cleanup_done_at timestamptz,
  ADD CONSTRAINT contact_lifecycle_tombstone_avatar_pair CHECK (
    (avatar_storage_bucket IS NULL AND avatar_storage_path IS NULL)
    OR (avatar_storage_bucket IS NOT NULL AND avatar_storage_path IS NOT NULL)
  ),
  ADD CONSTRAINT contact_lifecycle_tombstone_avatar_cleanup_needs_object CHECK (
    avatar_cleanup_done_at IS NULL OR avatar_storage_path IS NOT NULL
  );

-- The storage owner's worklist: objects left behind by a purge and not yet removed.
CREATE INDEX contact_lifecycle_tombstone_avatar_pending_idx
  ON public.contact_lifecycle_tombstone (tenant_id, purged_at)
  WHERE avatar_storage_path IS NOT NULL AND avatar_cleanup_done_at IS NULL;

COMMENT ON COLUMN public.contact_lifecycle_tombstone.avatar_storage_path IS
  'Private storage object the purged contact referenced; the avatar owner removes it after proving no other record references it, then sets avatar_cleanup_done_at.';
