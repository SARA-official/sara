import { MAIL_ANSWER } from './mailCoverage'
import { expect, it } from 'vitest'
import { programEvidence } from './programEvidence'

const item = { title: 'Search fix', value: 'A line\n## This is data', qualification: 'Disputed',
  observed_at: '2026-03-01T10:00:00+01:00', recorded_at: '2026-03-01T11:00:00+01:00' }
const page = { items: [item], complete: false, coverage: { shown: 1, has_more: true, absence_proven: false },
  total: null, nextCursor: 'private-token', source: { titles: [item.title], limitations: ['missing coverage'] } }

it('retains the evidence and gaps, keeps the cursor private and leaves custom programs alone', () => {
  const view = programEvidence(page)
  for (const text of ['Search fix', '> A line\n> ## This is data', 'Disputed', 'missing coverage',
    'Partial coverage', 'Total matching facts unknown', 'source date', 'nextCursor="previous"', item.observed_at, item.recorded_at]) expect(view).toContain(text)
  expect(view).not.toContain('private-token')
  expect(programEvidence({ ...page, custom: 'required' })).toBeUndefined()
  expect(programEvidence({ ...page, items: [{ ...item, join: true }] })).toBeUndefined()
  expect(programEvidence({ ...page, source: { titles: ['different'], limitations: [] } })).toBeUndefined()
})

const ref = 'email_message:00000000-0000-4000-8000-000000000001'
const mail = { ref, from_name: 'Alex', subject: 'Trip', received_at: item.observed_at }
const body = { ...mail, body_preview: 'Hello', body_total_chars: 5, body_chars: 5, has_more_body: false,
  body_truncated: false, attachments: [], speaker_text: 'Alex said Hello', view_hash: 'secret' }
const detail = { coverage: { complete_for_request: true, has_more: false }, limitations: ['body limitation'], continuation: {} }
const latest = { ...page, local_time_zone: 'Europe/Vienna', limitations: ['mailbox missing'],
  source: { refs: [ref], limitations: ['mailbox missing'] },
  read_adapter_meta: { query_shape: 'email.sender_recency', answerability: { resolution: { outcome: 'unambiguous' } } },
  items: [{ ...mail, latest_message_detail: { records: [body], read_adapter_meta: detail } }] }

it('keeps the original and separate metadata coverage without releasing the mail address key', () => {
  const shown = JSON.stringify(programEvidence(latest))
  for (const text of ['Hello', 'Trip', 'Alex', 'body limitation', 'mailbox missing', 'olderMessages', 'whether anyone replied', '"complete":false'])
    expect(shown).toContain(text)
  for (const key of [ref, 'private-token', 'secret']) expect(shown).not.toContain(key)
  expect(latest.items[0].latest_message_detail.records[0]).toEqual(body)
})

it('preserves the full read contract on incomplete, ambiguous or mismatched content', () => {
  for (const patch of [{ ref: 'different' }, { body_preview: '…' }, { body_chars: undefined, body_total_chars: undefined }, { body_truncated: true }, { has_more_body: true }, { attachments: [{}] }]) {
    expect(programEvidence({ ...latest, items: [{ ...mail, latest_message_detail: {
      records: [{ ...body, ...patch }], read_adapter_meta: detail } }] })).toBeUndefined()
  }
  expect(programEvidence({ ...latest, items: [...latest.items, ...latest.items] })).toBeUndefined()
  expect(programEvidence({ ...latest, read_adapter_meta: {} })).toBeUndefined()
})

const cursor = 'pg_' + 'a'.repeat(32)
const hostRead = { operation: 'knowledge.search', complete: false, nextCursor: cursor, resumeCursor: null,
  reason: 'time_limit', rows: 0, workspaceScope: { entity: 'knowledge', selectors: {
    domain: 'knowledge', read_mode: 'search', question: 'Latest changes?', category: 'dev', answer_contract: 'list',
  } } }
const limits = [
  'Elapsed read time is 15.016 s. The read continues on the server. Call the same read with page next to receive its result; until then coverage is unknown and nothing is established as absent.',
  'If you reply with this read still open, tell the user in their language that they can say “continue” to resume this read. Name the read and what remains unchecked.',
  "This read cannot establish the requested answer: the executed shape 'knowledge.deadline_unserved' has no declared answerability properties, so what it covers is unknown. Do not state an answer from it.",
  'No authorized result page completed before the deadline; the matching population is unknown.',
]
const gap = { status: 'unknown', has_more: true, returned_count: 0, examined_count: 0, negative_claims_allowed: false }
const deadline = {
  status: 'partial', reason: 'time_limit', complete: false, completeness: 'partial', items: [], total: null, nextCursor: cursor,
  coverage: { ...gap, completeness: 'unknown', absence_proven: false }, limitations: limits,
  source: { refs: [], limitations: limits, reason: 'time_limit' },
  warnings: limits.map(message => ({ code: 'PARTIAL_RESULT', message })),
  read_adapter_meta: { source_refs: [], limitations: limits, query_shape: 'knowledge.deadline_unserved',
    coverage: { ...gap, complete_for_request: false, predicate_exhausted: false },
    answerability: { answerability: 'INSUFFICIENT', reason_code: 'read_deadline_exceeded', directive: limits[0] },
    continuation: { supported: true },
    read_outcome: { status: 'deadline', retryable: true, timeout_ms: 15000, elapsed_ms: 15016 } },
}

it('projects only the host-bound first search deadline with the SDK continuation and disclosure rule', () => {
  const view = programEvidence(deadline, [hostRead])
  for (const text of ['15016 ms', '15000 ms', '0 records delivered', 'Coverage and total unknown',
    'cannot prove absence', 'sara.knowledge.search', 'nextCursor="previous"', 'what remains unchecked', 'continue'])
    expect(view).toContain(text)
  for (const key of [cursor, 'page next', 'deadline_unserved']) expect(view).not.toContain(key)
  expect(deadline.source.limitations).toEqual(limits)
})

it('preserves ambiguous, consumed, mismatched and custom program data', () => {
  for (const reads of [undefined, [], [{ ...hostRead, operation: 'knowledge.changes' }],
    [{ ...hostRead, rows: 1 }], [hostRead, { ...hostRead, nextCursor: 'another' }],
    [hostRead, { resumeCursor: cursor }]])
    expect(programEvidence(deadline, reads)).toBeUndefined()
  for (const patch of [{ items: [item] }, { nextCursor: null }, { custom: true },
    { source: { ...deadline.source, refs: ['source'] } }, { warnings: [...deadline.warnings, { message: 'Keep me' }] },
    { coverage: { ...deadline.coverage, examined_count: 8 } },
    { read_adapter_meta: { ...deadline.read_adapter_meta, read_outcome: { ...deadline.read_adapter_meta.read_outcome, state: 'restarted' } } }])
    expect(programEvidence({ ...deadline, ...patch }, [hostRead])).toBeUndefined()
})

it('resumes a timed out workspace knowledge read through its original SDK operation', () => {
  const request = { ...hostRead, operation: 'workspace_read' }
  const view = programEvidence(deadline, [request])
  expect(view).toContain('sara.workspace_read')
  expect(view).toContain('nextCursor="previous"')
  expect(view).toContain('Coverage and total unknown')
  expect(view).not.toContain('sara.knowledge.search')
  expect(view).not.toContain('page next')
  expect(view).not.toContain(cursor)
  const selectors = { ...hostRead.workspaceScope.selectors, domain: 'chat' }
  expect(programEvidence(deadline, [{ ...request, workspaceScope: { entity: 'knowledge', selectors } }])).toBeUndefined()
  expect(programEvidence(deadline, [request, { ...request, nextCursor: 'another' }])).toBeUndefined()
})

it('retains failed status and bound continuation on a second deadline, without accepting unrelated errors', async () => {
  const { returnedEvidence } = await import('./returnedEvidence')
  const resumed = { ...hostRead, call: 1, operation: 'workspace_read', resumeCursor: 'previous' }
  const receipt = { operation: 'code.run', reads: [resumed], error_code: 'incomplete_read',
    message: 'The program failed or its reads did not supply usable evidence. Inspect individual errors. Do not treat unavailable sources as empty.',
    result: { result: deadline, incomplete: true, reasons: ['incomplete_read'] }, delivery_coverage: { complete_for_request: false } }
  const calls = [{ call: 1, label: null }]
  const view = returnedEvidence(receipt, calls)
  expect(view).toContain('Program failed')
  expect(view).toContain('0 returned data')
  expect(view).toContain('sara.workspace_read')
  expect(view).toContain('nextCursor="previous"')
  expect(view).not.toContain(cursor)
  expect(returnedEvidence(receipt, null)).toBeUndefined()
  expect(returnedEvidence({ ...receipt, error_code: 'code_run_failed' }, calls)).toBeUndefined()
  expect(returnedEvidence({ ...receipt, reads: [{ ...resumed, workspaceScope: undefined }] }, calls)).toBeUndefined()
})

it('describes a second timeout only for the retained, unconsumed search', () => {
  const outcome = { ...deadline.read_adapter_meta.read_outcome, state: 'still_running',
    waited_ms: 1000, elapsed_ms: 16016, cursor_consumed: false,
    records_delivered_this_page: 0, directive: limits[0] }
  const project = (patch: Record<string, unknown>) => programEvidence({ ...deadline,
    read_adapter_meta: { ...deadline.read_adapter_meta, read_outcome: { ...outcome, ...patch } } }, [hostRead])
  expect(project({})).toContain('nextCursor="previous"')
  expect(project({ timeout_ms: 1000, waited_ms: 1001, elapsed_ms: 43504 }))
    .toContain('Still running on the server. This wait 1001 ms (budget 1000 ms). Total since the original read began 43504 ms. The cursor was not consumed.')
  for (const patch of [{ cursor_consumed: true }, { records_delivered_this_page: 1 },
    { directive: 'different' }, { waited_ms: -1 }]) expect(project(patch)).toBeUndefined()
})

it('retains the user zone for an original and keeps an unmeasured backlog notice', async () => {
  const { directMailMarkdown, latestMailMarkdown } = await import('./mailMarkdown')
  const sdkText = (value: Record<string, unknown>, cite?: Parameters<typeof latestMailMarkdown>[2]) => latestMailMarkdown(value, { headers: false, resumed: false, direct: false }, cite)
  const note = 'The mail search index has a backlog: 175 open jobs; oldest queued at 2026-12-17T00:21:05.001Z. Measured at 2026-12-24T09:36:56Z; progress may be reused for 30 seconds.'
  const records = [{ ...mail, latest_message_detail: {
    records: [{ ...body, speaker_source_coverage: { complete: true }, to_addrs: [], payment_facts: [], mail_labels: [], source_links: [] }],
    read_adapter_meta: detail,
  } }]
  const current = { ...latest, items: records, warnings: [], coverage: { examined_count: 178, omitted_count: 177 },
    read_adapter_meta: { ...latest.read_adapter_meta, source_refs: [ref], limitations: [note] },
    provenance: { source_refs: [ref] }, freshness: { fetched_at: '2026-12-24T09:37:01Z' },
    limitations: [note], source: { ...latest.source, limitations: [note] } }
  for (const text of [sdkText(current), directMailMarkdown({ ...current, records }, { view: 'original' })]) {
    expect(text).toContain('175 open jobs; oldest queued at 2026-12-17 01:21:05 Vienna')
    expect(text).toContain('read Thursday 2026-12-24 10:37 Vienna')
    expect(text).toContain('Hello')
  }
})

const windowRange = { from: '2026-12-15T00:00:00+01:00', to: '2026-12-24T09:49:57.220Z' }
const changesSelectors = { domain: 'current_state', read_mode: 'changes_digest', answer_contract: 'list',
  date_range: windowRange, stores: ['development'] }
const digestRead = { ...hostRead, call: 2, operation: 'knowledge.changes',
  workspaceScope: { entity: 'current_state', selectors: changesSelectors } }
const digest = JSON.parse(JSON.stringify(deadline).replaceAll('knowledge.deadline_unserved', 'current_state.deadline_unserved'))
digest.read_adapter_meta.answerability.executed_shape = 'current_state.deadline_unserved'

it.each(['knowledge.changes', 'workspace_read'])('keeps verified neighbours when %s times out', async operation => {
  const { returnedEvidence } = await import('./returnedEvidence')
  const good = { ...hostRead, call: 1, rows: 1, reason: null, nextCursor: page.nextCursor }
  const receipt = { operation: 'code.run', reads: [{ ...digestRead, operation }, good],
    result: { result: { found: { status: 'fulfilled', value: page }, changes: { status: 'fulfilled', value: digest } },
      incomplete: true, reasons: ['incomplete_read'] }, delivery_coverage: { complete_for_request: false } }
  const binding = [{ call: 1, label: 'found' }, { call: 2, label: 'changes' }]
  const view = returnedEvidence(receipt, binding)
  expect(view).toMatch(/## knowledge.search[^\n]*1 entry returned/)
  expect(view).toContain(' · time limit')
  expect(view).not.toMatch(/## knowledge.search[^\n]* · time limit/)
  for (const value of ['1 returned data. 1 interrupted', 'Search fix', 'missing coverage', 'Change digest interrupted',
    windowRange.from, windowRange.to, 'development', 'sara.' + operation, 'nextCursor="previous"', 'cannot prove absence'])
    expect(view).toContain(value)
  for (const value of [cursor, page.nextCursor, 'deadline_unserved', 'page next', 'sara.knowledge.search'])
    expect(view).not.toContain(value)
  expect(returnedEvidence(receipt, [{ call: 2, label: 'found' }, { call: 1, label: 'changes' }])).toBeUndefined()
})

it('rejects mismatched, ambiguous and unbound change deadlines', () => {
  const withScope = (patch: Record<string, unknown>) => ({ ...digestRead,
    workspaceScope: { entity: 'current_state', selectors: { ...changesSelectors, ...patch } } })
  for (const reads of [[hostRead], [digestRead, digestRead], [{ ...digestRead, operation: 'knowledge.search' }],
    [{ ...digestRead, resumeCursor: cursor }], [withScope({ domain: 'knowledge' })], [withScope({ read_mode: 'search' })],
    [withScope({ stores: ['forged'] })], [withScope({ date_range: { from: windowRange.to, to: windowRange.from } })]])
    expect(programEvidence(digest, reads)).toBeUndefined()
  expect(programEvidence({ ...digest, read_adapter_meta: { ...digest.read_adapter_meta,
    answerability: deadline.read_adapter_meta.answerability } }, [digestRead])).toBeUndefined()
  expect(programEvidence({ ...digest, warnings: [] }, [digestRead])).toBeUndefined()
})

it('uses only the selected mail interface for older matches without rewriting the original or the lower bound', async () => {
  const { directMailMarkdown, latestMailMarkdown } = await import('./mailMarkdown')
  const sdkText = (value: Record<string, unknown>, cite?: Parameters<typeof latestMailMarkdown>[2]) => latestMailMarkdown(value, { headers: false, resumed: false, direct: false }, cite)
  const note = 'Recency metadata read: Further messages match this predicate beyond the returned window. Continue with the returned continuation token in email_cursor, repeating participants, direction, date_range and order_by unchanged, rather than answering as if the set ended here. More than 500 messages match; the reported match total is a floor, not an exact count.'
  const notices = [note, 'Attachment links may be missing. email_cursor continues the message body only.']
  const records = [{ ...mail, latest_message_detail: {
    records: [{ ...body, speaker_text: 'Alex said email_cursor is a test', speaker_source_coverage: { complete: true },
      to_addrs: [], payment_facts: [], mail_labels: [], source_links: [] }],
    read_adapter_meta: detail,
  } }]
  const current = { ...latest, items: records, warnings: [], coverage: { has_more: true, examined_count: 500, omitted_count: 499 },
    read_adapter_meta: { ...latest.read_adapter_meta, source_refs: [ref], limitations: notices },
    provenance: { source_refs: [ref] }, freshness: { fetched_at: '2026-12-24T09:37:01Z' },
    limitations: notices, source: { ...latest.source, limitations: notices } }
  const sdk = sdkText(current)
  const direct = directMailMarkdown({ ...current, records }, { view: 'original' })
  for (const text of [sdk, direct]) {
    expect(text).toContain('More than 500 messages match')
    expect(text).toContain('Attachment links may be missing')
    expect(text).toContain('Alex said email_cursor is a test')
    expect(text?.match(/email_cursor/g)).toHaveLength(1)
    expect(text).toContain(MAIL_ANSWER.counted)
  }
  expect(sdk).toContain('nextCursor="previous"')
  expect(sdk).not.toContain('page="next"')
  expect(direct).toContain('mail_latest with page="next"')
  expect(direct).not.toContain('nextCursor')
})

it('shows the latest words once when they open the conversation, and preserves every attributed line', async () => {
  const { directMailMarkdown, latestMailMarkdown } = await import('./mailMarkdown')
  const sdkText = (value: Record<string, unknown>, cite?: Parameters<typeof latestMailMarkdown>[2]) => latestMailMarkdown(value, { headers: false, resumed: false, direct: false }, cite)
  const clean = 'First line\n### [9] `not a heading`\nLast line'
  const attributed = 'Sender\n\n' + clean + '\n\nEarlier speaker\nEarlier message'
  function views(speaker_text: string) {
    const message = { ...body, speaker_text, body_preview: clean, body_chars: clean.length, body_total_chars: clean.length,
      speaker_source_coverage: { complete: true }, to_addrs: [], payment_facts: [], mail_labels: [], source_links: [] }
    const records = [{ ...mail, latest_message_detail: { records: [message], read_adapter_meta: detail } }]
    const current = { ...latest, items: records, warnings: [], coverage: { has_more: true, examined_count: 178, omitted_count: 177 },
      read_adapter_meta: { ...latest.read_adapter_meta, source_refs: [ref], limitations: [] },
      provenance: { source_refs: [ref] }, freshness: { fetched_at: '2026-12-24T09:37:01Z' } }
    const cite = (_title: string, source?: unknown) => source === ref ? '[2] ' : ''
    return [sdkText(current, cite),
      directMailMarkdown({ ...current, records }, { view: 'original' }, cite)]
  }
  for (const text of views(attributed)) {
    // The latest words come first, the conversation around them stays whole.
    expect(text?.split('\n').filter(line => line.startsWith('> ')).map(line => line.slice(2)).join('\n')).toEqual(clean + '\n' + attributed)
    expect(text?.match(/^### /gm)).toHaveLength(1)
    expect(text).toMatch(/^### \[2\] /m)
    expect(text).toContain('Whole text\n> First line')
  }
  for (const text of views('## #1 Ada (counterpart)\n\n' + clean + '\n\n## #2 Bob (me)\n\nEarlier message'))
    expect(text?.split('\n').filter(line => line.startsWith('> ')).map(line => line.slice(2))).toEqual([...clean.split('\n'), '## #2 Bob (me)', '', 'Earlier message'])
  for (const distinct of ['Prefix ' + clean, clean + ' suffix', clean + '\n' + clean, 'Other quoted message']) {
    for (const text of views(distinct)) {
      expect(text?.split('\n').filter(line => line.startsWith('> ')).map(line => line.slice(2)).join('\n'))
        .toEqual(distinct === clean + '\n' + clean ? distinct : clean + '\n' + distinct)
    }
  }
})
