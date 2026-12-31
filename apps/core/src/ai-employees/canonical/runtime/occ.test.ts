import { describe, expect, it } from 'vitest'
import {
  shouldInjectExpectedResultUpdatedAt,
  shouldInjectExpectedSubtaskUpdatedAt,
  shouldInjectExpectedTaskUpdatedAt,
  shouldInjectTaskStatusBatchOcc,
} from './occ'
import { isMutatingTool } from './loopToolSupport'

describe('Canonical agent runtime hidden OCC injection policy', () => {
  it('injects task OCC only for tools whose schemas accept hidden task OCC fields', () => {
    expect(shouldInjectTaskStatusBatchOcc('task_status_move')).toBe(true)
    expect(shouldInjectExpectedTaskUpdatedAt('task_subtask_create')).toBe(true)
    expect(shouldInjectExpectedTaskUpdatedAt('task_comment_create')).toBe(true)
    expect(shouldInjectExpectedTaskUpdatedAt('task_result_finalize')).toBe(true)
    expect(shouldInjectExpectedTaskUpdatedAt('person_question_ask')).toBe(true)

    expect(shouldInjectExpectedTaskUpdatedAt('task_lookup_one')).toBe(false)
    expect(shouldInjectExpectedTaskUpdatedAt('calendar_event_lookup_many')).toBe(false)
    expect(shouldInjectExpectedTaskUpdatedAt('document_text_read')).toBe(false)
  })

  it('injects nested OCC only for mutating subtask and result tools', () => {
    expect(shouldInjectExpectedSubtaskUpdatedAt('task_subtask_update')).toBe(true)
    expect(shouldInjectExpectedSubtaskUpdatedAt('task_subtask_complete')).toBe(true)
    expect(shouldInjectExpectedSubtaskUpdatedAt('task_subtask_create')).toBe(false)
    expect(shouldInjectExpectedSubtaskUpdatedAt('task_lookup_one')).toBe(false)

    expect(shouldInjectExpectedResultUpdatedAt('task_result_update')).toBe(true)
    expect(shouldInjectExpectedResultUpdatedAt('task_result_finalize')).toBe(true)
    expect(shouldInjectExpectedResultUpdatedAt('task_result_create')).toBe(false)
    expect(shouldInjectExpectedResultUpdatedAt('task_lookup_one')).toBe(false)
  })
})

describe('Canonical agent mutation classification', () => {
  it('classifies Company writes as side effects but keeps Company lookup read-only', () => {
    expect(isMutatingTool('company_create')).toBe(true)
    expect(isMutatingTool('company_update')).toBe(true)
    expect(isMutatingTool('company_restore')).toBe(true)
    expect(isMutatingTool('company_lookup_one')).toBe(false)
    expect(isMutatingTool('company_acceptance_list')).toBe(false)
    expect(isMutatingTool('company_acceptance_decide')).toBe(true)
    expect(isMutatingTool('company_acceptance_revoke_decision')).toBe(true)
    expect(isMutatingTool('company_acceptance_add_evidence')).toBe(true)
    expect(isMutatingTool('company_acceptance_revoke_evidence')).toBe(true)
  })
})

/*
 * PPW-101 regression (advisor 15:41Z): an in-flight historical call still gets its OCC
 * enrichment and its mutating classification — the compatibility boundary
 * (tools/legacy-tool-names.ts) runs BEFORE these checks; audit rows keep the old name.
 */
// PPW-101-SED-EXEMPT begin (legacy vocabulary on purpose)
describe('PPW-101-T02 legacy task-result names keep OCC and mutation semantics', () => {
  it.each([
    ['workspace_artifact_create', true, false],
    ['workspace_artifact_update', true, true],
    ['workspace_artifact_finalize', true, true],
  ] as const)(
    'stamps %s with task=%s result=%s exactly like the renamed tool',
    (legacy, taskStamp, resultStamp) => {
      expect(shouldInjectExpectedTaskUpdatedAt(legacy)).toBe(taskStamp)
      expect(shouldInjectExpectedResultUpdatedAt(legacy)).toBe(resultStamp)
      expect(shouldInjectTaskStatusBatchOcc(legacy)).toBe(false)
    }
  )

  it('classifies the legacy names as mutating, like their renamed successors', () => {
    expect(isMutatingTool('workspace_artifact_create')).toBe(true)
    expect(isMutatingTool('workspace_artifact_update')).toBe(true)
    expect(isMutatingTool('workspace_artifact_finalize')).toBe(true)
    expect(isMutatingTool('task_result_create')).toBe(true)
  })
})
// PPW-101-SED-EXEMPT end

describe('owner-requested Chat writes retain mutation semantics', () => {
  it.each([
    'initiative_create',
    'board_create',
    'board_field_create',
    'board_field_update',
    'board_field_archive',
    'board_field_options_replace',
    'task_update',
    'task_delete',
    'crm_contact_create',
    'crm_contact_update',
    'crm_contact_trash',
    'crm_contact_merge',
    'calendar_event_create',
    'calendar_event_update',
    'calendar_event_cancel',
  ])('classifies %s as mutating', (toolName) => {
    expect(isMutatingTool(toolName)).toBe(true)
  })

  it.each(['crm_contact_lookup_one', 'calendar_event_lookup_one', 'company_lookup_one'])(
    'keeps %s read-only',
    (toolName) => {
      expect(isMutatingTool(toolName)).toBe(false)
    }
  )
})
