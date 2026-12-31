-- Hold the trigger change's lock across the gap check and activation.
LOCK TABLE public.email_message IN SHARE ROW EXCLUSIVE MODE;

-- Use the existing cross-tenant read role for the completeness check under FORCE RLS.
SET LOCAL ROLE sara_rls_definer;
DO $check$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.email_message m
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.email_workspace_visible_document d
      WHERE d.message_id = m.id
    )
  ) THEN
    RAISE EXCEPTION 'Cannot enable always-on mail search capture: some messages lack a visible document';
  END IF;
END;
$check$;
SET LOCAL ROLE sara_migration_admin;

ALTER TABLE public.email_message ENABLE ALWAYS TRIGGER email_workspace_visible_document_capture;
