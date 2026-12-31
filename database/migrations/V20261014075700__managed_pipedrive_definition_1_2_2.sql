-- Publishes the managed Pipedrive connector definition 1.2.2 as a NEW immutable platform revision
-- (adds the documented deal owner filter and connected-user resolution). Earlier revisions stay untouched.
-- Same publisher rule as V20261008230000: the platform migration is the publisher.
-- This only publishes immutable authority; no connection, credential, grant or provider write.
SET LOCAL lock_timeout = '2s';

DO $migration$
DECLARE
  definition jsonb := $definition$
{
  "schema": "sara.connector-definition.v1",
  "connector_key": "pipedrive",
  "version": "1.2.2",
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
        "sort_direction",
        "owner_id"
      ],
      "response_root_path": "data",
      "pagination": {
        "kind": "cursor",
        "request_parameter": "cursor",
        "response_cursor_path": "additional_data.next_cursor",
        "terminal_when": "cursor_is_null"
      },
      "read_composition": {
        "kind": "pipedrive_owned_deals",
        "connected_user_operation": "user.me",
        "assignment_parameter": "owner_id"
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
    },
    "interaction.discussion.list": {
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
        "user_id",
        "mentioned_user_id"
      ],
      "response_root_path": "data",
      "pagination": {
        "kind": "cursor",
        "request_parameter": "start",
        "response_cursor_path": "additional_data.pagination.next_start",
        "response_has_more_path": "additional_data.pagination.more_items_in_collection",
        "terminal_when": "cursor_is_null"
      },
      "read_composition": {
        "kind": "pipedrive_deal_discussion",
        "comments_operation": "interaction.comments",
        "connected_user_operation": "user.me",
        "authors_operation": "user.list",
        "mention_parameter": "mentioned_user_id"
      }
    },
    "interaction.comments": {
      "effect": "read",
      "method": "GET",
      "path": "/api/v1/notes/{id}/comments",
      "path_parameters": [
        "id"
      ],
      "query_parameters": [
        "start",
        "limit"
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
    "user.me": {
      "effect": "read",
      "method": "GET",
      "path": "/api/v1/users/me",
      "path_parameters": [],
      "query_parameters": [],
      "response_root_path": "data",
      "pagination": {
        "kind": "none"
      },
      "response_shape": "record"
    },
    "user.list": {
      "effect": "read",
      "method": "GET",
      "path": "/api/v1/users",
      "path_parameters": [],
      "query_parameters": [],
      "response_root_path": "data",
      "pagination": {
        "kind": "none"
      }
    },
    "activity.list": {
      "effect": "read",
      "method": "GET",
      "path": "/api/v2/activities",
      "path_parameters": [],
      "query_parameters": [
        "limit",
        "cursor",
        "owner_id",
        "done"
      ],
      "response_root_path": "data",
      "pagination": {
        "kind": "cursor",
        "request_parameter": "cursor",
        "response_cursor_path": "additional_data.next_cursor",
        "terminal_when": "cursor_is_null"
      },
      "read_composition": {
        "kind": "pipedrive_assigned_activities",
        "connected_user_operation": "user.me",
        "assignment_parameter": "owner_id"
      }
    },
    "activity.get": {
      "effect": "read",
      "method": "GET",
      "path": "/api/v2/activities/{id}",
      "path_parameters": [
        "id"
      ],
      "query_parameters": [],
      "response_root_path": "data",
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
      "operation": "interaction.discussion.list",
      "normalized_schema": "crm.interaction.v1",
      "field_maps": [
        {
          "field_key": "external_id",
          "external_path": "id",
          "value_type": "json"
        },
        {
          "field_key": "author_id",
          "external_path": "user_id",
          "value_type": "number"
        },
        {
          "field_key": "date",
          "external_path": "add_time",
          "value_type": "datetime"
        },
        {
          "field_key": "deal_id",
          "external_path": "deal_id",
          "value_type": "json"
        },
        {
          "field_key": "content_html",
          "external_path": "content",
          "value_type": "string"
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
    },
    {
      "capability_id": "crm.interaction.search",
      "capability_version": "1.0.0",
      "operation": "interaction.comments",
      "normalized_schema": "crm.interaction.v1",
      "field_maps": [
        {
          "field_key": "external_id",
          "external_path": "uuid",
          "value_type": "string"
        },
        {
          "field_key": "author_id",
          "external_path": "user_id",
          "value_type": "number"
        },
        {
          "field_key": "date",
          "external_path": "add_time",
          "value_type": "datetime"
        },
        {
          "field_key": "content_html",
          "external_path": "content",
          "value_type": "string"
        }
      ],
      "filter_strategy": "scan_authorized_pages_then_filter",
      "unsupported_filters": "reject"
    },
    {
      "capability_id": "crm.interaction.search",
      "capability_version": "1.0.0",
      "operation": "user.me",
      "normalized_schema": "crm.interaction.v1",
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
      "operation": "user.list",
      "normalized_schema": "crm.interaction.v1",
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
      "capability_id": "crm.activity.search",
      "capability_version": "1.0.0",
      "operation": "activity.list",
      "normalized_schema": "crm.activity.v1",
      "field_maps": [
        {
          "field_key": "external_id",
          "external_path": "id",
          "value_type": "number"
        },
        {
          "field_key": "title",
          "external_path": "subject",
          "value_type": "string"
        },
        {
          "field_key": "assigned_user_id",
          "external_path": "owner_id",
          "value_type": "number"
        },
        {
          "field_key": "done",
          "external_path": "done",
          "value_type": "boolean"
        },
        {
          "field_key": "due_date",
          "external_path": "due_date",
          "value_type": "json"
        },
        {
          "field_key": "note_html",
          "external_path": "note",
          "value_type": "string"
        }
      ],
      "filter_strategy": "scan_authorized_pages_then_filter",
      "unsupported_filters": "reject"
    },
    {
      "capability_id": "crm.activity.search",
      "capability_version": "1.0.0",
      "operation": "activity.get",
      "normalized_schema": "crm.activity.v1",
      "field_maps": [
        {
          "field_key": "external_id",
          "external_path": "id",
          "value_type": "number"
        },
        {
          "field_key": "title",
          "external_path": "subject",
          "value_type": "string"
        },
        {
          "field_key": "assigned_user_id",
          "external_path": "owner_id",
          "value_type": "number"
        },
        {
          "field_key": "done",
          "external_path": "done",
          "value_type": "boolean"
        },
        {
          "field_key": "due_date",
          "external_path": "due_date",
          "value_type": "json"
        },
        {
          "field_key": "note_html",
          "external_path": "note",
          "value_type": "string"
        }
      ],
      "filter_strategy": "scan_authorized_pages_then_filter",
      "unsupported_filters": "reject"
    },
    {
      "capability_id": "crm.activity.search",
      "capability_version": "1.0.0",
      "operation": "user.me",
      "normalized_schema": "crm.activity.v1",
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
      "capability_id": "crm.deal.search",
      "capability_version": "1.0.0",
      "operation": "user.me",
      "normalized_schema": "crm.deal.v1",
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
    }
  ]
}
$definition$::jsonb;
  expected_hash text := '4a73a3358b6ad2c0fd3cc992bc0be1c0d269448083820d1a36af93bfe7811c5a';
  existing public.connector_definition_revision%ROWTYPE;
BEGIN
  INSERT INTO public.connector_definition_revision
    (owner_scope, tenant_id, connector_key, version, state, manifest_json, content_hash,
      created_by, published_by, published_at)
  VALUES ('platform', NULL, 'pipedrive', '1.2.2', 'published', definition, expected_hash,
    NULL, NULL, now())
  ON CONFLICT (connector_key, version) WHERE owner_scope = 'platform' DO NOTHING;

  SELECT * INTO STRICT existing FROM public.connector_definition_revision
    WHERE owner_scope = 'platform' AND tenant_id IS NULL
      AND connector_key = 'pipedrive' AND version = '1.2.2';
  IF existing.state <> 'published' OR existing.manifest_json IS DISTINCT FROM definition
      OR existing.content_hash IS DISTINCT FROM expected_hash
      OR existing.published_at IS NULL THEN
    RAISE EXCEPTION 'Pipedrive 1.2.2 already exists with a different immutable publication';
  END IF;
END;
$migration$;
