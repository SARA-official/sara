/**
 * Heartbeat Idempotency
 *
 * Idempotency key generation and validation for pipeline runs.
 * Ensures one-row-per-logical-operation semantics.
 *
 * Key format: tenant_id:provider:account_id:object_id:lane:step_version
 *
 * Spec: docs/heartbeat-dev-v1/04-executors-idempotency-retries.md
 */

import type { HeartbeatLane } from './types'

/**
 * Idempotency key components.
 */
export interface IdempotencyKeyComponents {
  tenant_id: string
  provider: string // e.g., 'imap', 'google'
  account_id: string
  object_id: string // UUID of the object being processed
  lane: HeartbeatLane
  step_version: string // e.g., 'v1', 'v2'
}

/**
 * Create an idempotency key from components.
 */
export function createIdempotencyKey(components: IdempotencyKeyComponents): string {
  return [
    components.tenant_id,
    components.provider,
    components.account_id,
    components.object_id,
    components.lane,
    components.step_version,
  ].join(':')
}

/**
 * Parse an idempotency key into components.
 * Returns null if the key is invalid.
 */
export function parseIdempotencyKey(key: string): IdempotencyKeyComponents | null {
  const parts = key.split(':')

  if (parts.length !== 6) {
    return null
  }

  const [tenant_id, provider, account_id, object_id, lane, step_version] = parts

  // Validate lane
  const validLanes: HeartbeatLane[] = [
    'connector.fetch',
    'email.spam_scan',
    'email.gate',
    'email.enrich',
    'feed.materialize',
    'activity.aggregate',
    'object.enrich',
    'memory.firewall',
  ]
  if (!validLanes.includes(lane as HeartbeatLane)) {
    return null
  }

  return {
    tenant_id,
    provider,
    account_id,
    object_id,
    lane: lane as HeartbeatLane,
    step_version,
  }
}

/**
 * Create idempotency key for connector fetch lane.
 */
export function createConnectorIdempotencyKey(params: {
  tenant_id: string
  provider: string
  account_id: string
  step_version?: string
}): string {
  return createIdempotencyKey({
    tenant_id: params.tenant_id,
    provider: params.provider,
    account_id: params.account_id,
    object_id: params.account_id, // For connector, account_id is the object
    lane: 'connector.fetch',
    step_version: params.step_version || 'v1',
  })
}

/**
 * Create idempotency key for email spam scan lane.
 */
export function createSpamScanIdempotencyKey(params: {
  tenant_id: string
  message_id: string
  provider?: string
  step_version?: string
}): string {
  return createIdempotencyKey({
    tenant_id: params.tenant_id,
    provider: params.provider || 'email',
    account_id: 'system', // Spam scan doesn't use account
    object_id: params.message_id,
    lane: 'email.spam_scan',
    step_version: params.step_version || 'v1',
  })
}

/**
 * Create idempotency key for email enrich lane.
 */
export function createEnrichIdempotencyKey(params: {
  tenant_id: string
  message_id: string
  provider?: string
  step_version?: string
}): string {
  return createIdempotencyKey({
    tenant_id: params.tenant_id,
    provider: params.provider || 'email',
    account_id: 'system',
    object_id: params.message_id,
    lane: 'email.enrich',
    step_version: params.step_version || 'v1',
  })
}

/**
 * Create idempotency key for email gate lane.
 */
export function createGateIdempotencyKey(params: {
  tenant_id: string
  message_id: string
  provider?: string
  config_hash: string
  step_version?: string
}): string {
  const suffix = params.config_hash.slice(0, 12)
  return createIdempotencyKey({
    tenant_id: params.tenant_id,
    provider: params.provider || 'email',
    account_id: 'system',
    object_id: params.message_id,
    lane: 'email.gate',
    step_version: `${params.step_version || 'v1'}__${suffix}`,
  })
}

/**
 * Create idempotency key for feed materialize lane.
 */
export function createFeedMaterializeIdempotencyKey(params: {
  tenant_id: string
  message_id: string
  provider?: string
  step_version?: string
}): string {
  return createIdempotencyKey({
    tenant_id: params.tenant_id,
    provider: params.provider || 'feed',
    account_id: 'system',
    object_id: params.message_id,
    lane: 'feed.materialize',
    step_version: params.step_version || 'v1',
  })
}

/**
 * Validate an idempotency key format.
 */
export function isValidIdempotencyKey(key: string): boolean {
  return parseIdempotencyKey(key) !== null
}

/**
 * Extract the lane from an idempotency key.
 */
export function extractLaneFromKey(key: string): HeartbeatLane | null {
  const parts = key.split(':')
  if (parts.length !== 6) {
    return null
  }

  const lane = parts[4]
  const validLanes: HeartbeatLane[] = [
    'connector.fetch',
    'email.spam_scan',
    'email.gate',
    'email.enrich',
    'feed.materialize',
    'activity.aggregate',
    'object.enrich',
    'memory.firewall',
  ]

  return validLanes.includes(lane as HeartbeatLane) ? (lane as HeartbeatLane) : null
}

/**
 * Create idempotency key for activity aggregation lane.
 */
export function createActivityAggregateIdempotencyKey(params: {
  tenant_id: string
  workspace_id: string
  run_key: string
  step_version?: string
}): string {
  return createIdempotencyKey({
    tenant_id: params.tenant_id,
    provider: 'activity',
    account_id: params.workspace_id,
    object_id: params.workspace_id,
    lane: 'activity.aggregate',
    step_version: `${params.step_version || 'v1'}__${params.run_key}`,
  })
}

/**
 * Create idempotency key for unified object enrichment lane.
 */
export function createObjectEnrichIdempotencyKey(params: {
  tenant_id: string
  object_ref_id: string
  input_hash: string
  step_version?: string
}): string {
  const suffix = params.input_hash.slice(0, 12)
  return createIdempotencyKey({
    tenant_id: params.tenant_id,
    provider: 'prepared-object',
    account_id: 'system',
    object_id: params.object_ref_id,
    lane: 'object.enrich',
    step_version: `${params.step_version || 'v1'}__${suffix}`,
  })
}

/**
 * Extract the tenant ID from an idempotency key.
 */
export function extractTenantIdFromKey(key: string): string | null {
  const parts = key.split(':')
  return parts.length === 6 ? parts[0] : null
}
