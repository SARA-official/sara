-- Preserve browser/API tenant isolation while giving the restricted application
-- role one direct tenant predicate that PostgreSQL can combine with the canonical
-- email_message full-text GIN index.
DROP POLICY IF EXISTS tenant_rls ON public.email_message;

CREATE POLICY tenant_rls
ON public.email_message
FOR ALL
TO authenticated, service_role
USING (
  CURRENT_USER = 'service_role'
  OR tenant_id::text = COALESCE(
    (
      COALESCE(
        NULLIF(current_setting('request.jwt.claim', true), ''),
        NULLIF(current_setting('request.jwt.claims', true), '')
      )::jsonb -> 'app_metadata'
    ) ->> 'tenant_id',
    (
      COALESCE(
        NULLIF(current_setting('request.jwt.claim', true), ''),
        NULLIF(current_setting('request.jwt.claims', true), '')
      )::jsonb -> 'user_metadata'
    ) ->> 'tenant_id'
  )
)
WITH CHECK (
  CURRENT_USER = 'service_role'
  OR tenant_id::text = COALESCE(
    (
      COALESCE(
        NULLIF(current_setting('request.jwt.claim', true), ''),
        NULLIF(current_setting('request.jwt.claims', true), '')
      )::jsonb -> 'app_metadata'
    ) ->> 'tenant_id',
    (
      COALESCE(
        NULLIF(current_setting('request.jwt.claim', true), ''),
        NULLIF(current_setting('request.jwt.claims', true), '')
      )::jsonb -> 'user_metadata'
    ) ->> 'tenant_id'
  )
);

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.email_message;

CREATE POLICY sara_app_tenant_isolation
ON public.email_message
FOR ALL
TO sara_app
USING (tenant_id = public.app_current_tenant_id())
WITH CHECK (tenant_id = public.app_current_tenant_id());
