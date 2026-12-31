ALTER TABLE public.uconnector_connection
  ADD COLUMN mcp_url text;

ALTER TABLE public.uconnector_discovery_run
  DROP CONSTRAINT uconnector_discovery_run_source_type_check,
  ADD CONSTRAINT uconnector_discovery_run_source_type_check
    CHECK (source_type IN ('openapi', 'postman', 'html_docs', 'auto_search', 'manual', 'mcp'));

ALTER TABLE public.uconnector_resource
  DROP CONSTRAINT uconnector_resource_source_type_check,
  ADD CONSTRAINT uconnector_resource_source_type_check
    CHECK (source_type IN ('openapi', 'postman', 'html_docs', 'manual', 'mcp'));
