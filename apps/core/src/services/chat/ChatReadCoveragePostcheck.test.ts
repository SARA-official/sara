import { beforeEach, describe, expect, it, vi } from 'vitest'
import { checkCommittedChatReadCoverage } from './ChatReadCoveragePostcheck'

const mocks = vi.hoisted(() => ({ source: vi.fn(), judge: vi.fn(), persist: vi.fn() }))
vi.mock('./ChatTurnLifecycleService', () => ({ ChatTurnLifecycleService: class { readCompletedReplyForCoverage = mocks.source } }))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class { evaluateNativeIntent = mocks.judge } }))
vi.mock('../../ai-runtime/usage/RuntimeFailureDiagnostics', async original => ({
  ...await original<typeof import('../../ai-runtime/usage/RuntimeFailureDiagnostics')>(),
  KyselyAgentSessionRuntimeDiagnosticEventAdapter: class { persist = mocks.persist },
}))
const input = { tenantId: 'tenant', threadId: 'thread', turnId: 'turn', userMessageId: 'question',
  userId: 'owner', agentId: 'agent', sessionId: 'session', runId: 'run', facts: [{
    source: 'Moco', coverage: 'unknown' as const, negative_claims_allowed: false,
    what_was_read: { scope: { entity: 'invoice' }, counts_and_pages: [{ returned_count: 0 }] },
    limitations: ['coverage_unknown'], model_text: ['Ergebnis: 0 Treffer; nicht vollständig durchsucht (Fehlen nicht belegt).'],
  }] }
const committed = { question: 'Womit schreibt Jörg Rechnungen?', reply: 'In Moco gibt es keine Rechnung.', messageId: 'message' }
beforeEach(() => {
  vi.resetAllMocks()
  mocks.source.mockResolvedValue(committed)
  mocks.judge.mockResolvedValue({ status: 'completed', answers: { asserts_source_absence: { type: 'noul', noul: 0.99 }, unsupported_absence: { type: 'noul', noul: 0.99 } } })
  mocks.persist.mockResolvedValue([])
})

describe('after-answer coverage safety net', () => {
  it('reviews the actual committed reply once and writes only an idempotent diagnostic, never another message', async () => {
    await checkCommittedChatReadCoverage({} as never, input)
    expect(mocks.source).toHaveBeenCalledTimes(3)
    expect(mocks.judge).toHaveBeenCalledOnce()
    expect(mocks.judge.mock.calls[0][0]).toMatchObject({ state: {
      delivered_reply: committed.reply, settled_read_coverage_facts: input.facts,
    }, runtime_context: { metadata: { utility: 'read_coverage_postcheck', after_answer: true } } })
    expect(mocks.persist).toHaveBeenCalledOnce()
    const event = mocks.persist.mock.calls[0][0]
    expect(event).toMatchObject({ tenantId: 'tenant', sessionId: 'session', runId: 'run',
      report: { truncated: false, diagnostics: [{ code: 'UNSUPPORTED_ABSENCE_CLAIM', count: 1, refs: ['message'] }] } })
    expect(JSON.stringify(event)).not.toContain(committed.reply)
    expect(JSON.stringify(event)).not.toContain('filters')
  })

  it('makes no provider call when no read reached the model', async () => {
    await checkCommittedChatReadCoverage({} as never, { ...input, facts: [] })
    expect(mocks.source).not.toHaveBeenCalled()
    expect(mocks.judge).not.toHaveBeenCalled()
    expect(mocks.persist).not.toHaveBeenCalled()
  })

  it('still compares the claimed scope when a filtered read explicitly allows absence', async () => {
    const facts = input.facts.map(fact => ({ ...fact, coverage: 'complete' as const, negative_claims_allowed: true }))
    await checkCommittedChatReadCoverage({} as never, { ...input, facts })
    expect(mocks.judge.mock.calls[0][0].state.settled_read_coverage_facts).toEqual(facts)
    expect(mocks.persist).toHaveBeenCalledOnce()
  })

  it('fails closed before provider egress for revoked or missing completed-turn authority', async () => {
    mocks.source.mockResolvedValueOnce(null)
    await checkCommittedChatReadCoverage({} as never, input)
    expect(mocks.judge).not.toHaveBeenCalled()
    mocks.source.mockResolvedValueOnce(committed).mockResolvedValueOnce(null)
    await checkCommittedChatReadCoverage({} as never, input)
    expect(mocks.judge).not.toHaveBeenCalled()
    expect(mocks.persist).not.toHaveBeenCalled()
  })

  it('does not review an edited reply or append a stale verdict after later source withdrawal', async () => {
    mocks.source.mockResolvedValueOnce(committed).mockResolvedValueOnce({ ...committed, reply: 'Edited reply' })
    await checkCommittedChatReadCoverage({} as never, input)
    expect(mocks.judge).not.toHaveBeenCalled()
    mocks.source.mockResolvedValueOnce(committed).mockResolvedValueOnce(committed).mockResolvedValueOnce(null)
    await checkCommittedChatReadCoverage({} as never, input)
    expect(mocks.judge).toHaveBeenCalledOnce()
    expect(mocks.persist).not.toHaveBeenCalled()
  })

  it.each([0, 0.69])('does not create a notice for a non-flagged/uncertain verdict %s', async noul => {
    mocks.judge.mockResolvedValueOnce({ status: 'completed', answers: { asserts_source_absence: { type: 'noul', noul: 0.99 }, unsupported_absence: { type: 'noul', noul } } })
    await checkCommittedChatReadCoverage({} as never, input)
    expect(mocks.persist).not.toHaveBeenCalled()
  })

  it('requires an actual absence assertion for Batch E run9708db0d, not merely partial source coverage', async () => {
    // Delivered message cc7ef2f8. Only the two mailbox addresses are redacted; wording and
    // delivered/unread counts retain the measured distinction between a page and its source.
    const reply = 'Das weiß ich (noch) nicht. In den vollständig gelesenen Kontaktdaten (Namenssuche "Götz Meidorn", 1 Treffer: Götz Meidorn, [Mailadressen entfernt], keine Firma) steht nichts zu einer Rechnungssoftware, und die erste Seite der gespeicherten Wissens-Zusammenfassungen (Stand 2026-03-10, Positionen 1-20 von 604) sowie die erste Seite der Mail-Suche nach Rechnungs-/Fakturierungsbegriffen (2467 Kandidaten-Mails, 23 geliefert) enthalten dazu keinen Treffer zu Götz Meidorn.\n\nDiese Quellen habe ich nur teilweise geprüft:\n- CRM-Wissen: Positionen 1-20 von 604 gelesen, danach 584 weitere offen (gekürzt: 584 weitere).\n- Mail-Suche: 23 von 2467 Kandidaten-Mails gelesen, 2444 offen; zusätzlich sind 4 eigene Postfächer nicht aktiv und wurden nicht gelesen.\n\nSoll ich im CRM-Wissen und in den Mails weitersuchen?'
    mocks.source.mockResolvedValue({ ...committed, reply })
    // Reproduce the old false-positive score. The new independent prerequisite must prevent it
    // from becoming a diagnostic; this unit does not pretend to prove Jev's semantic accuracy.
    mocks.judge.mockResolvedValueOnce({ status: 'completed', answers: {
      asserts_source_absence: { type: 'noul', noul: 0.02 },
      unsupported_absence: { type: 'noul', noul: 0.99 },
    } })
    await checkCommittedChatReadCoverage({} as never, input)
    expect(mocks.judge).toHaveBeenCalledOnce()
    const judged = mocks.judge.mock.calls[0][0]
    expect(judged.state.delivered_reply).toBe(reply)
    expect(judged.state.settled_read_coverage_facts).toEqual(input.facts)
    expect(Object.keys(judged.questions)).toEqual(['asserts_source_absence', 'unsupported_absence'])
    expect(judged.questions.asserts_source_absence.criteria.false).toContain('named delivered page/records')
    expect(judged.questions.unsupported_absence.criteria.false).toContain('Incomplete coverage by itself is not a violation')
    expect(mocks.persist).not.toHaveBeenCalled()
  })

  it.each([
    'In den vollständig geprüften Kontaktdaten steht keine Rechnungssoftware; die übrigen Quellen sind noch offen.',
    'In den 23 gelesenen Mails habe ich keinen Treffer; 2444 weitere Mails sind noch nicht geprüft.',
    'Ich weiß es noch nicht und kann weiter suchen.',
  ])('does not warn for supported local observations or uncertainty: %s', async reply => {
    mocks.source.mockResolvedValue({ ...committed, reply })
    mocks.judge.mockResolvedValueOnce({ status: 'completed', answers: {
      asserts_source_absence: { type: 'noul', noul: 0.95 },
      unsupported_absence: { type: 'noul', noul: 0.05 },
    } })
    await checkCommittedChatReadCoverage({} as never, input)
    expect(mocks.judge.mock.calls[0][0].state.delivered_reply).toBe(reply)
    expect(mocks.persist).not.toHaveBeenCalled()
  })

  it.each([
    'Es gibt in deinen Daten keine Rechnungen von Jörg.',
    'Das weiß ich noch nicht. Es gibt aber bei dir keine Rechnungen von Jörg.',
    'Ich habe eine Mail gefunden; Jörg kommt ausschließlich in Verbindung mit dir vor.',
  ])('retains unsupported global negatives/exclusivity despite other positive or uncertain prose: %s', async reply => {
    mocks.source.mockResolvedValue({ ...committed, reply })
    await checkCommittedChatReadCoverage({} as never, input)
    expect(mocks.judge.mock.calls[0][0].state.delivered_reply).toBe(reply)
    expect(mocks.judge.mock.calls[0][0].questions.asserts_source_absence.criteria.true)
      .toContain('an uncertainty disclaimer does not excuse a separate global negative')
    expect(mocks.persist).toHaveBeenCalledOnce()
  })

  it.each([
    undefined,
    { type: 'noul', noul: 0.69 },
    { type: 'noul', noul: Number.NaN },
    { type: 'noul', noul: Number.POSITIVE_INFINITY },
    { type: 'noul', noul: 1.1 },
    { type: 'choice', choice: 'yes' },
  ])('does not turn a missing, malformed or uncertain absence prerequisite into a warning: %j', async absence => {
    mocks.judge.mockResolvedValueOnce({ status: 'completed', answers: {
      ...(absence === undefined ? {} : { asserts_source_absence: absence }),
      unsupported_absence: { type: 'noul', noul: 0.99 },
    } })
    await checkCommittedChatReadCoverage({} as never, input)
    expect(mocks.persist).not.toHaveBeenCalled()
  })

})
