import { describe, expect, it } from 'vitest'

import {
  deriveSemanticSourceSelectorHash,
  normalizeSemanticSourceAdmissionOverrides,
  normalizeSemanticSourceSelector,
} from './SemanticSourceAdmissionContracts'

const selector = normalizeSemanticSourceSelector({
  sourceFamily: 'email_message',
  sourceObjectRefId: null,
  sourceAccountId: '11111111-1111-4111-8111-111111111111',
  externalContainerId: null,
  partyRole: 'any',
  partyMatchType: null,
  partyMatchValue: null,
  direction: 'inbound',
})

function overrides(historyStartAt: string | null, historyEndAt: string | null) {
  return normalizeSemanticSourceAdmissionOverrides({
    enabled: true,
    admissionAction: 'include',
    processingPolicy: 'remote_allowed',
    historyStartAt,
    historyEndAt,
    includeThreadContext: false,
    includeAttachments: false,
    attachmentMimeAllowlist: null,
    maxAttachmentBytes: null,
    priority: 0,
  })
}

describe('SemanticSourceAdmissionContracts', () => {
  it('canonicalizes equivalent offset and UTC history instants before equality and hashing', () => {
    const offset = overrides('2026-08-15T08:00:00.123456+02:00', '2026-08-15T10:00:00.987654+02:00')
    const utc = overrides('2026-08-15T06:00:00.123Z', '2026-08-15T08:00:00.987Z')

    expect(offset).toEqual(utc)
    expect(offset).toMatchObject({
      historyStartAt: '2026-08-15T06:00:00.123Z',
      historyEndAt: '2026-08-15T08:00:00.987Z',
    })
    expect(deriveSemanticSourceSelectorHash({ selector, overrides: offset })).toBe(
      deriveSemanticSourceSelectorHash({ selector, overrides: utc })
    )
  })

  it('preserves nullable unbounded history fields exactly', () => {
    expect(overrides(null, null)).toMatchObject({ historyStartAt: null, historyEndAt: null })
  })
})
