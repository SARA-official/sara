/**
 * Migration: uConnector query-parameter API key auth
 *
 * Adds API-key query parameter metadata for APIs that authenticate personal
 * tokens as query parameters such as `?api_token=...`.
 */

export const up = `
ALTER TABLE public.uconnector_connection
  ADD COLUMN IF NOT EXISTS auth_query_param_name TEXT NULL;

ALTER TABLE public.uconnector_connection
  DROP CONSTRAINT IF EXISTS uconnector_connection_auth_mode_check;

ALTER TABLE public.uconnector_connection
  ADD CONSTRAINT uconnector_connection_auth_mode_check CHECK (
    auth_mode IN ('api_key_header', 'api_key_query', 'bearer')
  );

ALTER TABLE public.uconnector_connection
  DROP CONSTRAINT IF EXISTS uconnector_connection_auth_query_check;

ALTER TABLE public.uconnector_connection
  ADD CONSTRAINT uconnector_connection_auth_query_check CHECK (
    auth_mode <> 'api_key_query'
    OR (auth_query_param_name IS NOT NULL AND length(trim(auth_query_param_name)) > 0)
  );
`

export const down = `
UPDATE public.uconnector_connection
SET auth_mode = 'api_key_header',
    auth_header_name = COALESCE(NULLIF(trim(auth_header_name), ''), 'x-api-token'),
    auth_query_param_name = NULL
WHERE auth_mode = 'api_key_query';

ALTER TABLE public.uconnector_connection
  DROP CONSTRAINT IF EXISTS uconnector_connection_auth_query_check;

ALTER TABLE public.uconnector_connection
  DROP CONSTRAINT IF EXISTS uconnector_connection_auth_mode_check;

ALTER TABLE public.uconnector_connection
  ADD CONSTRAINT uconnector_connection_auth_mode_check CHECK (
    auth_mode IN ('api_key_header', 'bearer')
  );

ALTER TABLE public.uconnector_connection
  DROP COLUMN IF EXISTS auth_query_param_name;
`
