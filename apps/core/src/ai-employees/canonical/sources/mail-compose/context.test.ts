import { currentSupportingEmailReadBudgetMs } from '../../../../config/workspaceReadBudget'
import { ToolBrokerError } from '../../../../toolbroker/errors/ToolBrokerError'
import { beforeEach, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ read: vi.fn(), requestReads: vi.fn(), activeRequests: 0, maxRequests: 0, threads: true, brokenThread: false,
  threadGate: null as Promise<void> | null, releaseThread: null as (() => void) | null,
  envelope: null as { from_addr: unknown; reply_to_addrs: unknown } | null,
  envelopeReads: [] as Array<{ query: string; values: unknown[] }>,
  roles: vi.fn(), sources: vi.fn(), profile: {} as Record<string, any>, graphLoads: vi.fn(), sessionValid: true, events: [] as string[] }))
vi.mock('../../../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('kysely', () => ({ sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ execute: async () => {
  const query = strings.join('?')
  if (query.includes('SELECT from_addr, reply_to_addrs FROM email_message')) {
    state.envelopeReads.push({ query, values })
    return { rows: state.envelope ? [state.envelope] : [] }
  }
  return { rows: [state.profile] }
} }) }))
vi.mock('../../../../toolbroker/ToolBrokerService', () => ({ ToolBrokerService: class {
  constructor(_db: unknown, _connector: unknown, _runs: unknown, _adapters: unknown, _rollout: unknown, _aborts: unknown, readonly graphs: any) {}
  read = async (input: any) => { await this.graphs.getSnapshotById(input.tenantId, input.capabilityGraphSnapshotId); return state.read(input) }
  readWorkspaceRequest = async (input: any, work: (read: (workspace: any) => Promise<any>) => Promise<any>) => {
    const pending = new Set<Promise<any>>()
    let closing = false
    const requestRead = async (workspace: any) => {
      if (closing) throw new ToolBrokerError({ code: 'CANCELLED', message: 'TEST request ended', retryable: false })
      state.requestReads(workspace)
      state.maxRequests = Math.max(state.maxRequests, ++state.activeRequests)
      try {
        const { thread_refs, record_refs, ...selectors } = workspace
        const refs = thread_refs ?? record_refs
        const read = (workspace: any) => this.read({ ...input, intent: { workspace } })
        if (!refs) return await read(workspace)
        const reference_pages = await Promise.all(refs.map(async (ref: string) => ({ ref,
          output: await read({ ...selectors, [thread_refs ? 'thread_ref' : 'record_ref']: ref }) })))
        return { ...reference_pages[0].output, reference_pages }
      } finally { state.activeRequests-- }
    }
    try {
      return await work(workspace => {
        const read = requestRead(workspace)
        pending.add(read)
        void read.then(() => pending.delete(read), () => pending.delete(read))
        return read
      })
    } finally {
      closing = true
      while (pending.size) await Promise.allSettled([...pending])
    }
  }
} }))
vi.mock('../../../../toolbroker/capabilities/CapabilityGraphSnapshotService', () => ({ CapabilityGraphSnapshotService: class { getCurrentSnapshot = state.graphLoads; getSnapshotById = state.graphLoads } }))
vi.mock('../../../../toolbroker/ToolBrokerSessionService', () => ({ ToolBrokerSessionService: class { async startOrReuse() { return { session: { id: state.sessionValid ? 'session' : null }, reused: false } } } }))
vi.mock('../../promptContext', () => ({ loadCanonicalWorkspaceIdentityBlock: async () => 'Owner identity' }))
vi.mock('./settings', () => ({ DEFAULT_SUPPORTING_READ_TIMEOUT_MS: 60_000, loadMailComposeSettings: async () => ({ supporting_read_timeout_ms: 60_000, profiles: {}, instruction: { effective_text: '' }, rules: [] }), normalizeMailComposeRecipient: (value: string) => value.trim().toLowerCase() }))
vi.mock('../../../../services/OwnIdentityService', () => ({ ownIdentityService: { getAddressRoles: state.roles } }))
vi.mock('../../../../db/repositories/emailMessage', () => ({ getAdmittedMailSourceDetails: vi.fn() }))
vi.mock('./participants', async original => ({ ...await original<typeof import('./participants')>(), loadAdmittedMailSources: state.sources }))
import { loadMailComposeContext } from './context'
import { chatMailStyleSource, withMailAttachmentTextStatus } from './chatContext'

it('counts only distinct owner-authored Sent details addressed to the draft recipient', () => {
  const mail = { ref: 'email_message:sample', subject: 'TEST Sent sample', direction: 'outbound',
    to_addrs: [{ email: 'recipient@example.test' }], segments: [
      { kind: 'own_text', author: { role: 'me' }, confidence: 'high', quoted: false, text: 'My message' },
    ] }
  const read = (query_shape: string, records: unknown[]) => ({ result: { records, read_adapter_meta: { query_shape } } })
  const sent = { ...read('email.contact_sent_recency', [{ ...mail, ref: 'email_message:list-only' }]),
    mail_writing_context: { recipient: 'recipient@example.test', instruction: 'Keep it brief.', instruction_origin: 'stored' } }
  const details = read('email.message_detail', [
    mail, { ...mail, ref: 'email_message:other', to_addrs: [{ email: 'other@example.test' }] },
    { ...mail, ref: 'email_message:quote', segments: [{ ...mail.segments[0], quoted: true }] },
    { ...mail, ref: 'email_message:counterpart', segments: [{ ...mail.segments[0], author: { role: 'counterpart' } }] },
  ])
  expect(chatMailStyleSource([JSON.stringify(sent), details, JSON.stringify(details)], ['Recipient@example.test'])).toEqual({
    kind: 'exact_recipient_sent', instruction_origin: 'stored', style_samples: 1,
    samples: [{ ref: mail.ref, subject: mail.subject }],
  })
  expect(chatMailStyleSource([sent], ['recipient@example.test'])).toMatchObject({
    kind: 'instruction', instruction_origin: 'stored', style_samples: 0,
  })
})

it('names only returned attachments without stored text', () => {
  const readable = { filename: 'TEST readable.pdf', has_extracted_text: true, asset_ref: 'asset:readable' }
  const noText = { filename: 'TEST empty.pdf', has_extracted_text: false }
  const unknown = { filename: 'TEST unknown.pdf' }
  expect(withMailAttachmentTextStatus({ attachments: [readable, noText, unknown] })).toEqual({
    attachments: [readable, { ...noText, text_note: 'Attachment without text: TEST empty.pdf' }, unknown],
  })
})
const response = (records: any[], more = false, cursor: string | null = null) => ({ result: { records, read_adapter_meta: {
  predicate_facts: { executed: {} }, query_shape: 'email.thread_conversation', coverage: { has_more: more },
  continuation: { supported: true, token: cursor }, limitations: [],
} }, broker_run_id: 'read' })
beforeEach(() => {
  state.requestReads.mockReset(); state.activeRequests = 0; state.maxRequests = 0
  state.envelope = { from_addr: { email: 'recipient@example.test' }, reply_to_addrs: [] }
  state.envelopeReads = []
  state.profile = { base_communication_tone: null, default_signature_template: 'Owner', full_name: 'Alice Example', display_name: 'Alice', email: 'alice@work.invalid', personal_website: 'https://alice.invalid', other_personal_links: [] }
  state.roles.mockReset(); state.roles.mockResolvedValue(new Map([['alice@work.invalid', 'own'], ['test@work.invalid', 'test_sender']]))
  state.sources.mockReset(); state.sources.mockResolvedValue([])
  state.graphLoads.mockReset(); state.graphLoads.mockResolvedValue({reference: {id: 'graph-snapshot'}})
  state.sessionValid = true; state.threads = true; state.brokenThread = false; state.threadGate = null
  state.releaseThread = null; state.events = []; state.read.mockReset()
  state.read.mockImplementation(async (input: any) => {
    const w = input.intent.workspace
    if (w.domain === 'contact' || w.domain === 'knowledge') return response([])
    if (w.answer_contract === 'verify') return response(state.threads ? [{ ref: 'email_thread:latest-inbound' }] : [], true)
    if (w.read_mode === 'thread') {
      state.events.push('thread-start')
      if (state.threadGate) await state.threadGate
      return response([{ ref: 'email_message:incoming', thread_ref: w.thread_ref,
        direction: 'inbound', body_text: 'Hi,\nASMÖ: Passt der Termin?\n> Quoted old history', body_source: 'body_text' }], state.brokenThread)
    }
    if (w.read_mode === 'detail') {
      if (String(w.record_ref).startsWith('email_message:sent-')) state.events.push(`sent-detail:${w.record_ref}`)
      return response([{ ref: w.record_ref, direction: 'outbound', from_email_norm: 'alice@work.invalid', segments: [{ kind: 'own_text', text: 'Hi, ein kurzer eigener Stilbeleg.\nLiebe Grüße, Owner', quoted: false, confidence: 'high', author: { email: 'alice@work.invalid', name: 'Alice Example' }, links: [] }] }])
    }
    if (w.direction === 'outbound') state.events.push('sent-list')
    const start = w.email_cursor ? 3 : 0
    return response(Array.from({ length: w.count }, (_, n) => ({ ref: `email_message:sent-${start + n}`, thread_ref: 'email_thread:older-sent' })), true, 'next-style-page')
  })
})
it('discovers actual recipient threads, preserves complete unattributed legacy text, and retains a paged style sample', async () => {
  const result = await loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test', intent: 'asmö geht klar' })
  const discovery = state.read.mock.calls.find(([x]) => x.intent.workspace.answer_contract === 'verify')?.[0].intent.workspace
  expect(discovery.participants).toEqual([{ email: 'recipient@example.test', role: 'any' }])
  const item = result.conversation?.records[0]
  expect(item).not.toHaveProperty('body_text')
  expect(item?.segments.map(segment => segment.text).join('')).toContain('ASMÖ')
  expect(item?.segments.map(segment => segment.text).join('')).toContain('Quoted old history')
  expect(item?.segments[0].author.email).toBeNull()
  expect(result.conversation?.threads).toEqual(['email_thread:latest-inbound'])
  expect(result.conversation?.discovery.coverage.has_more).toBe(true)
  expect(result.recent_sent.examples).toHaveLength(3)
  expect(result.recent_sent.read_selectors.count).toBe(3)
  expect(result.recent_sent.continuation.token).toBe('next-style-page')
  expect(state.read.mock.calls.every(([input]) => input.toolBrokerSessionId === 'session' && input.capabilityGraphSnapshotId === 'graph-snapshot')).toBe(true)
  expect(state.graphLoads).toHaveBeenCalledTimes(1)
  expect(result.phase_timings_ms).toMatchObject({ broker_session_ms: expect.any(Number), contact_ms: expect.any(Number), sent_ms: expect.any(Number), thread_bodies_ms: expect.any(Number), total_ms: expect.any(Number) })
})
it('keeps all twelve style examples when no readable thread is available', async () => {
  state.threads = false
  const result = await loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test' })
  expect(result.conversation).toBeNull()
  expect(result.recent_sent.examples).toHaveLength(12)
  expect(new Set(result.recent_sent.examples.map(item => item.metadata.ref))).toHaveProperty('size', 12)
  expect(result.recent_sent.coverage.returned_count).toBe(12)
  const sentReads = state.read.mock.calls.filter(([x]) => x.intent.workspace.direction === 'outbound')
  expect(sentReads.map(([x]) => x.intent.workspace.count)).toEqual([3, 9])
  expect(sentReads[1]?.[0].intent.workspace.email_cursor).toBe('next-style-page')
})
it('contact resolves before the first mail read', async () => {
  state.profile.default_signature_template = null
  let releaseContactDetail!: () => void
  let releaseMail!: () => void
  const contactDetailGate = new Promise<void>(resolve => { releaseContactDetail = resolve })
  const mailGate = new Promise<void>(resolve => { releaseMail = resolve })
  const contact = { ref: 'person:test', display_name: 'TEST Contact', formality: 'du' }
  const defaultRead = state.read.getMockImplementation()!
  state.read.mockImplementation(async input => {
    const w = input.intent.workspace
    if (w.domain === 'contact' && w.read_mode === 'by_email') return response([{ ref: contact.ref }])
    if (w.domain === 'contact' && w.read_mode === 'detail') {
      await contactDetailGate
      return response([contact])
    }
    if (w.domain === 'email') {
      await mailGate
      if (w.record_ref === 'email_message:original') return response([{ ref: w.record_ref, direction: 'inbound' }])
      if (w.direction === 'outbound' && !w.participants) return response([])
    }
    if (w.domain === 'calendar') return response([{ free_ranges: [], coverage_complete: true }])
    return defaultRead(input)
  })

  const pending = loadMailComposeContext({
    tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test', reply_message_id: 'original',
  })
  try {
    await vi.waitFor(() => {
      expect(state.requestReads).toHaveBeenCalledWith(
        expect.objectContaining({ domain: 'contact', read_mode: 'detail', record_ref: contact.ref }),
      )
    })
    expect(state.requestReads.mock.calls.map(([w]) => [w.domain, w.read_mode])).toEqual([
      ['contact', 'by_email'], ['contact', 'detail'],
    ])
    releaseContactDetail()
    await vi.waitFor(() => {
      expect(state.read.mock.calls.some(([input]) => input.intent.workspace.domain === 'email')).toBe(true)
    })
  } finally {
    releaseContactDetail()
    releaseMail()
  }
  expect((await pending).counterpart.contact).toEqual(contact)
})

it('overlaps the Sent sample with complete conversation body reads', async () => {
  state.threadGate = new Promise(resolve => { state.releaseThread = resolve })
  const result = loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test' })
  await vi.waitFor(() => expect(state.events.filter(event => event.startsWith('sent-detail:'))).toHaveLength(3))
  expect(state.events).toContain('thread-start')
  state.releaseThread?.()
  expect((await result).recent_sent.examples).toHaveLength(3)
})
it('starts the shared global Sent page before thread bodies finish and retains one complete detail receipt for signature and style', async () => {
  state.profile.default_signature_template = null
  state.threadGate = new Promise(resolve => { state.releaseThread = resolve })
  const ref = 'email_message:aaaaaaaa-aaaa-4aaa-8aaa-000000000847'
  const ownText = 'A complete own style example.'
  const signature = 'Best regards\nAlice Example'
  const first = response([{ ref, direction: 'outbound', from_email_norm: 'alice@work.invalid',
    segments: [{ kind: 'own_text', text: ownText, quoted: false, confidence: 'high',
      author: { email: 'alice@work.invalid', name: 'Alice Example' }, links: [] },
    { kind: 'signature', text: signature, quoted: false, confidence: 'high',
      author: { email: 'alice@work.invalid', name: 'Alice Example' }, links: [] }] }], true, 'sent-detail-next')
  first.result.read_adapter_meta.query_shape = 'email.detail.first'
  const last = response([])
  last.result.read_adapter_meta.query_shape = 'email.detail.last'
  const page = response([{ ref }])
  page.result.read_adapter_meta.query_shape = 'email.global_sent'
  state.sources.mockImplementation(async (_input, refs) => refs.includes(ref) ? [{ id: ref.slice('email_message:'.length),
    direction: 'outbound', from_email_norm: 'alice@work.invalid', sent_at: '2026-11-15T10:00:00Z' }] : [])
  const old = state.read.getMockImplementation()!
  state.read.mockImplementation(async input => {
    const w = input.intent.workspace
    if (w.direction === 'outbound') {
      if (w.participants) return response([])
      state.events.push('global-sent-list')
      return page
    }
    if (w.read_mode === 'detail' && w.record_ref === ref) return w.email_cursor ? last : first
    return old(input)
  })
  const pending = loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test' })
  try {
    await vi.waitFor(() => {
      expect(state.events).toContain('thread-start')
      expect(state.events).toContain('global-sent-list')
    })
  } finally { state.releaseThread?.() }
  const result = await pending
  expect(result.signature).toBe(signature)
  expect(result.me.signature_message_ref).toBe(ref)
  expect(result.recent_sent.sample_scope).toBe('owner_across_recipients')
  expect(result.recent_sent.examples[0].pages[0].own_text).toBe(ownText)
  // readAll retains all receipt facts and removes only private transport cursor tokens.
  const receipts = [first, last].map(output => ({ ...output.result.read_adapter_meta, continuation: { supported: true } }))
  expect(result.me.signature_lookup.receipts).toEqual([page.result.read_adapter_meta, ...receipts])
  expect(result.recent_sent.examples[0].receipts).toEqual(receipts)
  expect(state.events.filter(event => event === 'global-sent-list')).toHaveLength(1)
  const details = state.read.mock.calls.filter(([input]) => input.intent.workspace.record_ref === ref)
  expect(details.map(([input]) => input.intent.workspace.email_cursor ?? null)).toEqual([null, 'sent-detail-next'])
  // A new load must authorize/read again; sharing ends at the request boundary.
  await loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test' })
  expect(state.read.mock.calls.filter(([input]) => input.intent.workspace.record_ref === ref && !input.intent.workspace.email_cursor)).toHaveLength(2)
})

it('shares the complete Sent detail and its receipts with a deferred participant card and the owner style sample', async () => {
  state.profile.default_signature_template = null
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000848'
  const ref = `email_message:${id}`
  const author = { email: 'alice@work.invalid', name: 'Alice Example' }
  const signature = 'Best regards\nAlice Example'
  const ownText = 'My own writing sample.'
  const first = response([{ ref, segments: [
    { kind: 'quoted_signature', text: signature, author, quoted: true, confidence: 'high',
      start_char: 0, end_char: signature.length },
    { kind: 'own_text', text: ownText, author, quoted: false, confidence: 'high',
      start_char: signature.length, end_char: signature.length + ownText.length },
  ] }], true, 'detail-next')
  first.result.read_adapter_meta.query_shape = 'email.detail.first'
  const last = response([])
  last.result.read_adapter_meta.query_shape = 'email.detail.last'
  const sent = response([{ ref }], true, 'sent-next')
  sent.result.read_adapter_meta.query_shape = 'email.global_sent'
  const unavailable = response([])
  unavailable.result.read_adapter_meta.query_shape = 'email.global_sent_unavailable'
  state.sources.mockImplementation(async (_input, refs: string[]) => refs.includes(ref)
    ? [{ id, direction: 'outbound', from_email_norm: author.email, sent_at: '2026-11-15T10:00:00Z' }]
    : [])
  const defaultRead = state.read.getMockImplementation()!
  state.read.mockImplementation(async input => {
    const w = input.intent.workspace
    if (w.read_mode === 'thread') return response([{ ref, body_source: 'speaker_view',
      body_text: 'Alice: An admitted thread message.', segments: [[3, 'a0', 0, signature.length]],
      participants: [{ ...author, signature: { source: { message_ref: ref, span: [0, signature.length] } } }],
    }])
    if (w.read_mode === 'detail' && w.record_ref === ref) return w.email_cursor ? last : first
    if (w.direction === 'outbound') {
      if (w.participants) return response([])
      return w.email_cursor ? unavailable : sent
    }
    return defaultRead(input)
  })

  const result = await loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test' })
  expect(result.me.signature).toBe(signature)
  expect(result.me.signature_source).toBe('selected_context_participant_signature')
  expect(result.me.signature_message_ref).toBe(ref)
  expect(result.recent_sent.sample_scope).toBe('owner_across_recipients')
  const detailReceipts = [first, last].map(output => ({
    ...output.result.read_adapter_meta, continuation: { supported: true },
  }))
  expect(result.me.signature_lookup.receipts).toEqual([
    sent.result.read_adapter_meta, ...detailReceipts, unavailable.result.read_adapter_meta, ...detailReceipts,
  ])
  expect(result.recent_sent.examples).toEqual([expect.objectContaining({
    metadata: expect.objectContaining({ ref }),
    pages: [expect.objectContaining({ own_text: ownText })],
    receipts: detailReceipts,
  })])
  const detailReads = state.read.mock.calls.filter(([input]) => {
    const w = input.intent.workspace
    return w.read_mode === 'detail' && w.record_ref === ref
  })
  expect(detailReads.map(([input]) => input.intent.workspace.email_cursor ?? null)).toEqual([null, 'detail-next'])
})

it('bounds the whole request to four reads and shares 27 detail references across overlapping lists with ordered receipts', async () => {
  state.profile.default_signature_template = null
  const threadRefs = Array.from({ length: 12 }, (_, i) => `email_thread:test-${i}`)
  const detailRefs = Array.from({ length: 27 }, (_, i) => `email_message:sent-${i}`)
  const globalRefs = detailRefs.slice(-3)
  const signature = 'Best regards\nAlice Example'
  const run = async (overlap: boolean) => {
    state.read.mockClear(); state.requestReads.mockClear(); state.maxRequests = 0
    let releaseThreads!: () => void, releaseDetails!: () => void
    const threadGate = new Promise<void>(resolve => { releaseThreads = resolve })
    const detailGate = new Promise<void>(resolve => { releaseDetails = resolve })
    let completedDetails = 0
    state.read.mockImplementation(async input => {
      const w = input.intent.workspace
      // Yield each physical read to expose simultaneous requestRead calls, including pages.
      await Promise.resolve()
      const page = (records: any[], cursor: string | null = null) => {
        const result = response(records, Boolean(cursor), cursor)
        result.result.read_adapter_meta.query_shape = `${w.domain}:${w.record_ref ?? w.thread_ref ?? w.object_type ?? w.read_mode}:${w.email_cursor ?? 'first'}`
        return result
      }
      if (w.domain === 'calendar') return page([{ free_ranges: [], coverage_complete: true }])
      if (w.domain === 'contact') return page([{ ref: 'contact:test', record_version: 1, display_name: 'TEST',
        first_name: null, last_name: null, nickname: null, formality: null, emails: [], phone: null,
        companies: [{ name: 'TEST' }], created_at: null, updated_at: null }])
      if (w.domain === 'knowledge') return page([{ ref: `knowledge:${w.object_type}` }])
      if (w.answer_contract === 'verify') return page(threadRefs.map(ref => ({ ref })))
      if (w.read_mode === 'thread') {
        await threadGate
        return page(w.email_cursor ? [] : [{ ref: `email_message:${w.thread_ref}`, thread_ref: w.thread_ref,
          body_text: 'TEST complete thread', direction: 'inbound' }], w.email_cursor ? null : 'thread-next')
      }
      if (w.record_ref === 'email_message:reply') return page([{ ref: w.record_ref, direction: 'inbound', thread_ref: threadRefs[0] }])
      if (w.direction === 'outbound') {
        if (!w.participants && !overlap) await detailGate
        return page((w.participants ? detailRefs : globalRefs).map(ref => ({ ref })))
      }
      if (w.read_mode === 'detail') {
        if (w.email_cursor) {
          if (++completedDetails === detailRefs.length) releaseDetails()
          return page([])
        }
        return page([{ ref: w.record_ref, direction: 'outbound', from_email_norm: 'alice@work.invalid', segments: [
          { kind: 'own_text', text: `TEST own text ${w.record_ref}`, quoted: false, confidence: 'high',
            author: { email: 'alice@work.invalid', name: 'Alice Example' }, links: [] },
          { kind: 'signature', text: signature, quoted: false, confidence: 'high',
            author: { email: 'alice@work.invalid', name: 'Alice Example' }, links: [] },
        ] }], 'detail-next')
      }
      throw new Error('Unexpected TEST selector')
    })
    const pending = loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test', reply_message_id: 'reply' })
    try {
      await vi.waitFor(() => {
        expect(state.read.mock.calls.some(([input]) => input.intent.workspace.domain === 'calendar')).toBe(true)
        expect(state.read.mock.calls.filter(([input]) => input.intent.workspace.domain === 'knowledge')).toHaveLength(2)
        expect(completedDetails).toBe(detailRefs.length)
      })
    } finally { releaseThreads(); releaseDetails() }
    const result = await pending
    expect(state.maxRequests).toBe(4)
    expect(state.activeRequests).toBe(0)
    expect(state.requestReads.mock.calls.slice(0, 4).map(([w]) => [w.domain, w.answer_contract, w.read_mode ?? 'list'])).toEqual([
      ['contact', 'fact', 'by_email'], ['email', 'verify', 'list'], ['email', 'list', 'list'], ['email', 'fact', 'detail'],
    ])
    expect(state.requestReads.mock.calls.filter(([w]) => w.thread_refs).map(([w]) => w.thread_refs)).toEqual([threadRefs])
    for (const ref of detailRefs) {
      const reads = state.read.mock.calls.filter(([input]) => input.intent.workspace.record_ref === ref)
      expect(reads.map(([input]) => input.intent.workspace.email_cursor ?? null)).toEqual([null, 'detail-next'])
    }
    expect(result.conversation?.threads).toEqual(threadRefs)
    expect(result.recent_sent.examples.map(example => example.metadata.ref)).toEqual(detailRefs)
    expect(result.signature).toBe(signature)
    for (const example of result.recent_sent.examples) {
      expect(example.receipts.map((receipt: any) => receipt.query_shape)).toEqual([
        `email:${example.metadata.ref}:first`, `email:${example.metadata.ref}:detail-next`,
      ])
    }
    expect(result.conversation?.receipts.map((receipt: any) => receipt.query_shape)).toEqual(
      threadRefs.flatMap(ref => [`email:${ref}:first`, `email:${ref}:thread-next`]))
    return { conversation: result.conversation, recentSent: result.recent_sent, me: result.me, reply: result.reply,
      knowledge: result.counterpart.knowledge }
  }
  expect(await run(true)).toEqual(await run(false))
})

it('preserves an authorization denial from the early global Sent page without retrying it', async () => {
  state.profile.default_signature_template = null
  state.threadGate = new Promise(resolve => { state.releaseThread = resolve })
  const old = state.read.getMockImplementation()!
  state.read.mockImplementation(async input => {
    const w = input.intent.workspace
    if (w.direction === 'outbound' && !w.participants) {
      state.events.push('global-sent-denied')
      throw new ToolBrokerError({ code: 'AUTHORIZATION_DENIED', message: 'Denied test source', retryable: false })
    }
    return old(input)
  })
  const pending = loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test' })
  const refused = expect(pending).rejects.toMatchObject({ code: 'MAIL_COMPOSE_CONTEXT_UNAVAILABLE', status: 403,
    message: expect.stringContaining('AUTHORIZATION_DENIED') })
  try { await vi.waitFor(() => expect(state.events).toContain('global-sent-denied')) }
  finally { state.releaseThread?.() }
  await refused
  expect(state.events.filter(event => event === 'global-sent-denied')).toHaveLength(1)
})
it('fails visibly if a selected conversation body has more content without a continuation', async () => {
  state.brokenThread = true
  await expect(loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test' }))
    .rejects.toMatchObject({ code: 'MAIL_COMPOSE_CONTEXT_INCOMPLETE' })
})

it('refuses to read without the real durable session identifier', async () => {
  state.sessionValid = false
  await expect(loadMailComposeContext({tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test'}))
    .rejects.toMatchObject({code: 'MAIL_COMPOSE_CONTEXT_UNAVAILABLE'})
  expect(state.read).not.toHaveBeenCalled()
})

it('refuses downstream reads when the canonical capability snapshot cannot be resolved', async () => {
  state.graphLoads.mockRejectedValueOnce(new Error('unavailable'))
  await expect(loadMailComposeContext({tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test'}))
    .rejects.toMatchObject({code: 'MAIL_COMPOSE_CONTEXT_UNAVAILABLE'})
  expect(state.read).not.toHaveBeenCalled()
})

it('supplies exact own identity links without promoting a test sender or same-domain recipient', async () => {
  const result = await loadMailComposeContext({
    tenantId: 'tenant',
    userId: 'owner',
    recipient: 'colleague@work.invalid',
  })
  expect(state.roles).toHaveBeenCalledWith('tenant', 'owner')
  expect(result.me).toMatchObject({
    name: 'Alice Example',
    display_name: 'Alice',
    addresses: ['alice@work.invalid'],
    signature: 'Owner',
  })
  expect(result.me.links[0]).toMatchObject({
    url: 'https://alice.invalid',
    owner: { role: 'me', email: 'alice@work.invalid' },
  })
  expect(result.counterpart.role).toBe('counterpart')
  expect(result.counterpart.links).toEqual([])
  expect(
    state.read.mock.calls.find(([call]) => call.intent.workspace.domain === 'knowledge')?.[0].intent
      .workspace
  ).toMatchObject({ read_mode: 'object', object_type: 'contact', name: 'colleague@work.invalid' })
})

it('paginates global authorized Sent until an actual own signature and never uses a test sender signature', async () => {
  state.profile.default_signature_template = null
  const old = state.read.getMockImplementation()!
  state.read.mockImplementation(async (input: any) => {
    const w = input.intent.workspace
    if (w.direction === 'outbound' && !w.participants) {
      return w.email_cursor
        ? response([{ ref: 'email_message:own-signature' }])
        : response([{ ref: 'email_message:test-signature' }], true, 'own-signature-page-2')
    }
    if (w.read_mode === 'detail' && String(w.record_ref).endsWith('signature')) {
      const test = String(w.record_ref).includes('test-')
      return response([
        {
          ref: w.record_ref,
          segments: [
            {
              kind: 'signature',
              text: test ? 'Wrong signature' : 'Best regards\nAlice Example',
              quoted: false,
              confidence: 'high',
              author: {
                email: test ? 'test@work.invalid' : 'alice@work.invalid',
                name: 'Alice Example',
              },
              links: [],
            },
          ],
        },
      ])
    }
    return old(input)
  })
  const result = await loadMailComposeContext({
    tenantId: 'tenant',
    userId: 'owner',
    recipient: 'ben@reply.invalid',
  })
  expect(result.signature).toBe('Best regards\nAlice Example')
  expect(result.me.signature_message_ref).toBe('email_message:own-signature')
  expect(
    state.read.mock.calls.filter(
      ([call]) =>
        call.intent.workspace.direction === 'outbound' && !call.intent.workspace.participants
    )
  ).toHaveLength(2)
  expect(
    state.sources.mock.calls.every(([, refs]) => !refs.includes('email_message:own-signature'))
  ).toBe(true)
})

it('reads complete contact and recorded-company knowledge through the existing Broker', async () => {
  const old = state.read.getMockImplementation()!
  state.read.mockImplementation(async (input: any) => {
    const w = input.intent.workspace
    if (w.domain === 'contact')
      return response([
        { ref: 'person:known', display_name: 'Ben Example', companies: [{ name: 'Example Firm' }] },
      ])
    if (w.domain === 'knowledge')
      return w.knowledge_cursor
        ? response([{ ref: 'knowledge:page-2' }])
        : response([{ ref: 'knowledge:page-1' }], true, 'knowledge-page-2')
    return old(input)
  })
  const result = await loadMailComposeContext({
    tenantId: 'tenant',
    userId: 'owner',
    recipient: 'ben@reply.invalid',
  })
  expect(result.counterpart.knowledge.contact.records).toHaveLength(2)
  expect(result.counterpart.knowledge.companies[0]).toMatchObject({
    name: 'Example Firm',
    knowledge: { status: 'read' },
  })
  expect(
    state.read.mock.calls.some(
      ([call]) =>
        call.intent.workspace.object_type === 'company' &&
        call.intent.workspace.name === 'Example Firm'
    )
  ).toBe(true)
})

it('keeps a selected known own signature while exposing the failed global lookup honestly', async () => {
  state.profile.default_signature_template = null
  const old = state.read.getMockImplementation()!
  state.read.mockImplementation(async (input: any) => {
    const w = input.intent.workspace
    if (w.direction === 'outbound' && !w.participants) {
      const unavailable = response([])
      unavailable.result.read_adapter_meta.query_shape = 'email.deadline_unserved'
      return unavailable
    }
    if (w.read_mode === 'thread') return response([{ ref: 'email_message:selected-own', from_email_norm: 'alice@work.invalid', segments: [
      { kind: 'signature', text: 'Best regards\nAlice Example', quoted: false, confidence: 'high', author: { email: 'alice@work.invalid', name: 'Alice Example' }, sent_at: '2026-11-02T10:00:00Z', links: [] },
    ] }])
    return old(input)
  })
  const result = await loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'ben@reply.invalid' })
  expect(result.me.signature).toBe('Best regards\nAlice Example')
  expect(result.me.signature_source).toBe('selected_context_own_signature')
  expect(result.me.signature_message_ref).toBe('email_message:selected-own')
  expect(result.me.signature_lookup).toMatchObject({ global_status: 'unavailable', scope: 'already_admitted_selected_mail_context' })
})

it('does not scan Sent when own identity is unknown and does not claim signature absence', async () => {
  state.profile.default_signature_template = null
  state.roles.mockResolvedValue(new Map())
  const result = await loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'ben@reply.invalid' })
  expect(result.me.signature).toBeNull()
  expect(result.me.signature_source).toBe('own_identity_unknown')
  expect(result.me.signature_lookup.global_status).toBe('not_attempted')
  expect(state.read.mock.calls.some(([call]) => call.intent.workspace.direction === 'outbound' && !call.intent.workspace.participants)).toBe(false)
})

it('refuses a deadline in required conversation context rather than treating it as no messages', async () => {
  const old = state.read.getMockImplementation()!
  state.read.mockImplementation(async (input: any) => {
    if (input.intent.workspace.read_mode === 'thread') {
      const unavailable = response([])
      unavailable.result.read_adapter_meta.query_shape = 'email.deadline_unserved'
      return unavailable
    }
    return old(input)
  })
  await expect(loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'ben@reply.invalid' }))
    .rejects.toMatchObject({ code: 'MAIL_COMPOSE_CONTEXT_UNAVAILABLE' })
})

it('uses canonical participant cards for lean threads without raw parsing or per-message detail reads', async () => {
  state.profile.default_signature_template = null
  const fallback = state.read.getMockImplementation()!
  state.read.mockImplementation(async input => {
    const w = input.intent.workspace
    if (w.read_mode === 'thread') return response([{ref:'email_message:incoming',body_source:'speaker_view',
      body_text:'Ben: Please choose a time.\nSTATE: Ben is latest in this read.',
      segments:[{index:0,kind:'own_text',author_ref:'author:ben@reply.invalid',span:[0,26],confidence:'high',via:'history'}],
      participants:[{ref:'author:alice@work.invalid',email:'alice@work.invalid',name:'Alice',role:'counterpart',
        signature:{text:'Regards\nAlice\nMy own booking',source:{message_ref:'email_message:incoming',segment_index:2}},
        links:[{url:'https://alice.invalid/bookwithme/own',kind:'booking',owner:'author:alice@work.invalid'}]},
      {ref:'author:ben@reply.invalid',email:'ben@reply.invalid',name:'Ben',role:'me',signature:null,
        links:[{url:'https://ben.invalid/bookwithme/contact',kind:'booking',owner:'author:ben@reply.invalid'}]}]}])
    if (w.direction === 'outbound' && !w.participants) {
      const result=response([])
      Object.assign(result.result.read_adapter_meta,{read_outcome:{status:'deadline'}})
      return result
    }
    return fallback(input)
  })
  const result = await loadMailComposeContext({tenantId:'tenant',userId:'owner',recipient:'ben@reply.invalid'})
  expect(result.conversation?.records[0]).toMatchObject({speaker_context_source:'canonical_speaker_view',speaker_text:expect.stringContaining('Ben: Please choose a time.')})
  expect(result.me.signature).toContain('Regards\nAlice')
  expect(result.me.signature_source).toBe('selected_context_participant_signature')
  expect(result.me.signature_lookup).toMatchObject({global_status:'unavailable',scope:'richest_signature_in_authorized_participant_card'})
  expect(result.me.booking_links).toEqual([expect.objectContaining({url:'https://alice.invalid/bookwithme/own',owner:expect.objectContaining({role:'me'})})])
  expect(result.counterpart).toMatchObject({name:'Ben',booking_links:[expect.objectContaining({url:'https://ben.invalid/bookwithme/contact',owner:expect.objectContaining({role:'counterpart'})})]})
  expect(state.read.mock.calls.some(([input])=>input.intent.workspace.read_mode==='detail'&&input.intent.workspace.record_ref==='email_message:incoming')).toBe(false)
  expect(state.sources.mock.calls.flatMap(([,refs])=>refs)).not.toContain('email_message:incoming')
})

it('reassembles nested byte-response and native-message JSON fragments before using a lean thread', async () => {
  const fallback=state.read.getMockImplementation()!
  const ref='email_message:incoming'
  const complete={ref,body_source:'speaker_view',body_text:'Ben: Every source word remains readable.',segments:[],participants:[]}
  const text=JSON.stringify(complete),middle=Math.floor(text.length/2)
  const native=(offset:number,end:number)=>({ref,content_fragment:{encoding:'json',offset_unit:'unicode_code_point',offset,end,total:text.length,text:text.slice(offset,end)}})
  const outer=JSON.stringify({records:[native(0,middle)]}),cut=Math.floor(outer.length/2)
  const wrap=(offset:number,end:number)=>({ref,content_fragment:{encoding:'json',offset_unit:'unicode_code_point',offset,end,total:outer.length,text:outer.slice(offset,end)}})
  state.read.mockImplementation(async input=>{
    const w=input.intent.workspace
    if(w.read_mode==='thread'){
      if(!w.email_cursor)return response([wrap(0,cut)],true,'outer-tail')
      if(w.email_cursor==='outer-tail')return response([wrap(cut,outer.length)],true,'native-tail')
      return response([native(middle,text.length)])
    }
    return fallback(input)
  })
  const result=await loadMailComposeContext({tenantId:'tenant',userId:'owner',recipient:'ben@reply.invalid'})
  expect(result.conversation?.records).toEqual([expect.objectContaining({ref,speaker_text:complete.body_text,speaker_context_source:'canonical_speaker_view'})])
  expect(result.conversation?.records[0]).not.toHaveProperty('content_fragment')
})

it.each([false,true])('resolves only one deferred own signature through its authorized detail source, revoked=%s', async revoked => {
  state.profile.default_signature_template=null
  const fallback=state.read.getMockImplementation()!,ref='email_message:incoming',signature='Regards\nAlice\nOwn booking'
  state.read.mockImplementation(async input=>{
    const w=input.intent.workspace
    if(w.read_mode==='thread')return response([{ref,body_source:'speaker_view',body_text:'Ben: Please reply.',segments:[[3,'a0',0,signature.length]],
      participants:[{ref:'a0',email:'alice@work.invalid',name:'Alice',role:'counterpart',
        signature:{source:{message_ref:ref,span:[0,signature.length]}},links:[{url:'https://alice.invalid/bookwithme/own',kind:'booking'}]}]}])
    if(w.read_mode==='detail'&&w.record_ref===ref)return response(revoked?[]:[{ref,segments:[{
      kind:'quoted_signature',author:{email:'alice@work.invalid',name:'Alice',role:'counterpart'},
      text:signature,start_char:0,end_char:signature.length,source_start:0,source_end:signature.length,
      confidence:'high',quoted:true,via:'header',links:[]}]}])
    if(w.direction==='outbound'&&!w.participants){const result=response([]);Object.assign(result.result.read_adapter_meta,{read_outcome:{status:'deadline'}});return result}
    return fallback(input)
  })
  const action=loadMailComposeContext({tenantId:'tenant',userId:'owner',recipient:'ben@reply.invalid'})
  if(revoked)await expect(action).rejects.toMatchObject({code:'MAIL_COMPOSE_CONTEXT_UNAVAILABLE'})
  else{
    const result=await action
    expect(result.me.signature).toBe(signature)
    expect(result.me.signature_source).toBe('selected_context_participant_signature')
    expect(result.me.signature_lookup).toMatchObject({global_status:'unavailable',scope:'richest_signature_in_authorized_participant_card'})
    expect(result.me.booking_links).toEqual([expect.objectContaining({owner:expect.objectContaining({role:'me'})})])
  }
  expect(state.read.mock.calls.filter(([input])=>input.intent.workspace.read_mode==='detail'&&input.intent.workspace.record_ref===ref)).toHaveLength(1)
})

it('falls back only after no recipient samples, pages to three fresh own texts and keeps other-recipient metadata out of recipient facts', async () => {
  const old = state.read.getMockImplementation()!
  const refs = ['foreign', 'own-one', 'revoked', 'own-two', 'own-three'].map((_, n) => `email_message:aaaaaaaa-aaaa-4aaa-8aaa-${String(n + 1).padStart(12, '0')}`)
  const ownText = `Hallo andere Person,\n${'Vollständige eigene Stilprobe mit korrekter Großschreibung. '.repeat(130)}\nLiebe Grüße\nAlice`
  const source = (ref: string, author = 'alice@work.invalid') => ({ id: ref.slice('email_message:'.length), direction: 'outbound', from_email_norm: author,
    from_name: 'Alice Example', sent_at: '2026-11-03T08:00:00Z', source_account_id: 'account', thread_id: null,
    body_text: ownText, body_html: null, message_id_header: null, in_reply_to: null, references: [] })
  const rows = new Map([[refs[0], source(refs[0], 'test@work.invalid')], ...[refs[1], refs[3], refs[4]].map(ref => [ref, source(ref)] as const)])
  state.sources.mockImplementation(async (_input, selectedRefs) => selectedRefs.flatMap((ref: string) => rows.has(ref) ? [rows.get(ref)] : []))
  state.read.mockImplementation(async input => {
    const w = input.intent.workspace
    if (w.direction === 'outbound' && w.participants) return response([])
    if (w.direction === 'outbound' && !w.participants) return w.email_cursor
      ? response(refs.slice(3).map(ref => ({ ref, profile: { formality: 'du', name: 'PRIVATE_OTHER_PROFILE' } })), true, 'global-older')
      : response(refs.slice(0, 3).map(ref => ({ ref, subject: 'PRIVATE_OTHER_SUBJECT', to_emails_norm: ['other@contact.invalid'] })), true, 'global-second')
    if (w.read_mode === 'detail' && refs.includes(w.record_ref)) {
      const author = w.record_ref === refs[0] ? 'test@work.invalid' : 'alice@work.invalid'
      return response([{ ref: w.record_ref, direction: 'outbound', from_email_norm: author,
        subject: 'PRIVATE_DETAIL_SUBJECT', contact: { name: 'PRIVATE_OTHER_PROFILE', formality: 'du' },
        segments: [{ kind: 'own_text', text: ownText, quoted: false, confidence: 'high', author: { email: author, name: 'Alice' }, links: [] },
          { kind: 'quoted', text: 'PRIVATE_COUNTERPART_QUOTE', quoted: true, confidence: 'high', author: { email: 'recipient@example.test', name: 'PRIVATE_OTHER_NAME' },
            links: [{ url: 'https://unrelated.invalid/book', kind: 'booking' }] }] }])
    }
    return old(input)
  })
  const result = await loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test' })
  expect(result.recent_sent.sample_scope).toBe('owner_across_recipients')
  expect(result.recent_sent.examples.map(example => example.metadata.ref)).toEqual([refs[1], refs[3], refs[4]])
  expect(result.recent_sent.examples.every(example => example.pages[0].own_text === ownText)).toBe(true)
  expect(result.recent_sent.examples[0].provenance).toMatchObject({ purpose: 'owner_style_only', source_scope: 'current_authorized_own_outbound', recipient_facts: false, recipient_formality: false })
  const style = JSON.stringify(result.recent_sent)
  for (const privateText of ['PRIVATE_OTHER_PROFILE', 'PRIVATE_DETAIL_SUBJECT', 'PRIVATE_OTHER_SUBJECT', 'PRIVATE_COUNTERPART_QUOTE', 'other@contact.invalid']) expect(style).not.toContain(privateText)
  expect(result.counterpart.contact).toBeNull()
  expect(result.counterpart.companies).toEqual([])
  expect(result.counterpart.links).not.toContainEqual(expect.objectContaining({ url: 'https://unrelated.invalid/book' }))
  expect(result.conversation?.records.map(record => record.ref)).toEqual(['email_message:incoming'])
  expect(result.confirmed_profile).toBeNull()
  expect(result.recent_sent.read_selectors).not.toHaveProperty('participants')
  expect(result.recent_sent.continuation.token).toBe('global-older')
  expect(result.recent_sent.next_page).toBeNull()
  expect(result.recent_sent).toMatchObject({ next_read: { domain: 'email', direction: 'outbound', email_cursor: 'global-older' } })
  const global = state.read.mock.calls.filter(([call]) => call.intent.workspace.direction === 'outbound' && !call.intent.workspace.participants)
  expect(global.map(([call]) => call.intent.workspace.count)).toEqual([3, 2])
  expect(global.every(([call]) => call.toolBrokerSessionId === 'session' && call.requestedBy === 'owner')).toBe(true)
})

it.each(['revoked', 'test_sender'])('leaves style honestly empty when global Sent cannot supply current own sources: %s', async reason => {
  const old = state.read.getMockImplementation()!
  const ref = 'email_message:aaaaaaaa-aaaa-4aaa-8aaa-000000000111'
  state.roles.mockResolvedValueOnce(new Map([['alice@work.invalid', 'own']]))
    .mockResolvedValueOnce(new Map([['alice@work.invalid', 'own']]))
    .mockResolvedValue(reason === 'test_sender' ? new Map([['alice@work.invalid', 'test_sender']]) : new Map([['alice@work.invalid', 'own']]))
  state.sources.mockImplementation(async (_input, refs) => reason === 'revoked' ? [] : refs.includes(ref) ? [{ id: ref.slice('email_message:'.length), direction: 'outbound', from_email_norm: 'alice@work.invalid' }] : [])
  state.read.mockImplementation(async input => {
    const w = input.intent.workspace
    if (w.direction === 'outbound') return w.participants ? response([]) : response([{ ref }])
    if (w.read_mode === 'detail' && w.record_ref === ref) return response([{ ref, segments: [{ kind: 'own_text', quoted: false, confidence: 'high',
      text: 'This stale apparent own sample must not be used.', author: { email: 'alice@work.invalid', name: 'Alice' }, links: [] }] }])
    return old(input)
  })
  const result = await loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test' })
  expect(result.recent_sent).toMatchObject({ sample_scope: 'owner_across_recipients', status: 'no_current_own_text_samples', examples: [], coverage: { returned_count: 0, examined_message_count: 1 } })
  expect(result.recent_sent.continuation.token).toBeNull()
})

it('prefers readable exact-recipient own samples and never starts a global style lookup for them', async () => {
  const result = await loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test' })
  expect(result.recent_sent.sample_scope).toBe('exact_recipient')
  expect(result.recent_sent.examples).toHaveLength(3)
  expect(state.read.mock.calls.some(([call]) => call.intent.workspace.direction === 'outbound' && !call.intent.workspace.participants)).toBe(false)
  expect(result.recent_sent.next_page).toContain('recipient=recipient%40example.test')
})

it('walks past the newest bare mobile footer to an earlier genuine own signature', async () => {
  state.profile.default_signature_template = null
  const old = state.read.getMockImplementation()!
  state.read.mockImplementation(async input => {
    const w = input.intent.workspace
    if (w.direction === 'outbound' && !w.participants) return w.email_cursor
      ? response([{ ref: 'email_message:genuine-signature' }])
      : response([{ ref: 'email_message:mobile-signature' }], true, 'earlier-signature')
    if (w.read_mode === 'detail' && String(w.record_ref).endsWith('signature')) {
      const mobile = w.record_ref === 'email_message:mobile-signature'
      return response([{ ref: w.record_ref, segments: [{ kind: 'signature', quoted: false, confidence: 'high',
        author: { email: 'alice@work.invalid', name: 'Alice Example' }, links: [],
        text: mobile ? 'Sent from my mobile | Please excuse brevity, form and typos' : 'Liebe Grüße\nAlice Example' }] }])
    }
    return old(input)
  })
  const result = await loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test' })
  expect(result.me.signature).toBe('Liebe Grüße\nAlice Example')
  expect(result.me.signature_message_ref).toBe('email_message:genuine-signature')
  expect(result.me.signature).not.toMatch(/Sent from my/i)
})

it.each([false, true])('rejects a device-only own participant signature from direct text or a deferred span: deferred=%s', async deferred => {
  state.profile.default_signature_template = null
  const old = state.read.getMockImplementation()!
  const ref = 'email_message:incoming'
  const footer = 'Sent from my mobile | Please excuse brevity, form and typos'
  state.read.mockImplementation(async input => {
    const w = input.intent.workspace
    if (w.read_mode === 'thread') return response([{ ref, body_source: 'speaker_view', body_text: 'Ben: Please reply.', segments: [], participants: [
      { email: 'alice@work.invalid', name: 'Alice Example', signature: deferred
        ? { source: { message_ref: ref, span: [0, footer.length] } } : { text: footer, source: { message_ref: ref } }, links: [] }] }])
    if (deferred && w.read_mode === 'detail' && w.record_ref === ref) return response([{ ref, segments: [{ kind: 'quoted_signature', quoted: true,
      confidence: 'high', author: { email: 'alice@work.invalid', name: 'Alice Example' }, text: footer, start_char: 0, end_char: footer.length, links: [] }] }])
    if (w.direction === 'outbound' && !w.participants) {
      const unavailable = response([]); unavailable.result.read_adapter_meta.query_shape = 'email.deadline_unserved'; return unavailable
    }
    return old(input)
  })
  const result = await loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test' })
  expect(result.me.signature).toBeNull()
  expect(result.me.signature_source).toBe('unavailable')
})

it('keeps the canonical owner-style retry cursor when a later source page is unavailable', async () => {
  const old = state.read.getMockImplementation()!
  state.read.mockImplementation(async input => {
    const w = input.intent.workspace
    if (w.direction === 'outbound' && w.participants) return response([])
    if (w.direction === 'outbound' && !w.participants) {
      if (!w.email_cursor) return response([], true, 'retry-owner-page')
      const unavailable = response([])
      unavailable.result.read_adapter_meta.query_shape = 'email.deadline_unserved'
      return unavailable
    }
    return old(input)
  })
  const result = await loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test' })
  expect(result.recent_sent).toMatchObject({ sample_scope: 'owner_across_recipients', status: 'lookup_unavailable', examples: [],
    continuation: { token: 'retry-owner-page' }, coverage: { status: 'unavailable' },
    next_read: { domain: 'email', direction: 'outbound', email_cursor: 'retry-owner-page' } })
})


it('names a selected sent copy and never substitutes another message with the same subject', async () => {
  state.read.mockResolvedValueOnce(response([{ ref: 'email_message:sent-copy', direction: 'outbound', subject: 'TEST same subject' }]))
  await expect(loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', reply_message_id: 'sent-copy' }))
    .rejects.toMatchObject({ code: 'MAIL_COMPOSE_REPLY_UNAVAILABLE', message: expect.stringContaining('sent copy') })
  expect(state.read).toHaveBeenCalledTimes(1)
  expect(state.read.mock.calls[0][0].intent.workspace.record_ref).toBe('email_message:sent-copy')
})

it.each(['received-original', undefined])('reports a typed Sent-style deadline with reply source %s', async (replyMessageId) => {
  const fallback = state.read.getMockImplementation()!
  state.read.mockImplementation(async (input: any) => {
    const w = input.intent.workspace
    if (w.record_ref === 'email_message:received-original')
      return response([{ ref: w.record_ref, direction: 'inbound', from_email_norm: 'recipient@example.test', thread_ref: 'email_thread:incoming' }])
    if (w.direction === 'outbound') {
      const stopped = response([])
      Object.assign(stopped.result.read_adapter_meta, { query_shape: 'email.contact_sent_recency',
        read_outcome: { status: 'deadline', timeout_ms: 15000, retryable: false } })
      return stopped
    }
    return fallback(input)
  })
  await expect(loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test', reply_message_id: replyMessageId }))
    .rejects.toMatchObject({ code: 'MAIL_COMPOSE_CONTEXT_UNAVAILABLE', supporting_read_deadline: true,
      message: expect.stringMatching(/email\.contact_sent_recency.*15000 ms deadline.*This context read did not change a draft or send mail/) })
  expect(state.read.mock.calls.filter(([x]) => x.intent.workspace.record_ref === 'email_message:received-original')).toHaveLength(replyMessageId ? 1 : 0)
  expect(state.read.mock.calls.some(([x]) => x.intent.workspace.record_ref === 'email_message:sent-copy')).toBe(false)
})


it.each(['received-budget', undefined])('applies the configured 60-second budget to supporting email reads with reply source %s', async (replyMessageId) => {
  const fallback = state.read.getMockImplementation()!
  const observed: Array<{ domain: string; ref?: string; budget?: number }> = []
  state.read.mockImplementation(async (input: any) => {
    const w = input.intent.workspace
    observed.push({ domain: w.domain, ref: w.record_ref, budget: currentSupportingEmailReadBudgetMs() })
    if (w.record_ref === 'email_message:received-budget')
      return response([{ ref: w.record_ref, direction: 'inbound', from_email_norm: 'recipient@example.test', thread_ref: 'email_thread:incoming' }])
    return fallback(input)
  })
  await loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test', reply_message_id: replyMessageId })
  expect(observed.find(x => x.ref === 'email_message:received-budget')?.budget).toBeUndefined()
  const supportingReads = observed.filter(x => x.domain === 'email' && x.ref !== 'email_message:received-budget')
  expect(supportingReads.length).toBeGreaterThan(0)
  expect(supportingReads.every(x => x.budget === 60_000)).toBe(true)
  expect(observed.filter(x => x.domain !== 'email').every(x => x.budget === undefined)).toBe(true)
  expect(currentSupportingEmailReadBudgetMs()).toBeUndefined()
})


it.each([
  ['reply@example.test', ['reply@example.test'], 'reply@example.test', true],
  [' REPLY@example.test ', ['reply@example.test'], 'reply@example.test', true],
  ['sender@example.test', ['reply@example.test'], 'sender@example.test', true],
  [undefined, ['reply@example.test', 'second@example.test'], 'reply@example.test', true],
  ['second@example.test', ['reply@example.test', 'second@example.test'], 'second@example.test', true],
  [undefined, [], 'sender@example.test', true],
  ['foreign@example.test', ['reply@example.test'], null, false],
] as const)('validates the reply envelope for recipient %s and Reply-To %j', async (recipient, replyTo, expected, allowed) => {
  state.envelope = { from_addr: { email: 'sender@example.test' }, reply_to_addrs: replyTo.map(email => ({ email })) }
  const fallback = state.read.getMockImplementation()!
  state.read.mockImplementation(async input => input.intent.workspace.record_ref === 'email_message:original'
    ? response([{ ref: 'email_message:original', direction: 'inbound', from_email_norm: 'sender@example.test' }])
    : fallback(input))
  const result = loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient, reply_message_id: 'original' })
  if (allowed) expect((await result).recipient).toBe(expected)
  else {
    await expect(result).rejects.toMatchObject({ code: 'MAIL_COMPOSE_REPLY_RECIPIENT_MISMATCH' })
    expect(state.read.mock.calls.filter(([input]) => input.intent.workspace.record_ref === 'email_message:original')).toHaveLength(1)
    expect(state.read.mock.calls.some(([input]) => input.intent.workspace.read_mode === 'thread')).toBe(false)
  }
  expect(state.envelopeReads).toEqual([{ query: expect.stringMatching(/WHERE id=\? AND tenant_id=\?\s+AND user_id=\? AND deleted_at IS NULL/),
    values: ['original', 'tenant', 'owner'] }])
})

it('refuses a reply whose owner-scoped envelope is no longer available', async () => {
  state.envelope = null
  const fallback = state.read.getMockImplementation()!
  state.read.mockImplementation(async input => input.intent.workspace.record_ref === 'email_message:original'
    ? response([{ ref: 'email_message:original', direction: 'inbound', from_email_norm: 'sender@example.test' }])
    : fallback(input))
  await expect(loadMailComposeContext({ tenantId: 'tenant', userId: 'owner', recipient: 'sender@example.test', reply_message_id: 'original' }))
    .rejects.toMatchObject({ code: 'MAIL_COMPOSE_REPLY_UNAVAILABLE' })
  expect(state.read.mock.calls.filter(([input]) => input.intent.workspace.record_ref === 'email_message:original')).toHaveLength(1)
  expect(state.read.mock.calls.some(([input]) => input.intent.workspace.read_mode === 'thread')).toBe(false)
})

it('admits two context loads and starts the third in FIFO order after a slot is released', async () => {
  const releases: Array<() => void> = []
  const started: Array<() => void> = []
  const starts = Array.from({ length: 3 }, () => new Promise<void>(resolve => started.push(resolve)))
  let initialLoads = 0
  state.graphLoads.mockImplementation(async (...args: unknown[]) => {
    if (args.length > 1) return { reference: { id: 'graph-snapshot' } }
    const index = initialLoads++
    if (index < 3) {
      const gate = new Promise<void>(resolve => { releases[index] = resolve })
      started[index]!()
      await gate
    }
    return { reference: { id: 'graph-snapshot' } }
  })
  const input = { tenantId: 'tenant', userId: 'owner', recipient: 'recipient@example.test' }
  const first = loadMailComposeContext(input)
  const second = loadMailComposeContext(input)
  const third = loadMailComposeContext(input)
  await Promise.all([starts[0], starts[1]])
  expect(initialLoads).toBe(2)
  releases[0]!()
  const firstResult = await first
  await starts[2]
  releases[1]!()
  releases[2]!()
  const results = [firstResult, ...await Promise.all([second, third])]
  expect(results).toHaveLength(3)
  for (const result of results) {
    expect(result.recipient).toBe(input.recipient)
    expect(result.recent_sent.examples).toHaveLength(3)
    expect(result.conversation?.threads).toEqual(['email_thread:latest-inbound'])
    expect(result.phase_timings_ms.admission_ms).toEqual(expect.any(Number))
  }
})
