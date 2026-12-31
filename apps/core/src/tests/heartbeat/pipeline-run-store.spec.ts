import { describe, expect, it } from 'vitest'
import { PipelineRunStore } from '../../heartbeat/pipelineRunStore'

describe('PipelineRunStore row mapping', () => {
  it('maps pipeline_run.attempt instead of legacy retries metadata', () => {
    const store = new PipelineRunStore({} as never)
    const mapper = store as unknown as {
      mapRowToPipelineRun(row: Record<string, unknown>): { attempt: number }
    }
    const now = new Date('2026-07-05T10:00:00.000Z')

    const run = mapper.mapRowToPipelineRun({
      id: '00000000-0000-4000-8000-000000000001',
      tenant_id: '00000000-0000-4000-8000-000000000002',
      idempotency_key: 'tenant:object:lane:v1',
      lane: 'email.spam_scan',
      object_type: 'email_message',
      object_id: '00000000-0000-4000-8000-000000000003',
      step_name: 'spam_scan',
      step_version: 'v1',
      status: 'running',
      worker_id: 'worker-a',
      created_at: now,
      last_started_at: now,
      last_finished_at: null,
      updated_at: now,
      attempt: 3,
      retries: 99,
      duration_ms: null,
      last_error_code: null,
      last_error_message: null,
      last_error_json: null,
      metadata: {},
    })

    expect(run.attempt).toBe(3)
  })
})
