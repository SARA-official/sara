-- Publishes the managed HubSpot connector definition 1.0.0 as a new immutable platform revision.
-- Same publisher rule as V20261014075700: the platform migration is the publisher.
-- This only publishes immutable authority; no connection, credential, grant or provider write.
SET LOCAL lock_timeout = '2s';

DO $migration$
DECLARE
  definition jsonb := $definition$
{
  "schema": "sara.connector-definition.v1",
  "connector_key": "hubspot",
  "version": "1.0.0",
  "profile": "managed",
  "supported_owner_scopes": ["tenant", "user"],
  "auth_profiles": [
    {
      "kind": "oauth2",
      "provider_profile": "hubspot"
    }
  ],
  "transport": {
    "kind": "http_json",
    "path_resolution": "origin_relative",
    "require_https": true
  },
  "operations": {
    "contact.list": {
      "effect": "read",
      "method": "GET",
      "path": "/crm/v3/objects/contacts",
      "path_parameters": [],
      "query_parameters": ["limit", "after"],
      "response_root_path": "results",
      "pagination": {
        "kind": "cursor",
        "request_parameter": "after",
        "response_cursor_path": "paging.next.after",
        "cursor_absent_means_end": true,
        "terminal_when": "cursor_is_null"
      }
    },
    "contact.get": {
      "effect": "read",
      "method": "GET",
      "path": "/crm/v3/objects/contacts/{id}",
      "path_parameters": ["id"],
      "query_parameters": [],
      "response_root_path": null,
      "pagination": {
        "kind": "none"
      }
    }
  },
  "bindings": [
    {
      "capability_id": "crm.contact.search",
      "capability_version": "1.0.0",
      "operation": "contact.list",
      "normalized_schema": "crm.contact.v1",
      "field_maps": [
        {
          "field_key": "external_id",
          "external_path": "id",
          "value_type": "string"
        },
        {
          "field_key": "title",
          "external_path": "properties.firstname",
          "value_type": "string"
        }
      ],
      "filter_strategy": "scan_authorized_pages_then_filter",
      "unsupported_filters": "reject"
    },
    {
      "capability_id": "crm.contact.read",
      "capability_version": "1.0.0",
      "operation": "contact.get",
      "normalized_schema": "crm.contact.v1",
      "field_maps": [
        {
          "field_key": "external_id",
          "external_path": "id",
          "value_type": "string"
        },
        {
          "field_key": "title",
          "external_path": "properties.firstname",
          "value_type": "string"
        }
      ],
      "filter_strategy": "scan_authorized_pages_then_filter",
      "unsupported_filters": "reject"
    }
  ]
}
$definition$::jsonb;
  expected_hash text := '06756262dd653741374d72ef75ff6ac525f324aaa8d432da3f3e0c4b76b695ba';
  existing public.connector_definition_revision%ROWTYPE;
BEGIN
  INSERT INTO public.connector_definition_revision
    (owner_scope, tenant_id, connector_key, version, state, manifest_json, content_hash,
      created_by, published_by, published_at)
  VALUES ('platform', NULL, 'hubspot', '1.0.0', 'published', definition, expected_hash,
    NULL, NULL, now())
  ON CONFLICT (connector_key, version) WHERE owner_scope = 'platform' DO NOTHING;

  SELECT * INTO STRICT existing FROM public.connector_definition_revision
    WHERE owner_scope = 'platform' AND tenant_id IS NULL
      AND connector_key = 'hubspot' AND version = '1.0.0';
  IF existing.state <> 'published' OR existing.manifest_json IS DISTINCT FROM definition
      OR existing.content_hash IS DISTINCT FROM expected_hash
      OR existing.published_at IS NULL THEN
    RAISE EXCEPTION 'HubSpot 1.0.0 already exists with a different immutable publication';
  END IF;
END;
$migration$;
