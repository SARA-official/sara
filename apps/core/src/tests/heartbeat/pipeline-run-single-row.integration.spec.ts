import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { PipelineRunStore } from '../../heartbeat/pipelineRunStore'
import { getDatabase } from '../../config/database'

describe('PipelineRunStore one-row semantics', () => {
  const tenantId = '00000000-0000-4000-8000-000000000031'
  const objectId = '00000000-0000-4000-8000-000000000032'
  let db: ReturnType<typeof getDatabase>

  beforeEach(async () => {
    db = getDatabase()
  })

  afterEach(async () => {
    await db.deleteFrom('pipeline_run').where('tenant_id', '=', tenantId).execute()
  })

  it('parses claim response and keeps a single logical row contract', async () => {
    const store = new PipelineRunStore(db as any)

    const claim1 = await store.claim({
      tenant_id: tenantId,
      idempotency_key: 'single-row-key',
      lane: 'email.enrich',
      object_type: 'email_message',
      object_id: objectId,
      step_name: 'enrich',
      step_version: 'v1',
      worker_id: 'worker-a',
    })

    expect(claim1.claimed).toBe(true)
    expect(claim1.reason).toBe('new')
    expect(claim1.run_id).toBeTruthy()
    expect(claim1.attempt).toBe(1)
    await store.markSuccess(claim1.run_id!)

    const claim2 = await store.claim({
      tenant_id: tenantId,
      idempotency_key: 'single-row-key',
      lane: 'email.enrich',
      object_type: 'email_message',
      object_id: objectId,
      step_name: 'enrich',
      step_version: 'v1',
      worker_id: 'worker-b',
    })

    expect(claim2.claimed).toBe(false)
    expect(claim2.reason).toBe('already_succeeded')
  })

  it('passes retry metadata to markError', async () => {
    const store = new PipelineRunStore(db as any)
    const claim = await store.claim({
      tenant_id: tenantId,
      idempotency_key: 'mark-error-key',
      lane: 'email.enrich',
      object_type: 'email_message',
      object_id: objectId,
      step_name: 'enrich',
      step_version: 'v1',
      worker_id: 'worker-a',
    })

    expect(claim.run_id).toBeTruthy()

    const nextRetryAt = new Date('2026-02-18T10:00:00.000Z')
    const ok = await store.markError(
      claim.run_id!,
      { code: 'E', message: 'boom' },
      { next_retry_at: nextRetryAt, is_permanent: false }
    )

    expect(ok).toBe(true)
  })
})
