-- Provisional number: the maintainer assigns the final version before applying.
-- Decided 2026-10-08 10:31Z: platform migration is the publisher, no human actor/GUC.
-- Provider contracts: https://developers.pipedrive.com/docs/api/v1/{Persons,Deals,Notes}
-- Authentication: https://pipedrive.readme.io/docs/core-api-concepts-authentication
-- This only publishes immutable authority; no connection, credential, grant, activation or provider write.
ALTER TABLE public.connector_definition_revision
  DROP CONSTRAINT connector_definition_revision_publish_metadata_check;
ALTER TABLE public.connector_definition_revision
  ADD CONSTRAINT connector_definition_revision_publish_metadata_check CHECK (
    (state = 'draft' AND published_by IS NULL AND published_at IS NULL)
    OR (state IN ('published', 'retired') AND published_at IS NOT NULL
      AND (published_by IS NOT NULL
        OR (owner_scope = 'platform' AND tenant_id IS NULL AND created_by IS NULL)))
  );

DO $migration$
DECLARE
  definition jsonb := $definition${
  "schema": "sara.connector-definition.v1",
  "connector_key": "pipedrive",
  "version": "1.0.0",
  "profile": "managed",
  "supported_owner_scopes": [
    "tenant",
    "user"
  ],
  "auth_profiles": [
    {
      "kind": "api_key_header",
      "header_name": "x-api-token"
    },
    {
      "kind": "api_key_query",
      "query_parameter": "api_token"
    },
    {
      "kind": "oauth2",
      "provider_profile": "pipedrive"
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
      "path": "/api/v2/persons",
      "path_parameters": [],
      "query_parameters": [
        "limit",
        "cursor"
      ],
      "response_root_path": "data",
      "pagination": {
        "kind": "cursor",
        "request_parameter": "cursor",
        "response_cursor_path": "additional_data.next_cursor",
        "terminal_when": "cursor_is_null"
      }
    },
    "contact.get": {
      "effect": "read",
      "method": "GET",
      "path": "/api/v2/persons/{id}",
      "path_parameters": [
        "id"
      ],
      "query_parameters": [],
      "response_root_path": "data",
      "pagination": {
        "kind": "none"
      }
    },
    "interaction.list": {
      "effect": "read",
      "method": "GET",
      "path": "/api/v1/notes",
      "path_parameters": [],
      "query_parameters": [
        "limit",
        "start",
        "sort",
        "start_date",
        "end_date",
        "org_id",
        "person_id",
        "deal_id",
        "lead_id",
        "user_id"
      ],
      "response_root_path": "data",
      "pagination": {
        "kind": "cursor",
        "request_parameter": "start",
        "response_cursor_path": "additional_data.pagination.next_start",
        "response_has_more_path": "additional_data.pagination.more_items_in_collection",
        "terminal_when": "cursor_is_null"
      }
    },
    "deal.list": {
      "effect": "read",
      "method": "GET",
      "path": "/api/v2/deals",
      "path_parameters": [],
      "query_parameters": [
        "limit",
        "cursor",
        "status",
        "sort_by",
        "sort_direction"
      ],
      "response_root_path": "data",
      "pagination": {
        "kind": "cursor",
        "request_parameter": "cursor",
        "response_cursor_path": "additional_data.next_cursor",
        "terminal_when": "cursor_is_null"
      }
    },
    "deal.get": {
      "effect": "read",
      "method": "GET",
      "path": "/api/v2/deals/{id}",
      "path_parameters": [
        "id"
      ],
      "query_parameters": [],
      "response_root_path": "data",
      "pagination": {
        "kind": "none"
      }
    },
    "deal.update": {
      "effect": "write",
      "role": "update",
      "method": "PATCH",
      "path": "/api/v2/deals/{id}",
      "path_parameters": [
        "id"
      ],
      "target": {
        "resource_key": "deal",
        "path_parameter": "id"
      },
      "body_fields": [
        {
          "canonical_field": "status",
          "body_field": "status",
          "value_type": "enum",
          "allowed_values": [
            "open",
            "won",
            "lost"
          ]
        }
      ]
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
          "value_type": "number"
        },
        {
          "field_key": "title",
          "external_path": "name",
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
          "value_type": "number"
        },
        {
          "field_key": "title",
          "external_path": "name",
          "value_type": "string"
        }
      ],
      "filter_strategy": "scan_authorized_pages_then_filter",
      "unsupported_filters": "reject"
    },
    {
      "capability_id": "crm.interaction.search",
      "capability_version": "1.0.0",
      "operation": "interaction.list",
      "normalized_schema": "crm.interaction.v1",
      "field_maps": [
        {
          "field_key": "external_id",
          "external_path": "id",
          "value_type": "number"
        }
      ],
      "filter_strategy": "scan_authorized_pages_then_filter",
      "unsupported_filters": "reject"
    },
    {
      "capability_id": "crm.deal.search",
      "capability_version": "1.0.0",
      "operation": "deal.list",
      "normalized_schema": "crm.deal.v1",
      "field_maps": [
        {
          "field_key": "external_id",
          "external_path": "id",
          "value_type": "number"
        },
        {
          "field_key": "title",
          "external_path": "title",
          "value_type": "string"
        },
        {
          "field_key": "status",
          "external_path": "status",
          "value_type": "string"
        },
        {
          "field_key": "amount",
          "external_path": "value",
          "value_type": "number"
        },
        {
          "field_key": "currency",
          "external_path": "currency",
          "value_type": "string"
        }
      ],
      "filter_strategy": "scan_authorized_pages_then_filter",
      "unsupported_filters": "reject"
    },
    {
      "capability_id": "crm.deal.read",
      "capability_version": "1.0.0",
      "operation": "deal.get",
      "normalized_schema": "crm.deal.v1",
      "field_maps": [
        {
          "field_key": "external_id",
          "external_path": "id",
          "value_type": "number"
        },
        {
          "field_key": "title",
          "external_path": "title",
          "value_type": "string"
        },
        {
          "field_key": "status",
          "external_path": "status",
          "value_type": "string"
        },
        {
          "field_key": "amount",
          "external_path": "value",
          "value_type": "number"
        },
        {
          "field_key": "currency",
          "external_path": "currency",
          "value_type": "string"
        }
      ],
      "filter_strategy": "scan_authorized_pages_then_filter",
      "unsupported_filters": "reject"
    },
    {
      "capability_id": "crm.deal.update",
      "capability_version": "1.0.0",
      "operation": "deal.update",
      "normalized_schema": "crm.deal.v1"
    }
  ]
}$definition$::jsonb;
  expected_hash text := '8b140161409237f02a7be59d5636d56d3cdfe17061d4b996c7c1679afc6fbce1';
  existing public.connector_definition_revision%ROWTYPE;
BEGIN
  INSERT INTO public.connector_definition_revision
    (owner_scope, tenant_id, connector_key, version, state, manifest_json, content_hash,
      created_by, published_by, published_at)
  VALUES ('platform', NULL, 'pipedrive', '1.0.0', 'published', definition, expected_hash,
    NULL, NULL, now())
  ON CONFLICT (connector_key, version) WHERE owner_scope = 'platform' DO NOTHING;

  SELECT * INTO STRICT existing FROM public.connector_definition_revision
    WHERE owner_scope = 'platform' AND tenant_id IS NULL
      AND connector_key = 'pipedrive' AND version = '1.0.0';
  IF existing.state <> 'published' OR existing.manifest_json IS DISTINCT FROM definition
      OR existing.content_hash IS DISTINCT FROM expected_hash
      OR existing.published_at IS NULL THEN
    RAISE EXCEPTION 'Pipedrive 1.0.0 already exists with a different immutable publication';
  END IF;
END;
$migration$;
