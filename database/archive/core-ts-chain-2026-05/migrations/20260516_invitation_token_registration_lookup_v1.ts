/**
 * Invitation-token registration lookup v1.
 *
 * Registration starts unauthenticated, so normal tenant RLS cannot use an
 * authenticated tenant context yet. This narrow SECURITY DEFINER function lets
 * the restricted app role look up only an open invitation by its token hash.
 */

export const up = `
CREATE OR REPLACE FUNCTION public.lookup_open_tenant_invitation_by_token(p_token_hash TEXT)
RETURNS TABLE (
  id UUID,
  tenant_id UUID,
  tenant_name TEXT,
  email TEXT,
  role TEXT,
  invited_by UUID,
  expires_at TIMESTAMPTZ
)
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
  SELECT
    invitation.id,
    invitation.tenant_id,
    tenant.name AS tenant_name,
    invitation.email,
    invitation.role::TEXT AS role,
    invitation.invited_by,
    invitation.expires_at
  FROM public.tenant_invitations invitation
  JOIN public.tenant tenant ON tenant.id = invitation.tenant_id
  WHERE invitation.token_hash = p_token_hash
    AND invitation.accepted_at IS NULL
    AND invitation.revoked_at IS NULL
    AND invitation.expires_at > now()
  ORDER BY invitation.created_at DESC, invitation.id DESC
  LIMIT 1
$function$;

REVOKE ALL ON FUNCTION public.lookup_open_tenant_invitation_by_token(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup_open_tenant_invitation_by_token(TEXT) TO sara_app;
`

export const down = `
DROP FUNCTION IF EXISTS public.lookup_open_tenant_invitation_by_token(TEXT);
`
