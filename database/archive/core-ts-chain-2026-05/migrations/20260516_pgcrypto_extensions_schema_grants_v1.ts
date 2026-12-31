/**
 * Allow restricted runtime role to execute pgcrypto when Supabase installs it
 * in the extensions schema instead of public.
 */

export const up = `
GRANT USAGE ON SCHEMA extensions TO sara_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA extensions TO sara_app;
`

export const down = `
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA extensions FROM sara_app;
REVOKE USAGE ON SCHEMA extensions FROM sara_app;
`
