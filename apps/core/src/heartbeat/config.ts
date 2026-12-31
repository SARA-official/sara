/**
 * Heartbeat Configuration
 *
 * Provides Heartbeat runtime configuration with validation.
 * Worker ID generation ensures uniqueness across processes.
 *
 * Spec: docs/heartbeat-dev-v1/01-runtime-foundation.md
 */

import { HEARTBEAT_EXPECTED_LANES, PREPARED_ADVANCE_WORK_LANES } from './types'
import type {
  HeartbeatConfig,
  HeartbeatLane,
  LaneBatchConfig,
  PreparedAdvanceWorkLane,
  RetrySchedule,
} from './types'

/**
 * Generate a unique worker ID.
 * Format: {prefix}-{hostname}-{pid}-{timestamp}
 */
export function generateWorkerId(prefix: string = 'heartbeat'): string {
  const hostname = process.env.HOSTNAME || process.env.HOST || 'unknown'
  const pid = process.pid
  const timestamp = Date.now().toString(36)
  const random = Math.random().toString(36).substring(2, 8)

  // Sanitize hostname to remove invalid characters
  const sanitizedHostname = hostname.replace(/[^a-zA-Z0-9-]/g, '_')

  return `${prefix}-${sanitizedHostname}-${pid}-${timestamp}-${random}`
}

/**
 * Parse retry schedule from comma-separated string.
 * Validates and returns array of second delays.
 */
export function parseRetrySchedule(input: string): RetrySchedule {
  const parts = input.split(',').map((s) => s.trim())

  if (parts.length === 0) {
    throw new Error('Retry schedule cannot be empty')
  }

  const delays = parts.map((s, i) => {
    const delay = Number.parseInt(s, 10)
    if (Number.isNaN(delay) || delay < 0) {
      throw new Error(`Invalid retry delay at index ${i}: "${s}" must be a non-negative number`)
    }
    return delay
  })

  // Validate monotonic increasing (optional, but good practice)
  for (let i = 1; i < delays.length; i++) {
    if (delays[i] < delays[i - 1]) {
      throw new Error(`Retry schedule should be monotonically increasing: ${delays.join(',')}`)
    }
  }

  return delays
}

export function parseEnabledHeartbeatLanes(input: string | undefined): HeartbeatLane[] {
  if (!input?.trim()) {
    return [...HEARTBEAT_EXPECTED_LANES]
  }

  const requested = input
    .split(',')
    .map((lane) => lane.trim())
    .filter((lane) => lane.length > 0)

  if (requested.length === 0) {
    return [...HEARTBEAT_EXPECTED_LANES]
  }

  const known = new Set<string>(HEARTBEAT_EXPECTED_LANES)
  const invalid = requested.filter((lane) => !known.has(lane))
  if (invalid.length > 0) {
    throw new Error(`Invalid HEARTBEAT_ENABLED_LANES value(s): ${invalid.join(', ')}`)
  }

  const requestedSet = new Set(requested)
  return HEARTBEAT_EXPECTED_LANES.filter((lane) => requestedSet.has(lane))
}

/**
 * Parse the `prepared_job.lane` values the `prepared.advance` lane may work on.
 *
 * Unset or empty means the full default set: a capability surface must never shrink because an
 * operator forgot a variable (CHAT-018). An unknown value fails hard rather than being dropped,
 * so a typo cannot silently disable the very lane it was meant to enable.
 */
export function parsePreparedAdvanceWorkLanes(
  input: string | undefined
): PreparedAdvanceWorkLane[] {
  if (!input?.trim()) {
    return [...PREPARED_ADVANCE_WORK_LANES]
  }

  const requested = input
    .split(',')
    .map((lane) => lane.trim())
    .filter((lane) => lane.length > 0)

  if (requested.length === 0) {
    return [...PREPARED_ADVANCE_WORK_LANES]
  }

  const known = new Set<string>(PREPARED_ADVANCE_WORK_LANES)
  const invalid = requested.filter((lane) => !known.has(lane))
  if (invalid.length > 0) {
    throw new Error(
      `Invalid HEARTBEAT_PREPARED_ADVANCE_WORK_LANES value(s): ${invalid.join(', ')}. ` +
        `Allowed values: ${PREPARED_ADVANCE_WORK_LANES.join(', ')}`
    )
  }

  const requestedSet = new Set(requested)
  return PREPARED_ADVANCE_WORK_LANES.filter((lane) => requestedSet.has(lane))
}

/**
 * One-line, operator-readable description of the effective work-lane set.
 *
 * Derived from the set itself, never from the environment string: the persisted worker runtime
 * profile writes every governed key back into `process.env` at boot, so a present variable proves
 * nothing about whether anyone restricted anything.
 */
export function describePreparedAdvanceWorkLanes(lanes: readonly string[]): string {
  const restricted = lanes.length < PREPARED_ADVANCE_WORK_LANES.length
  return `${lanes.join(', ')} (${
    restricted
      ? `explicit restriction of ${PREPARED_ADVANCE_WORK_LANES.length} default work lanes`
      : 'default set'
  })`
}

export function isHeartbeatLaneEnabled(
  config: Pick<
    HeartbeatConfig,
    | 'enabledLanes'
    | 'assetExtractEnabled'
    | 'activityAggregateEnabled'
    | 'objectEnrichEnabled'
    | 'memoryFirewallEnabled'
  >,
  lane: HeartbeatLane
): boolean {
  if (!config.enabledLanes.includes(lane)) {
    return false
  }
  if (lane === 'asset.extract') {
    return config.assetExtractEnabled
  }
  if (lane === 'activity.aggregate') {
    return config.activityAggregateEnabled
  }
  if (lane === 'object.enrich') {
    return config.objectEnrichEnabled
  }
  if (lane === 'memory.firewall') {
    return config.memoryFirewallEnabled
  }
  return true
}

/** How far a mailbox may fall behind its cadence before it counts as not syncing. */
export const syncGraceMs = (intervalSeconds: number) => Math.max(2 * intervalSeconds * 1000, 10 * 60 * 1000)

/**
 * Create heartbeat config from environment variables.
 * Validates bounds and provides defaults.
 */
export function createHeartbeatConfig(env: {
  HEARTBEAT_ENABLED?: string
  HEARTBEAT_ENABLED_LANES?: string
  HEARTBEAT_INTERVAL_SECONDS?: string
  HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS?: string
  HEARTBEAT_LEASE_SECONDS?: string
  HEARTBEAT_WORKER_ID_PREFIX?: string
  HEARTBEAT_BATCH_CONNECTOR?: string
  HEARTBEAT_BATCH_SPAM?: string
  HEARTBEAT_BATCH_GATE?: string
  HEARTBEAT_BATCH_ENRICH?: string
  HEARTBEAT_BATCH_FEED?: string
  HEARTBEAT_ASSET_EXTRACT_ENABLED?: string
  HEARTBEAT_ASSET_EXTRACT_BATCH_SIZE?: string
  HEARTBEAT_ASSET_EXTRACT_OCR_BATCH_SIZE?: string
  HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED?: string
  HEARTBEAT_ACTIVITY_AGGREGATE_INTERVAL_SECONDS?: string
  HEARTBEAT_ACTIVITY_AGGREGATE_BATCH_SIZE?: string
  HEARTBEAT_OBJECT_ENRICH_ENABLED?: string
  HEARTBEAT_OBJECT_ENRICH_BATCH_SIZE?: string
  HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS?: string
  HEARTBEAT_PREPARED_ADVANCE_BATCH_SIZE?: string
  HEARTBEAT_PREPARED_ADVANCE_WORK_LANES?: string
  HEARTBEAT_MEMORY_FIREWALL_ENABLED?: string
  HEARTBEAT_MEMORY_FIREWALL_BATCH_SIZE?: string
  HEARTBEAT_MAX_ATTEMPTS?: string
  HEARTBEAT_RETRY_SCHEDULE_SECONDS?: string
}): HeartbeatConfig {
  // Parse enabled flag with safe default-on behavior when unset.
  const enabledRaw = env.HEARTBEAT_ENABLED?.trim().toLowerCase()
  const enabled = enabledRaw === undefined ? true : ['1', 'true', 'yes', 'on'].includes(enabledRaw)
  const enabledLanes = parseEnabledHeartbeatLanes(env.HEARTBEAT_ENABLED_LANES)
  const preparedAdvanceWorkLanes = parsePreparedAdvanceWorkLanes(
    env.HEARTBEAT_PREPARED_ADVANCE_WORK_LANES
  )

  // Parse interval (60-300 range)
  const intervalSeconds = Number.parseInt(env.HEARTBEAT_INTERVAL_SECONDS || '60', 10)
  if (Number.isNaN(intervalSeconds) || intervalSeconds < 60 || intervalSeconds > 300) {
    throw new Error('HEARTBEAT_INTERVAL_SECONDS must be between 60 and 300 seconds')
  }

  const imapConnectorIntervalSeconds = Number.parseInt(
    env.HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS || '60',
    10
  )
  if (
    Number.isNaN(imapConnectorIntervalSeconds) ||
    imapConnectorIntervalSeconds < 60 ||
    imapConnectorIntervalSeconds > 3600
  ) {
    throw new Error('HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS must be between 60 and 3600 seconds')
  }

  // Parse lease duration
  const leaseSeconds = Number.parseInt(env.HEARTBEAT_LEASE_SECONDS || '120', 10)
  if (Number.isNaN(leaseSeconds) || leaseSeconds < 10) {
    throw new Error('HEARTBEAT_LEASE_SECONDS must be at least 10 seconds')
  }

  // Worker ID prefix
  const prefix = env.HEARTBEAT_WORKER_ID_PREFIX || 'heartbeat'

  // Batch sizes
  const batchSizes: LaneBatchConfig = {
    connector: Number.parseInt(env.HEARTBEAT_BATCH_CONNECTOR || '20', 10),
    spam: Number.parseInt(env.HEARTBEAT_BATCH_SPAM || '100', 10),
    gate: Number.parseInt(env.HEARTBEAT_BATCH_GATE || '100', 10),
    enrich: Number.parseInt(env.HEARTBEAT_BATCH_ENRICH || '50', 10),
    feed: Number.parseInt(env.HEARTBEAT_BATCH_FEED || '25', 10),
    assetExtract: Number.parseInt(env.HEARTBEAT_ASSET_EXTRACT_BATCH_SIZE || '5', 10),
    activityAggregate: Number.parseInt(env.HEARTBEAT_ACTIVITY_AGGREGATE_BATCH_SIZE || '500', 10),
    objectEnrich: Number.parseInt(env.HEARTBEAT_OBJECT_ENRICH_BATCH_SIZE || '10', 10),
    preparedAdvance: Number.parseInt(env.HEARTBEAT_PREPARED_ADVANCE_BATCH_SIZE || '50', 10),
    memoryFirewall: Number.parseInt(env.HEARTBEAT_MEMORY_FIREWALL_BATCH_SIZE || '10', 10),
  }

  // Validate batch sizes
  for (const [lane, size] of Object.entries(batchSizes)) {
    if (Number.isNaN(size) || size < 1 || size > 1000) {
      throw new Error(`HEARTBEAT_BATCH_${lane.toUpperCase()} must be between 1 and 1000`)
    }
  }

  const activityAggregateEnabledRaw = env.HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED?.trim().toLowerCase()
  const activityAggregateEnabled =
    activityAggregateEnabledRaw === undefined
      ? true
      : ['1', 'true', 'yes', 'on'].includes(activityAggregateEnabledRaw)

  const activityAggregateIntervalSeconds = Number.parseInt(
    env.HEARTBEAT_ACTIVITY_AGGREGATE_INTERVAL_SECONDS || '60',
    10
  )
  if (
    Number.isNaN(activityAggregateIntervalSeconds) ||
    activityAggregateIntervalSeconds < 60 ||
    activityAggregateIntervalSeconds > 3600
  ) {
    throw new Error(
      'HEARTBEAT_ACTIVITY_AGGREGATE_INTERVAL_SECONDS must be between 60 and 3600 seconds'
    )
  }

  const assetExtractEnabledRaw = env.HEARTBEAT_ASSET_EXTRACT_ENABLED?.trim().toLowerCase()
  const assetExtractEnabled =
    assetExtractEnabledRaw === undefined
      ? true
      : ['1', 'true', 'yes', 'on'].includes(assetExtractEnabledRaw)
  const assetExtractOcrBatchSize = Number.parseInt(
    env.HEARTBEAT_ASSET_EXTRACT_OCR_BATCH_SIZE || '1',
    10
  )
  if (
    Number.isNaN(assetExtractOcrBatchSize) ||
    assetExtractOcrBatchSize < 0 ||
    assetExtractOcrBatchSize > 50
  ) {
    throw new Error('HEARTBEAT_ASSET_EXTRACT_OCR_BATCH_SIZE must be between 0 and 50')
  }

  const objectEnrichEnabledRaw = env.HEARTBEAT_OBJECT_ENRICH_ENABLED?.trim().toLowerCase()
  const objectEnrichEnabled =
    objectEnrichEnabledRaw === undefined
      ? true
      : ['1', 'true', 'yes', 'on'].includes(objectEnrichEnabledRaw)

  const objectEnrichMaxAttempts = Number.parseInt(
    env.HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS || '3',
    10
  )
  if (
    Number.isNaN(objectEnrichMaxAttempts) ||
    objectEnrichMaxAttempts < 1 ||
    objectEnrichMaxAttempts > 20
  ) {
    throw new Error('HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS must be between 1 and 20')
  }

  const memoryFirewallEnabledRaw = env.HEARTBEAT_MEMORY_FIREWALL_ENABLED?.trim().toLowerCase()
  const memoryFirewallEnabled =
    memoryFirewallEnabledRaw === undefined
      ? false
      : ['1', 'true', 'yes', 'on'].includes(memoryFirewallEnabledRaw)

  // Max attempts
  const maxAttempts = Number.parseInt(env.HEARTBEAT_MAX_ATTEMPTS || '5', 10)
  if (Number.isNaN(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
    throw new Error('HEARTBEAT_MAX_ATTEMPTS must be between 1 and 20')
  }

  // Retry schedule
  const retryScheduleInput = env.HEARTBEAT_RETRY_SCHEDULE_SECONDS || '0,120,300,900'
  const retryScheduleSeconds = parseRetrySchedule(retryScheduleInput)

  // Validate that retry schedule length matches max attempts - 1
  // (first attempt is immediate with 0 delay)
  if (retryScheduleSeconds.length > maxAttempts) {
    throw new Error(
      `Retry schedule has ${retryScheduleSeconds.length} entries but max_attempts is ${maxAttempts}`
    )
  }

  return {
    enabled,
    enabledLanes,
    intervalSeconds,
    imapConnectorIntervalSeconds,
    leaseSeconds,
    workerId: generateWorkerId(prefix),
    maxAttempts,
    retryScheduleSeconds,
    batchSizes,
    preparedAdvanceWorkLanes,
    activityAggregateEnabled,
    activityAggregateIntervalSeconds,
    assetExtractEnabled,
    assetExtractOcrBatchSize,
    objectEnrichEnabled,
    objectEnrichMaxAttempts,
    memoryFirewallEnabled,
  }
}

/**
 * Get retry delay for a given attempt number.
 * Returns 0 for first attempt, then scheduled delays.
 * Returns null if max attempts exceeded.
 */
export function getRetryDelay(
  attempt: number,
  schedule: RetrySchedule,
  maxAttempts: number
): number | null {
  if (attempt < 1 || attempt > maxAttempts) {
    return null
  }

  // First attempt (attempt=1) gets 0 delay
  if (attempt === 1) {
    return 0
  }

  // Subsequent attempts get scheduled delays
  // attempt=2 -> schedule[0], attempt=3 -> schedule[1], etc.
  const index = attempt - 2
  return schedule[index] ?? null
}

/**
 * Check if an attempt should result in permanent error.
 */
export function isPermanentError(attempt: number, maxAttempts: number): boolean {
  return attempt > maxAttempts
}

/**
 * Calculate next retry timestamp from now.
 */
export function calculateNextRetryAt(
  attempt: number,
  schedule: RetrySchedule,
  maxAttempts: number
): Date | null {
  const delaySeconds = getRetryDelay(attempt, schedule, maxAttempts)

  if (delaySeconds === null) {
    return null
  }

  const retryAt = new Date()
  retryAt.setSeconds(retryAt.getSeconds() + delaySeconds)

  return retryAt
}
