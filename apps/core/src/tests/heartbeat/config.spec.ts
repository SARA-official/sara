/**
 * Heartbeat Config Tests
 *
 * Tests for Heartbeat configuration parsing and validation.
 *
 * Spec: docs/heartbeat-dev-v1/01-runtime-foundation.md
 */

import { describe, it, expect } from 'vitest'
import {
  generateWorkerId,
  parseRetrySchedule,
  parseEnabledHeartbeatLanes,
  isHeartbeatLaneEnabled,
  createHeartbeatConfig,
  getRetryDelay,
  calculateNextRetryAt,
  isPermanentError,
} from '../../heartbeat/config'
import { HEARTBEAT_EXPECTED_LANES } from '../../heartbeat/types'

describe('Heartbeat Config', () => {
  describe('generateWorkerId', () => {
    it('should generate unique worker IDs', () => {
      const id1 = generateWorkerId('heartbeat')
      const id2 = generateWorkerId('heartbeat')

      expect(id1).not.toBe(id2)
      expect(id1).toMatch(/^heartbeat-/)
      expect(id2).toMatch(/^heartbeat-/)
    })

    it('should use custom prefix', () => {
      const id = generateWorkerId('custom')
      expect(id).toMatch(/^custom-/)
    })

    it('should include hostname and pid', () => {
      const id = generateWorkerId('test')
      const parts = id.split('-')

      // Format: prefix-hostname-pid-timestamp-random
      expect(parts.length).toBeGreaterThanOrEqual(5)
      expect(parts[0]).toBe('test')
    })
  })

  describe('parseRetrySchedule', () => {
    it('should parse comma-separated delays', () => {
      const schedule = parseRetrySchedule('0,120,300,900')
      expect(schedule).toEqual([0, 120, 300, 900])
    })

    it('should handle single value', () => {
      const schedule = parseRetrySchedule('60')
      expect(schedule).toEqual([60])
    })

    it('should reject empty string', () => {
      expect(() => parseRetrySchedule('')).toThrow()
    })

    it('should reject non-numeric values', () => {
      expect(() => parseRetrySchedule('a,b,c')).toThrow()
    })

    it('should reject negative values', () => {
      expect(() => parseRetrySchedule('-10,20')).toThrow()
    })
  })

  describe('parseEnabledHeartbeatLanes', () => {
    it('defaults to all lanes when unset', () => {
      expect(parseEnabledHeartbeatLanes(undefined)).toEqual(HEARTBEAT_EXPECTED_LANES)
      expect(parseEnabledHeartbeatLanes('')).toEqual(HEARTBEAT_EXPECTED_LANES)
    })

    it('keeps canonical order for selected lanes', () => {
      expect(
        parseEnabledHeartbeatLanes('ai_budget.reservation_expiry,email.gate,connector.fetch')
      ).toEqual(['connector.fetch', 'email.gate', 'ai_budget.reservation_expiry'])
    })

    it('rejects unknown lane ids', () => {
      expect(() => parseEnabledHeartbeatLanes('connector.fetch,missing.lane')).toThrow(
        /Invalid HEARTBEAT_ENABLED_LANES/
      )
    })
  })

  describe('createHeartbeatConfig', () => {
    const defaultEnv = {
      HEARTBEAT_ENABLED: 'true',
      HEARTBEAT_INTERVAL_SECONDS: '60',
      HEARTBEAT_LEASE_SECONDS: '120',
      HEARTBEAT_WORKER_ID_PREFIX: 'heartbeat',
      HEARTBEAT_BATCH_CONNECTOR: '20',
      HEARTBEAT_BATCH_SPAM: '100',
      HEARTBEAT_BATCH_GATE: '100',
      HEARTBEAT_BATCH_ENRICH: '50',
      HEARTBEAT_BATCH_FEED: '100',
      HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED: 'true',
      HEARTBEAT_ACTIVITY_AGGREGATE_INTERVAL_SECONDS: '60',
      HEARTBEAT_ACTIVITY_AGGREGATE_BATCH_SIZE: '500',
      HEARTBEAT_MAX_ATTEMPTS: '5',
      HEARTBEAT_RETRY_SCHEDULE_SECONDS: '0,120,300,900',
    }

    it('should create config with defaults', () => {
      const config = createHeartbeatConfig(defaultEnv)

      expect(config.enabled).toBe(true)
      expect(config.enabledLanes).toEqual(HEARTBEAT_EXPECTED_LANES)
      expect(config.intervalSeconds).toBe(60)
      expect(config.leaseSeconds).toBe(120)
      expect(config.maxAttempts).toBe(5)
      expect(config.retryScheduleSeconds).toEqual([0, 120, 300, 900])
      expect(config.activityAggregateEnabled).toBe(true)
      expect(config.activityAggregateIntervalSeconds).toBe(60)
      expect(config.assetExtractEnabled).toBe(true)
      expect(config.objectEnrichEnabled).toBe(true)
    })

    it('should parse enabled lane gate', () => {
      const config = createHeartbeatConfig({
        ...defaultEnv,
        HEARTBEAT_ENABLED_LANES: 'connector.fetch,email.spam_scan',
      })

      expect(config.enabledLanes).toEqual(['connector.fetch', 'email.spam_scan'])
    })

    it('should evaluate enabled lanes together with explicit lane flags', () => {
      const config = createHeartbeatConfig({
        ...defaultEnv,
        HEARTBEAT_ENABLED_LANES: 'connector.fetch,asset.extract,activity.aggregate,object.enrich',
        HEARTBEAT_ASSET_EXTRACT_ENABLED: 'false',
        HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED: 'false',
        HEARTBEAT_OBJECT_ENRICH_ENABLED: 'false',
      })

      expect(isHeartbeatLaneEnabled(config, 'connector.fetch')).toBe(true)
      expect(isHeartbeatLaneEnabled(config, 'email.gate')).toBe(false)
      expect(isHeartbeatLaneEnabled(config, 'asset.extract')).toBe(false)
      expect(isHeartbeatLaneEnabled(config, 'activity.aggregate')).toBe(false)
      expect(isHeartbeatLaneEnabled(config, 'object.enrich')).toBe(false)
    })

    it('should parse batch sizes', () => {
      const config = createHeartbeatConfig(defaultEnv)

      expect(config.batchSizes.connector).toBe(20)
      expect(config.batchSizes.spam).toBe(100)
      expect(config.batchSizes.gate).toBe(100)
      expect(config.batchSizes.enrich).toBe(50)
      expect(config.batchSizes.feed).toBe(100)
      expect(config.batchSizes.activityAggregate).toBe(500)
    })

    it('should handle disabled activity aggregation', () => {
      const config = createHeartbeatConfig({
        ...defaultEnv,
        HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED: 'false',
      })

      expect(config.activityAggregateEnabled).toBe(false)
    })

    it('should handle disabled asset extraction and object enrichment', () => {
      const config = createHeartbeatConfig({
        ...defaultEnv,
        HEARTBEAT_ASSET_EXTRACT_ENABLED: 'false',
        HEARTBEAT_OBJECT_ENRICH_ENABLED: 'false',
      })

      expect(config.assetExtractEnabled).toBe(false)
      expect(config.objectEnrichEnabled).toBe(false)
    })

    it('should reject invalid activity aggregate interval', () => {
      expect(() => {
        createHeartbeatConfig({
          ...defaultEnv,
          HEARTBEAT_ACTIVITY_AGGREGATE_INTERVAL_SECONDS: '30',
        })
      }).toThrow()
    })

    it('should reject interval below minimum', () => {
      expect(() => {
        createHeartbeatConfig({ ...defaultEnv, HEARTBEAT_INTERVAL_SECONDS: '30' })
      }).toThrow()
    })

    it('should reject interval above maximum', () => {
      expect(() => {
        createHeartbeatConfig({ ...defaultEnv, HEARTBEAT_INTERVAL_SECONDS: '500' })
      }).toThrow()
    })

    it('should reject invalid retry schedule', () => {
      expect(() => {
        createHeartbeatConfig({
          ...defaultEnv,
          HEARTBEAT_RETRY_SCHEDULE_SECONDS: 'invalid',
        })
      }).toThrow()
    })

    it('should generate unique worker ID', () => {
      const config1 = createHeartbeatConfig(defaultEnv)
      const config2 = createHeartbeatConfig(defaultEnv)

      expect(config1.workerId).not.toBe(config2.workerId)
    })

    it('should handle disabled heartbeat', () => {
      const config = createHeartbeatConfig({
        ...defaultEnv,
        HEARTBEAT_ENABLED: 'false',
      })

      expect(config.enabled).toBe(false)
    })

    it('should default heartbeat to enabled when flag is omitted', () => {
      const envWithoutEnabled = { ...defaultEnv }
      delete (envWithoutEnabled as { HEARTBEAT_ENABLED?: string }).HEARTBEAT_ENABLED

      const config = createHeartbeatConfig(envWithoutEnabled)
      expect(config.enabled).toBe(true)
    })
  })

  describe('getRetryDelay', () => {
    const schedule = [0, 120, 300, 900]
    const maxAttempts = 5

    it('should return 0 for first attempt', () => {
      expect(getRetryDelay(1, schedule, maxAttempts)).toBe(0)
    })

    it('should return scheduled delays for subsequent attempts', () => {
      // attempt=2 -> schedule[0] = 0 (first retry is immediate)
      expect(getRetryDelay(2, schedule, maxAttempts)).toBe(0)
      // attempt=3 -> schedule[1] = 120
      expect(getRetryDelay(3, schedule, maxAttempts)).toBe(120)
      // attempt=4 -> schedule[2] = 300
      expect(getRetryDelay(4, schedule, maxAttempts)).toBe(300)
      // attempt=5 -> schedule[3] = 900
      expect(getRetryDelay(5, schedule, maxAttempts)).toBe(900)
    })

    it('should return null for invalid attempt', () => {
      expect(getRetryDelay(0, schedule, maxAttempts)).toBeNull()
      expect(getRetryDelay(6, schedule, maxAttempts)).toBeNull()
    })

    it('should return null when exceeding max attempts', () => {
      expect(getRetryDelay(10, schedule, maxAttempts)).toBeNull()
    })
  })

  describe('isPermanentError', () => {
    const maxAttempts = 5

    it('should return false for attempts within limit', () => {
      expect(isPermanentError(1, maxAttempts)).toBe(false)
      expect(isPermanentError(5, maxAttempts)).toBe(false)
    })

    it('should return true when exceeding max attempts', () => {
      expect(isPermanentError(6, maxAttempts)).toBe(true)
      expect(isPermanentError(10, maxAttempts)).toBe(true)
    })
  })

  describe('calculateNextRetryAt', () => {
    const schedule = [0, 120, 300, 900]
    const maxAttempts = 5

    it('should return current time for first attempt', () => {
      const retryAt = calculateNextRetryAt(1, schedule, maxAttempts)
      expect(retryAt).not.toBeNull()

      const now = Date.now()
      const diff = Math.abs(retryAt!.getTime() - now)
      expect(diff).toBeLessThan(1000) // Within 1 second
    })

    it('should calculate future retry time for subsequent attempts', () => {
      // Use attempt=3 which has 120 second delay
      const retryAt = calculateNextRetryAt(3, schedule, maxAttempts)
      expect(retryAt).not.toBeNull()

      const now = Date.now()
      const diff = retryAt!.getTime() - now
      expect(diff).toBeGreaterThan(119000) // At least 2 minutes minus 1s
      expect(diff).toBeLessThan(121000) // At most 2 minutes plus 1s
    })

    it('should return null for invalid attempt', () => {
      expect(calculateNextRetryAt(0, schedule, maxAttempts)).toBeNull()
      expect(calculateNextRetryAt(10, schedule, maxAttempts)).toBeNull()
    })
  })
})
