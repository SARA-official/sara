/**
 * Migration: Remove legacy person policy overlap
 *
 * Keeps a single policy source of truth (`person_tenant_rls`) to avoid OR-policy drift.
 */

export const up = `
DO $$
BEGIN
  IF to_regclass('public.person') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS person_tenant_isolation ON person';
  END IF;
END
$$;
`

export const down = `
DO $$
BEGIN
  -- Intentionally no-op: do not recreate legacy policy automatically.
END
$$;
`
