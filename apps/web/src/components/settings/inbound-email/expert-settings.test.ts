import { describe, expect, it } from 'vitest'

import {
  diffExpertValues,
  getExpertFieldDefinition,
  getExpertConfirmations,
  isUuid,
  rebaseExpertDraft,
  validateExpertDraft,
} from './expert-settings'

describe('Expert inbound-email settings helpers', () => {
  it('builds a patch only from changed server-declared editable fields', () => {
    expect(
      diffExpertValues(
        { enabled: true, preview_limit: 50, route_priority_threshold: 0.8 },
        { enabled: true, preview_limit: 75, route_priority_threshold: 0.5 },
        ['enabled', 'preview_limit']
      )
    ).toEqual({ preview_limit: 75 })
  })

  it('uses each stage contract for the preview limit bounds', () => {
    expect(getExpertFieldDefinition('intake', 'preview_limit')).toMatchObject({ max: 200 })
    expect(getExpertFieldDefinition('topic', 'preview_limit')).toMatchObject({ max: 200 })
    expect(getExpertFieldDefinition('rating', 'preview_limit')).toMatchObject({ max: 500 })
  })

  it('rebases dirty fields onto canonical state and identifies overlapping edits', () => {
    expect(
      rebaseExpertDraft({
        previousStored: { preview_limit: 50, enabled: true, embedding_model: 'old' },
        latestStored: { preview_limit: 60, enabled: false, embedding_model: 'old' },
        draft: { preview_limit: 75, enabled: true, embedding_model: 'new' },
        editableFields: ['preview_limit', 'enabled', 'embedding_model'],
      })
    ).toEqual({
      draft: { preview_limit: 75, enabled: false, embedding_model: 'new' },
      conflictingFields: ['preview_limit'],
    })
  })

  it('requires explicit confirmation for high-impact changes', () => {
    expect(
      getExpertConfirmations(
        'intake',
        { enabled: true, processing_lookback_days: 30, abandoned_lease_recovery_days: 60 },
        { enabled: false, processing_lookback_days: 0, abandoned_lease_recovery_days: 0 }
      )
    ).toEqual(['disableStage', 'unlimitedProcessingHistory', 'unlimitedLeaseRecovery'])

    expect(
      getExpertConfirmations(
        'topic',
        { enabled: true, embedding_model: 'old' },
        { embedding_model: 'new' }
      )
    ).toEqual(['embeddingIdentityChange'])
  })

  it('requires a UUID when one sent mailbox is selected', () => {
    const draft = {
      sent_reference_mailbox_mode: 'selected',
      sent_reference_mailbox_id: 'mailbox-name',
    }
    expect(validateExpertDraft('rating', draft)).toBe('selectedMailboxRequired')
    expect(isUuid('11111111-1111-4111-8111-111111111111')).toBe(true)
    expect(
      validateExpertDraft('rating', {
        ...draft,
        sent_reference_mailbox_id: '11111111-1111-4111-8111-111111111111',
      })
    ).toBeNull()
  })
})
