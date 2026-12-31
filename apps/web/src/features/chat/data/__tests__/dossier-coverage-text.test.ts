import { describe, expect, it } from 'vitest'
import { researchCoverageAudit, researchCoverageText } from '../dossier-coverage-text'

describe('known machine coverage compatibility', () => {
  const notice = 'Coverage is not complete; absence of a finding is not evidence of absence.'
  it('uses reported scope numbers without converting unknown counts into zero', () => {
    expect(researchCoverageText(notice, { completed: { count: 27 }, pending: { count: 1 }, blocked: { count: 2 } })).toContain('27 von 30')
    expect(researchCoverageText(notice, { completed: { count: null, scopes: [] }, pending: { count: 1 }, blocked: { count: 2 } })).toContain('nicht gemeldet')
    expect(researchCoverageText(notice, { completed: { count: null, scopes: [] } })).not.toContain('0 von')
  })
  it('does not translate English source prose or quotations', () => {
    expect(researchCoverageText('The contract starts in May.')).toBe('The contract starts in May.')
  })
  it('renders the identified old participant and mailbox boundaries in German, preserving missing totals', () => {
    expect(researchCoverageText('Some named participants have no explicit address; no incomplete participant filter was applied and all unresolved alternatives remain in scope.')).toContain('ungeklärte Varianten blieben im Suchumfang')
    expect(researchCoverageText("Only the acting user's own active mailboxes were read; other workspace members' mailboxes are outside this read.")).toContain('Postfachanzahl wurde nicht gemeldet')
  })
  it('does not accept inconsistent aggregate counts as a complete audit total', () => {
    expect(researchCoverageAudit({ messages_checked: 545, messages_with_indexed_participants: 542, messages_without_indexed_participants: 30 }, [])).toContain('keine vollständige Prüfzahl')
  })
})
