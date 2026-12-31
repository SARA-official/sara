SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

ALTER TABLE public.contact ADD COLUMN business_relationship text;
ALTER TABLE public.contact
  ADD CONSTRAINT contact_business_relationship_valid CHECK (
    business_relationship IS NULL OR business_relationship IN ('customer', 'supplier', 'partner', 'private', 'unclear')
  );
COMMENT ON COLUMN public.contact.business_relationship IS
  'Recorded relationship to the workspace: customer, supplier, partner, private, unclear; NULL means not recorded.';
