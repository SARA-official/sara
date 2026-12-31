-- Public APIs can be verified without a credential; existing modes and rows are unchanged.
ALTER TABLE public.uconnector_connection
  DROP CONSTRAINT uconnector_connection_auth_mode_check,
  ADD CONSTRAINT uconnector_connection_auth_mode_check
    CHECK (auth_mode IN ('api_key_header', 'api_key_query', 'bearer', 'none'));
