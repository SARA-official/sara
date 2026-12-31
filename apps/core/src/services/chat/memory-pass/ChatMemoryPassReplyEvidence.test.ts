import { describe, expect, it } from 'vitest'
import { bindMemoryPassReply, resultNoteRef, type MemoryPassReplyEvidence } from './ChatMemoryPassReplyEvidence'

const source = { tenantId: 'tenant', requestedByUserId: 'user', threadId: 'thread', sessionId: 'session',
  turnId: 'turn', sourceRunId: 'run', userMessageId: 'request', replyMessageId: 'reply' }
const evidence: MemoryPassReplyEvidence = { source, withheld: { steps: new Set(), replies: new Set() }, sources: [
  { type: 'chat_message', id: 'reply', ref: 'a0', role: 'assistant', senderClass: 'self',
    text: 'First finding. Another finding.', programDerived: ['p1'] },
  { type: 'agent_session_step', id: 'step', ref: 'p1', role: 'tool', text: 'Result',
    program: { replyId: 'reply', sourceRefs: [], reads: [] } },
  { type: 'chat_message', id: 'request', ref: 'g0', role: 'agent', senderClass: 'owner_delegate', text: 'Question?' },
] }
const note = { ref: 'ra0', kind: 'chat_note', subject: { type: 'chat_thread' }, scope: 'thread', relation: 'new',
  wording: 'inferred', derivation: 'sara_note', language: 'en', value: 'Both findings',
  sources: ['First finding.', 'Another finding.'].map(quote => ({ ref: 'a0', role: 'context', quote })) }
const fact = { ...note, ref: 'f1', kind: 'fact', value: 'First finding.', derivation: 'sara_research',
  sources: [{ ref: 'a0', role: 'statement', quote: 'First finding.' }] }

describe('program-backed memory proposals', () => {
  it('maps an exact assistant quote across one Markdown bold span back to its raw source', () => {
    const formatted = { ...evidence, sources: evidence.sources.map(item => item.ref === 'a0'
      ? { ...item, text: 'Before **the exact words** after.', programDerived: undefined } : item) }
    const proposal = { ...note, ref: '@result', value: 'A result',
      sources: [{ ref: 'a0', role: 'context', quote: 'Before the exact words after.' }] }
    const bound = bindMemoryPassReply(proposal, formatted) as typeof proposal
    expect(bound).toBe(proposal)
    expect(resultNoteRef(proposal as never, formatted)).toEqual({ ref: 'ra0', quote: 'Before **the exact words** after.' })
  })
  it('restores a single omitted closing marker when a quote begins inside bold and continues after it', () => {
    const formatted = { ...evidence, sources: evidence.sources.map(item => item.ref === 'a0'
      ? { ...item, text: 'Before **focal phrase** after.', programDerived: undefined } : item) }
    const proposal = { ...note, ref: '@result', value: 'A result',
      sources: [{ ref: 'a0', role: 'context', quote: 'focal phrase after.' }] }
    expect(resultNoteRef(proposal as never, formatted)).toEqual({ ref: 'ra0', quote: 'focal phrase** after.' })
  })
  it('does not use Markdown recovery when the answer carries program-derived evidence', () => {
    const formatted = { ...evidence, sources: evidence.sources.map(item => item.ref === 'a0'
      ? { ...item, text: 'Before **the exact words** after.', programDerived: ['p1'] } : item) }
    const proposal = { ...note, ref: '@result', value: 'A result',
      sources: [{ ref: 'a0', role: 'context', quote: 'Before the exact words after.' }] }
    expect(resultNoteRef(proposal as never, formatted)).toEqual({ reason: 'quote_not_in_source' })
  })
  it('limits Markdown recovery to a self-authored ordinary answer, not special passes or delegated answers', () => {
    const formatted = { ...evidence, sources: evidence.sources.map(item => item.ref === 'a0'
      ? { ...item, text: 'Before **the exact words** after.', programDerived: undefined } : item) }
    const proposal = { ...note, ref: '@result', value: 'A result',
      sources: [{ ref: 'a0', role: 'context', quote: 'Before the exact words after.' }] }
    const contexts = [
      { ...formatted, sources: formatted.sources.map(item => item.ref === 'a0' ? { ...item, senderClass: 'owner_delegate' } : item) },
      ...(['splitHistorical', 'compactionId', 'backgroundCheckpointId', 'ownerFeedbackNoReply', 'ruleRepair'] as const)
        .map(flag => ({ ...formatted, source: { ...formatted.source, [flag]: true } })),
    ]
    for (const context of contexts)
      expect(resultNoteRef(proposal as never, context as never)).toEqual({ reason: 'quote_not_in_source' })
  })
  it('does not repair changed words or normalize a sender quote across Markdown', () => {
    const formatted = { ...evidence, sources: evidence.sources.map(item => item.ref === 'a0'
      ? { ...item, text: 'Before **the exact words** after.' }
      : item.ref === 'g0' ? { ...item, text: 'Owner said **keep this**.' } : item) }
    const changed = { ...note, ref: '@result', value: 'A result',
      sources: [{ ref: 'a0', role: 'context', quote: 'Before the changed words after.' }] }
    expect(bindMemoryPassReply(changed, formatted)).toBe(changed)
    const owner = { ...note, ref: '@result', value: 'A result',
      sources: [{ ref: 'g0', role: 'context', quote: 'Owner said keep this.' }] }
    expect(bindMemoryPassReply(owner, formatted)).toBe(owner)
    expect(resultNoteRef(owner as never, formatted)).toEqual({ reason: 'quote_not_in_source' })
  })
  it('does not choose between repeated rendered spans or Markdown-looking code', () => {
    const formatted = { ...evidence, sources: evidence.sources.map(item => item.ref === 'a0'
      ? { ...item, text: 'Before **same words** after / Before **same words** after', programDerived: undefined } : item) }
    const proposal = { ...note, ref: '@result', value: 'A result',
      sources: [{ ref: 'a0', role: 'context', quote: 'Before same words after' }] }
    expect(resultNoteRef(proposal as never, formatted)).toEqual({ reason: 'quote_not_in_source' })
    const code = { ...formatted, sources: formatted.sources.map(item => item.ref === 'a0'
      ? { ...item, text: 'literal `**same words**` after.' } : item) }
    const codeProposal = { ...proposal, sources: [{ ref: 'a0', role: 'context', quote: 'literal same words after.' }] }
    expect(resultNoteRef(codeProposal as never, code)).toEqual({ reason: 'quote_not_in_source' })
  })
  it('handles code spans outside the exact bold quotation span', () => {
    const formatted = { ...evidence, sources: evidence.sources.map(item => item.ref === 'a0'
      ? { ...item, text: 'Before `code` **focal phrase** after.', programDerived: undefined } : item) }
    const proposal = { ...note, ref: '@result', value: 'A result',
      sources: [{ ref: 'a0', role: 'context', quote: 'focal phrase after.' }] }
    expect(resultNoteRef(proposal as never, formatted)).toEqual({
      ref: 'ra0', quote: 'focal phrase** after.',
    })
  })
  it('allows an unmatched inline backtick outside the exact quote', () => {
    const formatted = { ...evidence, sources: evidence.sources.map(item => item.ref === 'a0'
      ? { ...item, text: 'Before `unclosed **focal phrase** after.', programDerived: undefined } : item) }
    const proposal = { ...note, ref: '@result', value: 'A result',
      sources: [{ ref: 'a0', role: 'context', quote: 'focal phrase after.' }] }
    expect(resultNoteRef(proposal as never, formatted)).toEqual({
      ref: 'ra0', quote: 'focal phrase** after.',
    })
  })
  it('does not interpret bold markers inside tilde fenced code as formatting', () => {
    const formatted = { ...evidence, sources: evidence.sources.map(item => item.ref === 'a0'
      ? { ...item, text: '~~~md\n**literal**\n~~~\nAfter text', programDerived: undefined } : item) }
    const proposal = { ...note, ref: '@result', value: 'A result',
      sources: [{ ref: 'a0', role: 'context', quote: 'literal After text' }] }
    expect(resultNoteRef(proposal as never, formatted)).toEqual({ reason: 'quote_not_in_source' })
  })
  it('accepts a bold span across a line break', () => {
    const formatted = { ...evidence, sources: evidence.sources.map(item => item.ref === 'a0'
      ? { ...item, text: 'Before **first line\nsecond line** after.', programDerived: undefined } : item) }
    const proposal = { ...note, ref: '@result', value: 'A result',
      sources: [{ ref: 'a0', role: 'context', quote: 'first line\nsecond line after.' }] }
    expect(resultNoteRef(proposal as never, formatted)).toEqual({
      ref: 'ra0', quote: 'first line\nsecond line** after.',
    })
  })
  it('does not treat a blank paragraph inside delimiters as a bold span', () => {
    const formatted = { ...evidence, sources: evidence.sources.map(item => item.ref === 'a0'
      ? { ...item, text: 'Before **first line\n\nsecond line** after.', programDerived: undefined } : item) }
    const proposal = { ...note, ref: '@result', value: 'A result',
      sources: [{ ref: 'a0', role: 'context', quote: 'first line\n\nsecond line after.' }] }
    expect(resultNoteRef(proposal as never, formatted)).toEqual({ reason: 'quote_not_in_source' })
  })
  it('does not mistake spaced arithmetic or invalid whitespace delimiters for bold', () => {
    for (const [text, quote] of [['before ** Text ** after', 'before Text after'], ['2 ** 3 ** 4', '2 3 4']] as const) {
      const formatted = { ...evidence, sources: evidence.sources.map(item => item.ref === 'a0'
        ? { ...item, text, programDerived: undefined } : item) }
      const proposal = { ...note, ref: '@result', value: 'A result',
        sources: [{ ref: 'a0', role: 'context', quote }] }
      expect(resultNoteRef(proposal as never, formatted)).toEqual({ reason: 'quote_not_in_source' })
    }
  })
  it('keeps one locator for the same current full reply, without mutating the provider arguments', () => {
    expect(bindMemoryPassReply(note, evidence)).toEqual({ ...note, sources: [note.sources[0]] })
    expect(note.sources).toHaveLength(2)
  })
  it('only adapts the schema subject for a delegate research conclusion bound to this thread', () => {
    expect(bindMemoryPassReply(fact, evidence)).toEqual({ ...fact, subject: { type: 'workspace' } })
    for (const sources of [evidence.sources.slice(0, 2), [...evidence.sources, { ...evidence.sources[2]!, ref: 'u0' }]])
      expect(bindMemoryPassReply(fact, { ...evidence, sources })).toBe(fact)
  })
  it('keeps SARA’s own assessment as a thread note when a host page was misrepresented', () => {
    const reads = [{ host: { status: 'served', shape: 'invalid_result_shape' } }]
    const sources = evidence.sources.map(item => item.program ? { ...item, program: { ...item.program, reads } } : item)
    const raw = { ...fact, subject: { type: 'workspace' }, scope: undefined }
    expect(bindMemoryPassReply(raw, { ...evidence, sources })).toMatchObject({
      kind: 'chat_note', derivation: 'sara_note', scope: 'thread', subject: { type: 'chat_thread' },
      sources: [{ ref: 'a0', role: 'context', quote: 'First finding.' }],
    })
    for (const change of [{ scope: 'user' }, { relation: 'updates', target: 'm1' },
      { sources: [{ ref: 'a0', role: 'statement', quote: 'not in this reply' }] }, { instruction: { ref: 'g0' } }]) {
      const other = { ...raw, ...change }
      expect(bindMemoryPassReply(other, { ...evidence, sources })).toBe(other)
    }
  })
  it('does not collapse a missing, mixed, nonliteral or mismatched context anchor', () => {
    for (const change of [{ ref: 'a1' }, { role: 'statement' }, { quote: 'not here' }, { quote: ' ' }]) {
      const bad = { ...note, sources: [note.sources[0], { ...note.sources[1], ...change }] }
      expect(bindMemoryPassReply(bad, evidence)).toBe(bad)
    }
  })
  it('refuses withheld, ambiguous or stale source bindings', () => {
    const cases: MemoryPassReplyEvidence[] = [
      { ...evidence, source: { ...source, replyMessageId: 'other' } },
      { ...evidence, sources: [...evidence.sources, evidence.sources[1]!] },
      { ...evidence, sources: evidence.sources.slice(0, 1) },
      { ...evidence, withheld: { ...evidence.withheld, replies: new Set(['reply']) } },
      { ...evidence, withheld: { ...evidence.withheld, steps: new Set(['step']) } },
    ]
    for (const context of cases) for (const proposal of [note, fact])
      expect(bindMemoryPassReply(proposal, context)).toBe(proposal)
  })
  it('never promotes an assessment or delegate question, widens scope, or redirects an update', () => {
    for (const change of [{ sources: [{ ref: 'e1', role: 'statement', quote: 'mail assessment' }] },
      { kind: 'user_asked', derivation: 'owner_statement' }, { scope: 'user' }, { relation: 'updates', target: 'm1' },
      { contains_credential: true }, { instruction: { ref: 'g0' } }]) {
      const proposal = { ...fact, ...change }
      expect(bindMemoryPassReply(proposal, evidence)).toBe(proposal)
    }
  })
})
