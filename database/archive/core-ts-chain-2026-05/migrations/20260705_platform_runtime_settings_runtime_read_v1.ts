/**
 * Migration: Platform Runtime Settings Runtime Read
 *
 * Worker/core processes must read non-secret platform runtime overrides before
 * queue/lane startup so DB settings can supersede .env/defaults. Writes remain
 * restricted to platform admins and privileged maintenance roles.
 */

export const up = `
DROP POLICY IF EXISTS platform_runtime_settings_sara_app_runtime_read
  ON public.platform_runtime_settings;

CREATE POLICY platform_runtime_settings_sara_app_runtime_read
  ON public.platform_runtime_settings
  FOR SELECT TO sara_app
  USING (true);
`

export const down = `
DROP POLICY IF EXISTS platform_runtime_settings_sara_app_runtime_read
  ON public.platform_runtime_settings;
`
