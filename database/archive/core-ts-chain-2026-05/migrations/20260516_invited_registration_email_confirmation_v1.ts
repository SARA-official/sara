/**
 * Invited registration email confirmation v1.
 *
 * The live Supabase Auth container requires confirmed email before password
 * login. Invited tenant registration validates the target email through a
 * one-time tenant invitation token, then accepts that invitation in the DB.
 * This narrow SECURITY DEFINER function lets the restricted app role confirm
 * only an auth user that already has an accepted matching tenant invitation.
 */

export const up = `
CREATE OR REPLACE FUNCTION public.confirm_invited_auth_user_email(
  p_user_id UUID,
  p_email TEXT,
  p_tenant_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $function$
DECLARE
  v_email TEXT := lower(trim(p_email));
  v_updated_count INTEGER := 0;
BEGIN
  IF p_user_id IS NULL OR p_tenant_id IS NULL OR v_email = '' THEN
    RAISE EXCEPTION 'User id, email, and tenant id are required'
      USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.tenant_invitations invitation
    WHERE invitation.tenant_id = p_tenant_id
      AND invitation.accepted_by = p_user_id
      AND lower(invitation.email) = v_email
      AND invitation.accepted_at IS NOT NULL
      AND invitation.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Accepted tenant invitation is required to confirm auth email'
      USING ERRCODE = '42501';
  END IF;

  UPDATE auth.users auth_user
  SET
    email_confirmed_at = COALESCE(auth_user.email_confirmed_at, now()),
    raw_user_meta_data = jsonb_set(
      COALESCE(auth_user.raw_user_meta_data, '{}'::jsonb),
      '{email_verified}',
      'true'::jsonb,
      true
    ),
    updated_at = now()
  WHERE auth_user.id = p_user_id
    AND lower(auth_user.email) = v_email
    AND auth_user.deleted_at IS NULL;

  GET DIAGNOSTICS v_updated_count = ROW_COUNT;

  IF v_updated_count <> 1 THEN
    RAISE EXCEPTION 'Matching auth user was not found for invitation confirmation'
      USING ERRCODE = 'P0002';
  END IF;

  UPDATE auth.identities identity
  SET
    identity_data = jsonb_set(
      COALESCE(identity.identity_data, '{}'::jsonb),
      '{email_verified}',
      'true'::jsonb,
      true
    ),
    updated_at = now()
  WHERE identity.user_id = p_user_id
    AND identity.provider = 'email';

  RETURN TRUE;
END
$function$;

REVOKE ALL ON FUNCTION public.confirm_invited_auth_user_email(UUID, TEXT, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.confirm_invited_auth_user_email(UUID, TEXT, UUID) TO sara_app;
`

export const down = `
DROP FUNCTION IF EXISTS public.confirm_invited_auth_user_email(UUID, TEXT, UUID);
`
