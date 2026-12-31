import { describe, expect, it } from 'vitest'
import { controlledWriteCanaryLinkageFromRow } from './ControlledWriteCanaryAuditStore'

describe('controlledWriteCanaryLinkageFromRow', () => {
  it('requires one shared proposal-command-audit-action-log chain', () => {
    expect(
      controlledWriteCanaryLinkageFromRow(
        {
          proposal_id: 'proposal-1',
          command_id: 'command-1',
          command_action_log_id: 'action-1',
          audit_id: 'audit-1',
          audit_action_log_id: 'action-1',
          external_ref: 'agenda-1',
          action_log_id: 'action-1',
        },
        'proposal-1',
        'command-1'
      )
    ).toEqual({
      valid: true,
      proposal_id: 'proposal-1',
      command_id: 'command-1',
      audit_id: 'audit-1',
      action_log_id: 'action-1',
      external_ref: 'agenda-1',
    })
  })

  it('rejects a command and audit linked to different CoreEngine action logs', () => {
    expect(
      controlledWriteCanaryLinkageFromRow(
        {
          proposal_id: 'proposal-1',
          command_id: 'command-1',
          command_action_log_id: 'action-1',
          audit_id: 'audit-1',
          audit_action_log_id: 'action-2',
          external_ref: null,
          action_log_id: 'action-1',
        },
        'proposal-1',
        'command-1'
      ).valid
    ).toBe(false)
  })
})
