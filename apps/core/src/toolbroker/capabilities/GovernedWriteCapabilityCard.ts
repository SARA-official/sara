import type { ToolBrokerCapabilityCard } from '../types'

export const GOVERNED_UCONNECTOR_WRITE_CAPABILITY_ID = 'uconnector.governed-write' as const
export const GOVERNED_UCONNECTOR_WRITE_CAPABILITY_VERSION = '1.0.0' as const

export const governedUconnectorWriteCapabilityCard = {
  schema: 'sara.toolbroker.capability-card.v2',
  id: GOVERNED_UCONNECTOR_WRITE_CAPABILITY_ID,
  version: GOVERNED_UCONNECTOR_WRITE_CAPABILITY_VERSION,
  name: 'Governed connector write',
  provider: 'uconnector',
  purpose: 'Create or change one external record through confirmed CoreEngine execution.',
  when_to_use: 'Use only after deterministic write preparation and explicit human confirmation.',
  when_not_to_use: 'Do not use for reads, raw provider calls, or unconfirmed mutations.',
  operations: ['create', 'update', 'comment', 'delete'],
  entities: ['external_record'],
  modes: ['controlled_write'],
  profiles: [],
  required_prepared_data: ['uconnector_resource_activation', 'uconnector_operation_binding'],
  optional_prepared_data: ['uconnector_record', 'uconnector_field_map'],
  coverage_requirements: [
    'Require an active exact-resource binding and current connection write authorization.',
  ],
  result_levels: ['full'],
  risk: 'governed_write',
  risk_class: 'high',
  latency_class: 'balanced',
  cost_class: 'low',
  normalized_schema_version: 'sara.toolbroker.write-command.v1',
  output_artifact: 'confirmed_write_command',
  fallbacks: ['Fail closed before provider dispatch and require explicit reconciliation.'],
  eval_gate: 'controlled_write_canary',
  adapter: {
    id: GOVERNED_UCONNECTOR_WRITE_CAPABILITY_ID,
    version: GOVERNED_UCONNECTOR_WRITE_CAPABILITY_VERSION,
    manifest_version: 'uconnector.governed-write.v1',
  },
} as const satisfies ToolBrokerCapabilityCard

/** The first published connector write contract; execution remains in the existing write fence. */
export const connectorDealStatusUpdateCard = {
  ...governedUconnectorWriteCapabilityCard,
  id: 'crm.deal.update',
  version: '1.0.0',
  name: 'CRM deal status update',
  provider: 'pipedrive',
  purpose: 'Set one exact deal status to open, won, or lost after human confirmation.',
  when_to_use: 'Use an exact deal target and status through the governed proposal and confirmation path.',
  when_not_to_use: 'Do not use for arbitrary fields, deleted status, creates, or unconfirmed writes.',
  operations: ['update'],
  entities: ['deal'],
  required_prepared_data: ['connector_definition_revision'],
  optional_prepared_data: [],
  normalized_schema_version: 'crm.deal.v1',
  adapter: {
    id: 'connector.http.deal-status-update',
    version: '1.0.0',
    manifest_version: 'connector.http.deal-status-update.v1',
  },
} as const satisfies ToolBrokerCapabilityCard

/** Server authority for the reviewed Pipedrive operation; tenant documents cannot widen it. */
export const pipedriveDealStatusUpdateOperation = {
  effect: 'write',
  role: 'update',
  method: 'PATCH',
  path: '/api/v2/deals/{id}',
  target: { resource_key: 'deal', path_parameter: 'id' },
  body_fields: [{
    canonical_field: 'status', body_field: 'status', value_type: 'enum',
    allowed_values: ['open', 'won', 'lost'],
  }],
} as const
