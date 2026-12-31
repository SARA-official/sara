SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

ALTER TABLE public.company
  ADD COLUMN relationship_type text,
  ADD COLUMN organisation_kind text,
  ADD CONSTRAINT company_relationship_type_check CHECK (
    relationship_type IN ('customer', 'supplier', 'partner', 'private', 'unclear')
  ),
  ADD CONSTRAINT company_organisation_kind_check CHECK (
    organisation_kind IN ('company', 'association', 'political_party', 'public_authority', 'foundation', 'other')
  );
COMMENT ON COLUMN public.company.relationship_type IS
  'Explicit relationship classification; NULL means unset/unknown, unclear is an explicit judgment. Provenance lives in audit history.';
COMMENT ON COLUMN public.company.organisation_kind IS
  'Explicit organisation classification; NULL means unset/unknown. Provenance lives in audit history.';
