-- Contacts plan W04-A2-T03, C031: a person's list defaults in the list's own vocabulary.
--
-- The list sorts by name, last name, last contact, company, volume and last change, and its default
-- structure is "favourites first, then A-Z" (`favourites`). The foundation columns
-- (V20260917180000: sort_key, group_key, page_size, rail_state) accept only an older vocabulary and
-- force a value into every row, so a stored row cannot say "not chosen" — and no UI has ever
-- written them (the only writer, the preferences form since #1085, exposes quiet_after_days alone).
--
-- Strictly additive, so code that still reads or writes the foundation columns (the release
-- running on the same database until this branch ships) sees exactly what it saw before: four new
-- nullable columns in the list's vocabulary (NULL = not chosen, the list keeps its own default) and
-- the time they were last saved. No existing column, constraint, default or row changes.
--
-- Core detects the columns at runtime (preferenceChoicesReady in
-- apps/core/src/services/contacts/preferences/service.ts); until they exist the four read as not
-- chosen and saving a value for them answers `schema_pending`.

ALTER TABLE public.contact_view_preference
  ADD COLUMN list_sort_key text,
  ADD COLUMN list_group_key text,
  ADD COLUMN list_page_size integer,
  ADD COLUMN list_rail_state text,
  ADD COLUMN list_defaults_chosen_at timestamptz,
  ADD CONSTRAINT contact_view_preference_list_sort_key_check CHECK (
    list_sort_key IS NULL
    OR list_sort_key IN ('name', 'last_name', 'updated', 'last_contact', 'company', 'volume')
  ),
  ADD CONSTRAINT contact_view_preference_list_group_key_check CHECK (
    list_group_key IS NULL
    OR list_group_key IN ('none', 'alphabetical', 'activity_age', 'company', 'favourites')
  ),
  ADD CONSTRAINT contact_view_preference_list_page_size_check CHECK (
    list_page_size IS NULL OR list_page_size IN (25, 50, 100)
  ),
  ADD CONSTRAINT contact_view_preference_list_rail_state_check CHECK (
    list_rail_state IS NULL OR list_rail_state IN ('expanded', 'collapsed')
  );
