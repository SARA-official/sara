import { describe, expect, it } from 'vitest'

import type { CoreEngineResult } from '../coreengine'
import {
  getInitiativeArchiveExecutionFailure,
  isVerifiedArchiveMutation,
  parseInitiativeArchiveRequest,
} from './initiativeArchiveHttpContract'

function result(input?: {
  status?: CoreEngineResult['status']
  executionStatus?: CoreEngineResult['execution']['status']
  mutationCount?: number
  errors?: CoreEngineResult['errors']
}): CoreEngineResult {
  return {
    status: input?.status ?? 'success',
    action_log_id: 'action-log-id',
    result_json: null,
    error_json: null,
    assistant_text: '',
    gate: 'instant',
    data: [],
    anchors: {
      last_email_thread_id: null,
      last_task_id: null,
      last_run_id: null,
      last_entity_refs: [],
    },
    schema_version: 'test',
    schema_hash: 'test',
    execution: {
      status: input?.executionStatus ?? 'executed',
      mutation_count: input?.mutationCount ?? 1,
    },
    system_actions: [],
    links: [],
    errors: input?.errors ?? [],
    trace_id: 'trace-id',
  }
}

describe('initiative archive HTTP contract', () => {
  it.each([undefined, null, {}, { confirmed: false }])(
    'requires explicit confirmation for %j',
    (body) => {
      const result = parseInitiativeArchiveRequest(body)
      expect(result).toEqual({
        success: false,
        failure: {
          statusCode: 409,
          body: {
            error: {
              message: 'Explicit archive confirmation is required.',
              code: 'ARCHIVE_CONFIRMATION_REQUIRED',
            },
          },
        },
      })
    }
  )

  it('accepts a confirmed request with an exact expected version', () => {
    expect(
      parseInitiativeArchiveRequest({
        confirmed: true,
        expected_updated_at: '2026-07-21T12:00:00.000Z',
      })
    ).toEqual({
      success: true,
      data: {
        confirmed: true,
        expected_updated_at: '2026-07-21T12:00:00.000Z',
      },
    })
  })

  it.each([
    { mutationCount: 0, status: 'archived', archivedAt: new Date(), updatedOffset: 1 },
    { mutationCount: 1, status: 'active', archivedAt: new Date(), updatedOffset: 1 },
    { mutationCount: 1, status: 'archived', archivedAt: null, updatedOffset: 1 },
    { mutationCount: 1, status: 'archived', archivedAt: new Date(), updatedOffset: 0 },
  ])('rejects an unproven mutation %#', (candidate) => {
    const expectedUpdatedAt = new Date('2026-07-21T12:00:00.000Z')
    expect(
      isVerifiedArchiveMutation({
        result: result({ mutationCount: candidate.mutationCount }),
        expectedUpdatedAt,
        initiative: {
          status: candidate.status,
          archived_at: candidate.archivedAt,
          updated_at: new Date(expectedUpdatedAt.getTime() + candidate.updatedOffset),
        },
      })
    ).toBe(false)
  })

  it('accepts exactly one reread archived mutation at a newer version', () => {
    const expectedUpdatedAt = new Date('2026-07-21T12:00:00.000Z')
    expect(
      isVerifiedArchiveMutation({
        result: result(),
        expectedUpdatedAt,
        initiative: {
          status: 'archived',
          archived_at: new Date('2026-07-21T12:00:01.000Z'),
          updated_at: new Date('2026-07-21T12:00:01.000Z'),
        },
      })
    ).toBe(true)
  })

  it.each([
    { status: 'needs_input' as const, executionStatus: 'noop' as const, mutationCount: 0 },
    { status: 'queued' as const, executionStatus: 'queued' as const, mutationCount: 0 },
    { status: 'success' as const, executionStatus: 'noop' as const, mutationCount: 0 },
  ])('maps a non-executed Core result to conflict: %j', (candidate) => {
    expect(getInitiativeArchiveExecutionFailure(result(candidate))).toMatchObject({
      statusCode: 409,
      body: {
        error: { code: 'ARCHIVE_NOT_EXECUTED' },
        trace_id: 'trace-id',
      },
    })
  })

  it('accepts only one successful Core mutation', () => {
    expect(getInitiativeArchiveExecutionFailure(result())).toBeNull()
  })
})
