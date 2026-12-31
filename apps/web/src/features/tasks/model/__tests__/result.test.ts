import { describe, expect, it } from 'vitest'

import type { TaskResult, TaskResultValidation } from '@/lib/api/tasks'

import {
  countResultGaps,
  readTaskArtifactRefPayload,
  resultAuthorKey,
  resultStatusKey,
  selectTaskResult,
} from '../result'

function result(overrides: Partial<TaskResult> = {}): TaskResult {
  return {
    id: 'result-1',
    task_id: 'task-1',
    subtask_id: null,
    tenant_id: 'tenant-1',
    result_type: 'markdown',
    title: 'Supplier comparison',
    content: 'Three suppliers, one of them cheaper.',
    content_json: null,
    metadata_json: {},
    status: 'final',
    created_by_user_profile_id: null,
    created_by_agent_id: 'agent-1',
    agent_session_id: null,
    agent_session_run_id: null,
    agent_session_step_id: null,
    created_at: '2026-08-20T09:00:00.000Z',
    updated_at: '2026-08-20T09:00:00.000Z',
    ...overrides,
  }
}

function validation(overrides: Partial<TaskResultValidation> = {}): TaskResultValidation {
  return {
    task_id: 'task-1',
    result_id: 'result-1',
    protocol: {
      protocol: 'research',
      source: 'policy',
      reason: 'configured',
      confidence: 1,
      required_context_sources: [],
      recommended_completion_rule: 'final',
      recommended_next_tools: [],
    },
    result_status: 'final',
    result_type: 'markdown',
    artifact_ref_view: null,
    is_valid: false,
    can_finalize: false,
    missing_context_sources: [],
    missing_result_fields: [],
    missing_sections: [],
    reasons: [],
    warnings: [],
    recommended_next_tools: [],
    ...overrides,
  }
}

describe('the one result a drawer draws', () => {
  it('is nothing at all when the task produced nothing', () => {
    expect(selectTaskResult([])).toBeNull()
  })

  it('prefers a final result over a draft written later', () => {
    const chosen = selectTaskResult([
      result({ id: 'final', status: 'final', updated_at: '2026-08-20T09:00:00.000Z' }),
      result({ id: 'draft', status: 'draft', updated_at: '2026-08-25T09:00:00.000Z' }),
    ])

    expect(chosen?.id).toBe('final')
  })

  it('prefers a draft over a superseded one', () => {
    const chosen = selectTaskResult([
      result({ id: 'superseded', status: 'superseded' }),
      result({ id: 'draft', status: 'draft' }),
    ])

    expect(chosen?.id).toBe('draft')
  })

  it('takes the most recently updated of two equals', () => {
    const chosen = selectTaskResult([
      result({ id: 'older', updated_at: '2026-08-20T09:00:00.000Z' }),
      result({ id: 'newer', updated_at: '2026-08-24T09:00:00.000Z' }),
    ])

    expect(chosen?.id).toBe('newer')
  })
})

describe('what the card says about a result', () => {
  it('names the status through a closed map and draws none for an unknown one', () => {
    expect(resultStatusKey(result({ status: 'draft' }))).toBe('status.draft')
    expect(resultStatusKey(result({ status: 'final' }))).toBe('status.final')
    expect(resultStatusKey(result({ status: 'superseded' }))).toBe('status.superseded')
    expect(
      resultStatusKey(result({ status: 'retracted' as unknown as TaskResult['status'] }))
    ).toBeNull()
  })

  it('names the author by kind, because the store carries an id and no name', () => {
    expect(resultAuthorKey(result())).toBe('author.agent')
    expect(
      resultAuthorKey(
        result({ created_by_agent_id: null, created_by_user_profile_id: 'profile-1' })
      )
    ).toBe('author.user')
    expect(
      resultAuthorKey(result({ created_by_agent_id: null, created_by_user_profile_id: null }))
    ).toBe('author.unknown')
  })
})

describe('the gap count is the backend judgement, summed', () => {
  it('is zero when nothing was validated', () => {
    expect(countResultGaps(undefined)).toBe(0)
  })

  it('is zero when the backend found nothing missing', () => {
    expect(countResultGaps(validation())).toBe(0)
  })

  it('counts every kind of missing thing the backend named', () => {
    expect(
      countResultGaps(
        validation({
          missing_context_sources: ['calendar'],
          missing_result_fields: ['content', 'title'],
          missing_sections: ['summary'],
        })
      )
    ).toBe(4)
  })
})

describe('the artifact bridge payload is read from the persisted result', () => {
  // S1 public-id alphabet: art_ + 22 Zeichen ohne i, l, o, 0, 1, 9.
  const ARTIFACT_REF = 'art_abcdefghjkmnpqrstuvwxy'
  const REVISION_REF = '20000000-0000-4000-8000-000000000001'

  function artifactResult(contentJson: Record<string, unknown> | null): TaskResult {
    return result({ result_type: 'artifact_ref', content: null, content_json: contentJson })
  }

  function completeRef(): Record<string, unknown> {
    return {
      schema: 'task-artifact-ref.v1',
      artifact_ref: ARTIFACT_REF,
      revision_ref: REVISION_REF,
      required_outputs: ['svg'],
    }
  }

  it('reads a complete v1 reference with its extra fields ignored', () => {
    expect(readTaskArtifactRefPayload(artifactResult(completeRef()))).toEqual({
      artifact_ref: ARTIFACT_REF,
      revision_ref: REVISION_REF,
    })
    expect(
      readTaskArtifactRefPayload(artifactResult({ ...completeRef(), extra: 'ignored' }))
    ).not.toBeNull()
  })

  it('is null for every other result_type', () => {
    expect(readTaskArtifactRefPayload(result())).toBeNull()
  })

  it('refuses references this build could not address — never a guessed card', () => {
    const rows: Array<Record<string, unknown> | null> = [
      null,
      { ...completeRef(), schema: 'task-artifact-ref.v0' },
      { ...completeRef(), artifact_ref: 'artifact_abcdefghjkmnpqrstuvwxyz23' },
      // A rev_-prefixed revision is the pre-correction shape: identity contract 2026-09-28 pins
      // revision_ref to the uuid primary key, so the pane must refuse the prefixed form.
      { ...completeRef(), revision_ref: 'rev_abcdefghjkmnpqrstuvwxyz23456' },
      { ...completeRef(), artifact_ref: 'art_abcdefghijklo2345678901234' },
      { ...completeRef(), artifact_ref: undefined },
      { ...completeRef(), revision_ref: 'not-a-uuid' },
      { schema: 'task-artifact-ref.v1' },
    ]
    for (const contentJson of rows) {
      expect(readTaskArtifactRefPayload(artifactResult(contentJson))).toBeNull()
    }
  })

  it('refuses non-object content_json without throwing', () => {
    expect(
      readTaskArtifactRefPayload(
        result({ result_type: 'artifact_ref', content_json: [1, 2] as unknown as Record<string, unknown> })
      )
    ).toBeNull()
  })
})
