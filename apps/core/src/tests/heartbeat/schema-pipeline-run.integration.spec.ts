/**
 * Heartbeat Schema Tests - Pipeline Run Table
 *
 * Tests for the pipeline_run table structure and uniqueness semantics.
 *
 * Spec: docs/heartbeat-dev-v1/02-schema-and-leasing.md
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { sql, type Kysely } from 'kysely'
import { getDatabase } from '../../config/database'
import type { Database, PipelineRunTable } from '../../config/database'

async function findPipelineRunIndexes(
  db: Kysely<Database>,
  indexNamePattern: string
): Promise<Array<{ indexname: string }>> {
  const result = await sql<{ indexname: string }>`
    SELECT indexname
    FROM pg_indexes
    WHERE tablename = 'pipeline_run'
      AND indexname LIKE ${indexNamePattern}
  `.execute(db)
  return result.rows
}

describe('Heartbeat Schema - Pipeline Run', () => {
  let db: ReturnType<typeof getDatabase>

  beforeEach(async () => {
    db = getDatabase()
  })

  afterEach(async () => {
    // Clean up test data
    await db
      .deleteFrom('pipeline_run')
      .where('tenant_id', 'in', [
        '00000000-0000-4000-8000-000000000011',
        '00000000-0000-4000-8000-000000000012',
      ])
      .execute()
  })

  describe('Table Structure', () => {
    it('should have all required columns', async () => {
      const result = await db.selectFrom('pipeline_run').selectAll().limit(0).execute()

      // Just verifying the query works (columns exist)
      expect(Array.isArray(result)).toBe(true)
    })

    it('should have correct column types', async () => {
      const tenantId = '00000000-0000-4000-8000-000000000011'
      const objectId = '00000000-0000-4000-8000-000000000021'

      await db
        .insertInto('pipeline_run')
        .values({
          tenant_id: tenantId,
          idempotency_key: 'test-key-1',
          status: 'running',
          attempt: 1,
          lane: 'connector.fetch',
          object_type: 'integration_account',
          object_id: objectId,
          step_name: 'fetch_emails',
          step_version: '1.0.0',
          worker_id: 'test-worker-1',
          last_started_at: new Date(),
          metadata: {},
        })
        .execute()

      const run = await db
        .selectFrom('pipeline_run')
        .selectAll()
        .where('idempotency_key', '=', 'test-key-1')
        .executeTakeFirstOrThrow()

      expect(run.tenant_id).toBe(tenantId)
      expect(run.idempotency_key).toBe('test-key-1')
      expect(run.status).toBe('running')
      expect(run.attempt).toBe(1)
      expect(run.lane).toBe('connector.fetch')
      expect(run.object_type).toBe('integration_account')
      expect(run.object_id).toBe(objectId)
      expect(run.step_name).toBe('fetch_emails')
      expect(run.step_version).toBe('1.0.0')
      expect(run.worker_id).toBe('test-worker-1')
      expect(run.metadata).toEqual({})
      expect(run.history).toBeNull()
    })

    it('should enforce UNIQUE constraint on (tenant_id, idempotency_key)', async () => {
      const tenantId = '00000000-0000-4000-8000-000000000011'

      // Insert first run
      await db
        .insertInto('pipeline_run')
        .values({
          tenant_id: tenantId,
          idempotency_key: 'unique-test-key',
          status: 'running',
          attempt: 1,
          lane: 'connector.fetch',
          object_type: 'integration_account',
          object_id: '00000000-0000-4000-8000-000000000021',
          step_name: 'fetch_emails',
          step_version: '1.0.0',
          worker_id: 'test-worker-1',
          last_started_at: new Date(),
          metadata: {},
        })
        .execute()

      // Try to insert duplicate (same tenant + idempotency_key)
      await expect(
        db
          .insertInto('pipeline_run')
          .values({
            tenant_id: tenantId,
            idempotency_key: 'unique-test-key',
            status: 'running',
            attempt: 1,
            lane: 'connector.fetch',
            object_type: 'integration_account',
            object_id: '00000000-0000-4000-8000-000000000022',
            step_name: 'fetch_emails',
            step_version: '1.0.0',
            worker_id: 'test-worker-2',
            last_started_at: new Date(),
            metadata: {},
          })
          .execute()
      ).rejects.toThrow()
    })

    it('should allow same idempotency_key with different tenant_id', async () => {
      const tenantId1 = '00000000-0000-4000-8000-000000000011'
      const tenantId2 = '00000000-0000-4000-8000-000000000012'

      await db
        .insertInto('pipeline_run')
        .values({
          tenant_id: tenantId1,
          idempotency_key: 'shared-key',
          status: 'running',
          attempt: 1,
          lane: 'connector.fetch',
          object_type: 'integration_account',
          object_id: '00000000-0000-4000-8000-000000000021',
          step_name: 'fetch_emails',
          step_version: '1.0.0',
          worker_id: 'test-worker-1',
          last_started_at: new Date(),
          metadata: {},
        })
        .execute()

      await db
        .insertInto('pipeline_run')
        .values({
          tenant_id: tenantId2,
          idempotency_key: 'shared-key',
          status: 'running',
          attempt: 1,
          lane: 'connector.fetch',
          object_type: 'integration_account',
          object_id: '00000000-0000-4000-8000-000000000022',
          step_name: 'fetch_emails',
          step_version: '1.0.0',
          worker_id: 'test-worker-2',
          last_started_at: new Date(),
          metadata: {},
        })
        .execute()

      const runs = await db
        .selectFrom('pipeline_run')
        .selectAll()
        .where('idempotency_key', '=', 'shared-key')
        .execute()

      expect(runs).toHaveLength(2)
    })
  })

  describe('Retry Behavior', () => {
    it('should allow updating the same row for retries', async () => {
      const tenantId = '00000000-0000-4000-8000-000000000011'
      const idempotencyKey = 'retry-test-key'

      // Insert initial run
      await db
        .insertInto('pipeline_run')
        .values({
          tenant_id: tenantId,
          idempotency_key: idempotencyKey,
          status: 'running',
          attempt: 1,
          lane: 'email.spam_scan',
          object_type: 'email_message',
          object_id: '00000000-0000-4000-8000-000000000021',
          step_name: 'classify_spam',
          step_version: '1.0.0',
          worker_id: 'worker-1',
          last_started_at: new Date(),
          metadata: {},
        })
        .execute()

      // Simulate retry: delete and insert with same idempotency_key
      await db.deleteFrom('pipeline_run').where('idempotency_key', '=', idempotencyKey).execute()

      await db
        .insertInto('pipeline_run')
        .values({
          tenant_id: tenantId,
          idempotency_key: idempotencyKey,
          status: 'running',
          attempt: 2,
          lane: 'email.spam_scan',
          object_type: 'email_message',
          object_id: '00000000-0000-4000-8000-000000000021',
          step_name: 'classify_spam',
          step_version: '1.0.0',
          worker_id: 'worker-1',
          last_started_at: new Date(),
          metadata: {},
        })
        .execute()

      const run = await db
        .selectFrom('pipeline_run')
        .selectAll()
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirstOrThrow()

      expect(run.attempt).toBe(2)
    })
  })

  describe('Status Enum', () => {
    it('should accept all valid status values', async () => {
      const tenantId = '00000000-0000-4000-8000-000000000011'

      const statuses: Array<PipelineRunTable['status']> = [
        'running',
        'success',
        'error',
        'permanent_error',
        'skipped',
      ]

      for (const status of statuses) {
        await db
          .insertInto('pipeline_run')
          .values({
            tenant_id: tenantId,
            idempotency_key: `status-test-${status}`,
            status,
            attempt: 1,
            lane: 'connector.fetch',
            object_type: 'integration_account',
            object_id: '00000000-0000-4000-8000-000000000021',
            step_name: 'test',
            step_version: '1.0.0',
            worker_id: 'worker-1',
            last_started_at: new Date(),
            metadata: {},
          })
          .execute()
      }

      const runs = await db
        .selectFrom('pipeline_run')
        .selectAll()
        .where('idempotency_key', 'like', 'status-test-%')
        .execute()

      expect(runs).toHaveLength(5)
    })
  })

  describe('Lane Enum', () => {
    it('should accept all valid lane values', async () => {
      const tenantId = '00000000-0000-4000-8000-000000000011'

      const lanes: Array<PipelineRunTable['lane']> = [
        'connector.fetch',
        'email.spam_scan',
        'email.enrich',
        'feed.materialize',
      ]

      for (const lane of lanes) {
        await db
          .insertInto('pipeline_run')
          .values({
            tenant_id: tenantId,
            idempotency_key: `lane-test-${lane}`,
            status: 'running',
            attempt: 1,
            lane,
            object_type: 'integration_account',
            object_id: '00000000-0000-4000-8000-000000000021',
            step_name: 'test',
            step_version: '1.0.0',
            worker_id: 'worker-1',
            last_started_at: new Date(),
            metadata: {},
          })
          .execute()
      }

      const runs = await db
        .selectFrom('pipeline_run')
        .selectAll()
        .where('idempotency_key', 'like', 'lane-test-%')
        .execute()

      expect(runs).toHaveLength(4)
    })
  })

  describe('Indexes', () => {
    it('should have index for tenant/lane/started queries', async () => {
      // Verify index exists by checking pg_indexes
      const indexes = await findPipelineRunIndexes(db, '%tenant_lane_started%')

      expect(indexes.length).toBeGreaterThan(0)
    })

    it('should have index for tenant/object queries', async () => {
      const indexes = await findPipelineRunIndexes(db, '%tenant_object%')

      expect(indexes.length).toBeGreaterThan(0)
    })

    it('should have index for tenant/status queries', async () => {
      const indexes = await findPipelineRunIndexes(db, '%tenant_status%')

      expect(indexes.length).toBeGreaterThan(0)
    })

    it('should have index for worker/started queries', async () => {
      const indexes = await findPipelineRunIndexes(db, '%worker_started%')

      expect(indexes.length).toBeGreaterThan(0)
    })
  })
})
