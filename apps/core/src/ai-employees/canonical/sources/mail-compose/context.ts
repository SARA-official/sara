import { projectCoverageCounts } from '../../glossary/modelView'
import { stripToolBrokerPagingForModel } from '../../../../toolbroker/ToolBrokerPageView'
import { withSupportingEmailReadBudget, withMailComposePriorMailRead } from '../../../../config/workspaceReadBudget'
import { sql } from 'kysely'
import { replyPrimaryAddresses, type ReplySource } from '../../../../services/outbound/drafts/messageReply'
import { ownIdentityService } from '../../../../services/OwnIdentityService'
import {
  composeAddressRole,
  readerComposeSegments,
  composeSpeakerSegments,
  composeWriterMessage,
  composeSourceSegments,
  loadAdmittedMailSources,
  ownComposeHead,
  ownComposeSignature,
  ownComposeSignatureCandidates,
  cleanOwnComposeSignatureText,
  ownedComposeLinks,
  type MailComposeUserProfile,
  type AdmittedMailSource,
  type OwnComposeSignatureContext,
} from './participants'
import { judgeDeviceFooterLines } from './signatureFooterJudgment'
import type { EmailThreadSegment } from '../../../../services/EmailThreadSegmenter'
import { getDatabase } from '../../../../config/database'
import { ToolBrokerService } from '../../../../toolbroker/ToolBrokerService'
import { ToolBrokerSessionService } from '../../../../toolbroker/ToolBrokerSessionService'
import { CapabilityGraphSnapshotService } from '../../../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { ToolBrokerError } from '../../../../toolbroker/errors/ToolBrokerError'
import { loadCanonicalWorkspaceIdentityBlock } from '../../promptContext'
import { loadMailComposeSettings, DEFAULT_SUPPORTING_READ_TIMEOUT_MS, normalizeMailComposeRecipient } from './settings'

/** Profile navigation stays with Core/UI; all admitted Sent evidence and coverage remain model-visible. */
export function mailSentEvidenceForModel(sent: Record<string, unknown>): unknown {
  const { next_page: _profileNavigation, next_read: _nativeReadArguments, ...evidence } = sent
  return stripToolBrokerPagingForModel(evidence)
}

export interface MailComposeInput {
  tenantId: string
  userId: string
  recipient?: string
  intent?: string
  subject?: string
  reply_message_id?: string
  email_cursor?: string
  sessionId?: string
  runId?: string
  chatThreadId?: string
  onMailRead?: (result: string) => void
  additionalRecipients?: string[]
  checkAccess?: () => Promise<void>
  onContextAdmission?: (waitMs: number) => void
}

export { MailComposeError } from './errors'
import { MailComposeError } from './errors'

const record = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}

/** Reads remain on the canonical Broker, including mailbox ownership, AI exclusions and paging. */
// Bound independent source loads; the request owns one Broker run for every object/page. Fanning out reads
// at once exceeds the Core pool (10 on Demo) and the later reads die with "timeout exceeded when trying to connect"
// (Demo, 2026-11-13 21:12Z: 23 reads in one ms, 23 PROVIDER_REQUEST_FAILED). Bounded, in order, nothing skipped.
const COMPOSE_READ_CONCURRENCY = 4
async function mapBounded<T, R>(items: readonly T[], fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    for (let index = next++; index < items.length; index = next++) results[index] = await fn(items[index]!, index)
  }
  await Promise.all(Array.from({ length: Math.min(COMPOSE_READ_CONCURRENCY, items.length) }, worker))
  return results
}

// Transfer occupied slots directly to the oldest waiter; no context is skipped.
let activeContextLoads = 0
const waitingContextLoads: Array<() => void> = []

export async function loadMailComposeContext(input: MailComposeInput, db = getDatabase()) {
  const admissionStartedAt = performance.now()
  if (activeContextLoads < 2) activeContextLoads++
  else await new Promise<void>(resolve => waitingContextLoads.push(resolve))
  const admissionMs = Math.round(performance.now() - admissionStartedAt)
  try {
    input.onContextAdmission?.(admissionMs)
    return await loadAdmittedContext(input, db, admissionMs)
  } finally {
    const next = waitingContextLoads.shift()
    if (next) next()
    else activeContextLoads--
  }
}

async function loadAdmittedContext(input: MailComposeInput, db: ReturnType<typeof getDatabase>, admissionMs: number) {
  const contextStartedAt = performance.now()
  const phaseTimings: Record<string, number> = { admission_ms: admissionMs }
  const measured = async <T>(phase: string, operation: () => Promise<T>): Promise<T> => {
    const startedAt = performance.now()
    try { return await operation() }
    finally { phaseTimings[phase] = Math.round(performance.now() - startedAt) }
  }
  const settingsRead = loadMailComposeSettings(input, db)
  const supportingContext = measured('supporting_ms', () => Promise.all([
    settingsRead,
    loadCanonicalWorkspaceIdentityBlock(input.tenantId, input.userId),
    sql<MailComposeUserProfile & { timezone: string | null }>`
      SELECT full_name, display_name, email, linkedin_profile_url, personal_website, other_personal_links,
        base_communication_tone, default_signature_template, language, timezone FROM user_profiles
      WHERE tenant_id=${input.tenantId} AND user_id=${input.userId}
    `.execute(db),
    ownIdentityService.getAddressRoles(input.tenantId, input.userId),
  ])).then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
  const graphs = new CapabilityGraphSnapshotService(db)
  const graph = await measured('capability_graph_ms', () => graphs.getCurrentSnapshot(input.tenantId))
    .catch(() => { throw new MailComposeError('MAIL_COMPOSE_CONTEXT_UNAVAILABLE', 'The canonical capability snapshot is unavailable.') })
  const session = await measured('broker_session_ms', () => new ToolBrokerSessionService(db).startOrReuse({
    tenantId: input.tenantId, agentSessionId: input.sessionId ?? null,
    capabilityGraphSnapshotId: graph.reference.id,
    chatThreadId: input.chatThreadId ?? null, goal: 'Read recipient-specific context for an unsent mail draft',
  }))
  const brokerSessionId = session.session?.id
  if (typeof brokerSessionId !== 'string' || !brokerSessionId)
    throw new MailComposeError('MAIL_COMPOSE_CONTEXT_UNAVAILABLE', 'The canonical mail context session is unavailable.')
  // A compose load pins one existing immutable capability graph, just like a Chat turn.
  // Reuse that resolved value through the Broker's existing graph port only within this load;
  // live rollout, session, source, mailbox, tenant and AI-usage checks still run on every read.
  const broker = new ToolBrokerService(db, undefined, undefined, undefined, undefined, undefined, {
    getCurrentSnapshot: tenantId => tenantId === input.tenantId ? Promise.resolve(graph) : graphs.getCurrentSnapshot(tenantId),
    getSnapshotById: (tenantId, id) => tenantId === input.tenantId && id === graph.reference.id
      ? Promise.resolve(graph) : graphs.getSnapshotById(tenantId, id),
  })
  return broker.readWorkspaceRequest({
    tenantId: input.tenantId, requestedBy: input.userId,
    agentSessionId: input.sessionId ?? null, agentSessionRunId: input.runId ?? null,
    capabilityGraphSnapshotId: graph.reference.id, chatThreadId: input.chatThreadId ?? null,
    toolBrokerSessionId: brokerSessionId, surface: 'api',
  }, async requestRead => {
  const configuredSettings = await settingsRead
  const supportingTimeoutMs = configuredSettings.supporting_read_timeout_ms ?? DEFAULT_SUPPORTING_READ_TIMEOUT_MS
  let activeReads = 0
  const waitingReads: Array<() => void> = []
  const readDescription = (workspace: Record<string, unknown>) => {
    const domain = typeof workspace.domain === 'string' ? workspace.domain : 'unknown'
    const mode = typeof workspace.read_mode === 'string' ? workspace.read_mode : 'list'
    const direction = workspace.direction === 'outbound' ? ', outbound' : ''
    const participant = Array.isArray(workspace.participants) && workspace.participants.length ? ', recipient-filtered' : ''
    return `workspace ${domain}, ${mode} read${direction}${participant}`
  }
  const read = async (workspace: Record<string, unknown>, allowUnavailable = false) => {
    // Reserve the FIFO slot before creating a supporting-read deadline. A reference batch
    // occupies one slot; every continuation returns through this same queue.
    if (activeReads < COMPOSE_READ_CONCURRENCY) activeReads++
    else await new Promise<void>(resolve => waitingReads.push(resolve))
    try {
      await input.checkAccess?.()
      phaseTimings.first_broker_offset_ms ??= Math.round(performance.now() - contextStartedAt)
      const supportingMailRead = workspace.domain === 'email' &&
        !(workspace.read_mode === 'detail' && workspace.record_ref === `email_message:${input.reply_message_id}`)
      const executeRead = () => requestRead(workspace)
      const executeWithBudget = () => supportingMailRead ? withSupportingEmailReadBudget(supportingTimeoutMs, executeRead) : executeRead()
      // Every compose caller shares this loader. Sent samples omit read_mode and use the canonical list default.
      // Classify that default here too; optional history is not a search answer asserting absence.
      const priorCorrespondence = workspace.domain === 'email' && (workspace.read_mode ?? 'list') === 'list' &&
        Array.isArray(workspace.participants) && workspace.participants.length > 0
      const output = await (priorCorrespondence ? withMailComposePriorMailRead(executeWithBudget) : executeWithBudget()).catch(error => {
        if (!(error instanceof ToolBrokerError)) throw error
        throw new MailComposeError('MAIL_COMPOSE_CONTEXT_UNAVAILABLE',
          `The canonical ${readDescription(workspace)} was refused (${error.code}). This context read did not change a draft or send mail. Any existing draft remains available.`,
          error.code === 'AUTHORIZATION_DENIED' ? 403 : 422)
      })
      phaseTimings.last_broker_offset_ms = Math.round(performance.now() - contextStartedAt)
      const referencePages = (output as typeof output & { reference_pages?: Array<{ref: string; output: typeof output}> }).reference_pages
      if (referencePages) {
        const pages = referencePages.map(item => ({ ref: item.ref,
          page: acceptReadOutput(item.output, { ...workspace, [workspace.thread_refs ? 'thread_ref' : 'record_ref']: item.ref }, allowUnavailable) }))
        return { ...pages[0]!.page, reference_pages: pages }
      }
      return { ...acceptReadOutput(output, workspace, allowUnavailable), reference_pages: undefined }
    } finally {
      const next = waitingReads.shift()
      if (next) next() // Transfer the occupied slot directly to the oldest waiter.
      else activeReads--
    }
  }
  const acceptReadOutput = (output: Awaited<ReturnType<typeof requestRead>>, workspace: Record<string, any>, allowUnavailable: boolean) => {
    const result = output.result
    if (workspace.domain === 'email') input.onMailRead?.(JSON.stringify(output))
    const meta = result.read_adapter_meta
    const supportingDeadline = workspace.domain === 'email' && ['deadline', 'timed_out'].includes(meta?.read_outcome?.status ?? '')
    if (!meta || supportingDeadline || (!allowUnavailable && (meta.predicate_facts?.executed === null || meta.predicate_facts?.unserved_fields?.length || meta.query_shape?.endsWith('_unavailable') || meta.query_shape?.endsWith('.deadline_unserved') || ['deadline', 'timed_out'].includes(meta.read_outcome?.status ?? '')))) {
      const outcome = meta?.read_outcome
      const shape = meta?.query_shape ?? `${workspace.domain}.${workspace.read_mode ?? 'list'}`
      const purpose = workspace.domain === 'email' && workspace.direction === 'outbound'
        ? workspace.participants ? 'Sent-style sample for the recipient' : 'supporting Sent-mail history' : 'context read'
      const reason = ['deadline', 'timed_out'].includes(outcome?.status ?? '')
        ? `stopped at its ${outcome?.timeout_ms ?? 'unknown'} ms deadline`
        : 'could not serve the complete authorized context'
      const refusal = new MailComposeError('MAIL_COMPOSE_CONTEXT_UNAVAILABLE',
        `The canonical ${purpose} (${readDescription(workspace)}; ${shape}) ${reason}. The selected reply source was not changed. This context read did not change a draft or send mail. Any existing draft remains available. Retry explicitly, or narrow the recipient/date range of the missing read; do not use shorter context silently.`)
      refusal.supporting_read_deadline = supportingDeadline
      throw refusal
    }
    return { records: result.records.map(record), meta, broker_run_id: output.broker_run_id }
  }

  // Exhaust every body/thread page. A missing cursor or malformed fragment is a visible failure,
  // never permission to write from an undisclosed partial conversation.
  const readAllPages = async (workspace: Record<string, unknown>, cursorField = 'email_cursor', firstPage?: Awaited<ReturnType<typeof read>>) => {
    const records: Array<Record<string, any>> = []
    const receipts: unknown[] = []
    let cursor: string | undefined
    let coverageGap = false
    const fragments: Array<{ref: unknown; total: number; offset: number; text: string}> = []
    const acceptRecord = (item: Record<string, any>) => {
      if (!item.content_fragment) { records.push(item); return }
      const part = record(item.content_fragment)
      if (typeof part.text !== 'string' || !Number.isSafeInteger(part.offset) || !Number.isSafeInteger(part.end) ||
        !Number.isSafeInteger(part.total) || part.offset < 0 || part.end <= part.offset || part.end > part.total ||
        Array.from(part.text).length !== part.end - part.offset)
        throw new MailComposeError('MAIL_COMPOSE_CONTEXT_FRAGMENT_INVALID', 'Mail context has invalid JSON fragment coordinates.')
      // An outer byte response may contain a native record fragment. Keep unfinished streams
      // while recursively unwrapping that response; later wire pages may carry either layer.
      const pending = part.offset === 0 ? {ref:item.ref,total:part.total,offset:0,text:''}
        : [...fragments].reverse().find(frame => frame.ref === item.ref && frame.total === part.total && frame.offset === part.offset)
      if (!pending) throw new MailComposeError('MAIL_COMPOSE_CONTEXT_FRAGMENT_INVALID', 'Mail context could not be reassembled completely.')
      if (part.offset === 0) fragments.push(pending)
      pending.text += part.text; pending.offset = part.end
      if (part.end !== part.total) return
      fragments.splice(fragments.indexOf(pending),1)
      const decoded = JSON.parse(pending.text)
      if (Array.isArray(decoded.records)) decoded.records.map(record).forEach(acceptRecord)
      else if (typeof item.ref === 'string' && decoded.ref === item.ref) acceptRecord(record(decoded))
      else throw new MailComposeError('MAIL_COMPOSE_CONTEXT_FRAGMENT_INVALID', 'Mail context has no complete matching record.')
    }
    const seen = new Set<string>()
    do {
      const page = firstPage ?? await read({ ...workspace, ...(cursor ? { [cursorField]: cursor } : {}) })
      firstPage = undefined
      receipts.push(page.meta)
      page.records.forEach(acceptRecord)
      cursor = page.meta.continuation.token ?? undefined
      if (page.meta.coverage.has_more && !cursor) {
        // Knowledge has_more also describes omissions in the stored projection, not only
        // unread pages. Exhaust every issued page; never invent a cursor for lost content.
        if (workspace.domain === 'knowledge') { coverageGap = true; break }
        throw new MailComposeError('MAIL_COMPOSE_CONTEXT_INCOMPLETE', 'More mail context exists without a readable continuation.')
      }
      if (cursor && seen.has(cursor)) throw new MailComposeError('MAIL_COMPOSE_CONTEXT_STALLED', 'Mail context continuation repeated.')
      if (cursor) seen.add(cursor)
    } while (cursor)
    if (fragments.length) throw new MailComposeError('MAIL_COMPOSE_CONTEXT_INCOMPLETE', 'Mail context ended inside a content fragment.')
    // The broker owns the unchanged read receipts/cursors. Remove transport state only
    // after every issued page and content fragment was consumed; source text stays complete.
    const visible = stripToolBrokerPagingForModel({ records, read_adapter_meta: { receipts } }) as {
      records: typeof records; read_adapter_meta: { receipts: unknown[] }
    }
    return { records: visible.records, receipts: visible.read_adapter_meta.receipts.map(receipt => {
      if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return receipt
      const item = receipt as Record<string, unknown>
      return item.coverage && typeof item.coverage === 'object' && !Array.isArray(item.coverage)
        ? { ...item, coverage: projectCoverageCounts(item.coverage as Record<string, unknown>) } : item
    }), coverage_gap: coverageGap }
  }
  const completeDetailPages = new Map<string, ReturnType<typeof readAllPages>>()
  const readAll = (workspace: Record<string, unknown>, cursorField = 'email_cursor', firstPage?: Awaited<ReturnType<typeof read>>) => {
    const ref = workspace.domain === 'email' && workspace.read_mode === 'detail' && !workspace.email_cursor &&
      typeof workspace.record_ref === 'string' ? workspace.record_ref : null
    if (ref && completeDetailPages.has(ref)) return completeDetailPages.get(ref)!
    const pages = readAllPages(workspace, cursorField, firstPage)
    if (ref) completeDetailPages.set(ref, pages)
    return pages
  }
  const readAllReferences = async (workspace: Record<string, any>, refs: string[]) => {
    if (!refs.length) return []
    const key = workspace.read_mode === 'thread' ? 'thread_refs' : 'record_refs'
    const referenceKey = workspace.read_mode === 'thread' ? 'thread_ref' : 'record_ref'
    const missing = [...new Set(workspace.read_mode === 'detail' ? refs.filter(ref => !completeDetailPages.has(ref)) : refs)]
    const firstPages = async () => {
      const batch = await read({ ...workspace, [key]: missing })
      if (!batch.reference_pages || batch.reference_pages.length !== missing.length ||
          batch.reference_pages.some((item, index) => item.ref !== missing[index]))
        throw new MailComposeError('MAIL_COMPOSE_CONTEXT_INCOMPLETE', 'The canonical reference list did not return every requested first page in order.')
      return new Map(batch.reference_pages.map(item => [item.ref, { ...item.page, reference_pages: undefined }]))
    }
    if (workspace.read_mode === 'detail') {
      if (missing.length) {
        // Publish every promise synchronously, before the batch can yield to an overlapping
        // signature/style list. Consumers share complete pages and ordered receipts per ref.
        const reservations = missing.map(ref => {
          let resolve!: (value: Awaited<ReturnType<typeof readAllPages>>) => void
          let reject!: (reason: unknown) => void
          const pages = new Promise<Awaited<ReturnType<typeof readAllPages>>>((yes, no) => { resolve = yes; reject = no })
          completeDetailPages.set(ref, pages)
          void pages.catch(() => {})
          return { ref, resolve, reject }
        })
        void firstPages().then(pages => mapBounded(reservations, async ({ ref, resolve, reject }) => {
          try { resolve(await readAllPages({ ...workspace, record_ref: ref }, 'email_cursor', pages.get(ref))) }
          catch (error) { reject(error) }
        })).catch(error => { for (const reservation of reservations) reservation.reject(error) })
      }
      return mapBounded(refs, ref => completeDetailPages.get(ref)!)
    }
    const pages = await firstPages()
    return mapBounded(refs, ref => readAll({ ...workspace, [referenceKey]: ref }, 'email_cursor', pages.get(ref)))
  }
  const loadReply = async () => {
    if (!input.reply_message_id) return null
    const reply = await readAll({ domain: 'email', answer_contract: 'fact', read_mode: 'detail', record_ref: `email_message:${input.reply_message_id}`, count: 1 })
    if (!reply.records.length)
      throw new MailComposeError('MAIL_COMPOSE_REPLY_UNAVAILABLE', 'The selected reply source is not currently readable. This context read did not change a draft or send mail. Any existing draft remains available.')
    if (reply.records[0]?.direction !== 'inbound') {
      const reason = reply.records[0]?.direction === 'outbound'
        ? 'The selected source is a sent copy.' : 'The selected source is not identified as a received message.'
      throw new MailComposeError('MAIL_COMPOSE_REPLY_UNAVAILABLE',
        `${reason} Select the received original with its receiving account and thread; the same subject alone does not identify it. This context read did not change a draft or send mail. Any existing draft remains available.`)
    }
    // Read only envelope fields after Broker admission; ownership and deletion still apply.
    const envelope = await sql<Pick<ReplySource, 'from_addr' | 'reply_to_addrs'>>`
      SELECT from_addr, reply_to_addrs FROM email_message
      WHERE id=${input.reply_message_id} AND tenant_id=${input.tenantId}
        AND user_id=${input.userId} AND deleted_at IS NULL
    `.execute(db)
    const source = envelope.rows[0]
    if (!source)
      throw new MailComposeError('MAIL_COMPOSE_REPLY_UNAVAILABLE', 'The selected reply source is no longer available.')
    const replyPrimary = replyPrimaryAddresses(source)
    // Reply-To is the default, but explicitly replying to From remains supported.
    const replySenders = replyPrimaryAddresses({ from_addr: source.from_addr, reply_to_addrs: null })
    return { reply, replyPrimary, replySenders }
  }
  let replyPromise: ReturnType<typeof loadReply> | undefined
  const startReply = () => replyPromise ??= loadReply()
  // With no explicit recipient, the admitted reply envelope remains the only authority.
  const address = input.recipient ?? (await startReply())?.replyPrimary[0]?.email
  if (typeof address !== 'string' || !address.trim())
    throw new MailComposeError('MAIL_COMPOSE_RECIPIENT_REQUIRED', 'Select the recipient before composing.')
  const recipient = normalizeMailComposeRecipient(address)
  const supporting = await supportingContext
  if (!supporting.ok) throw supporting.error
  const [settings, identity, profile, addressRoles] = supporting.value
  const userProfile: Partial<MailComposeUserProfile> = profile.rows[0] ?? {}
  const globalSentPages = new Map<string, ReturnType<typeof read>>()
  const globalSentPage = (cursor?: string, count = 3) => {
    const key = JSON.stringify([cursor ?? null, count])
    let page = globalSentPages.get(key)
    if (!page) {
      page = read({ domain: 'email', answer_contract: 'list', direction: 'outbound', order_by: 'newest_first', count,
        ...(cursor ? { email_cursor: cursor } : {}) }, true)
      globalSentPages.set(key, page)
    }
    return page
  }
  // Discover actual recent correspondence in either participant role, not just a Sent thread.
  // The canonical verify shape returns thread refs; it never ranks or guesses a topic from intent.
  const threadSelectors = { domain: 'email', answer_contract: 'verify', read_mode: 'list',
    participants: [{ email: recipient, role: 'any' }], order_by: 'newest_first', count: 12 }
  // Start the common three-message style sample while the complete conversation bodies load.
  // If no readable conversation exists, continue from its cursor to twelve; no selected Sent
  // message is fetched twice and the canonical continuation remains complete.
  const earlySentSelectors = { domain: 'email', answer_contract: 'list', direction: 'outbound',
    participants: [{ email: recipient, role: 'recipient' }], order_by: 'newest_first', count: 3 }
  const loadSentExamples = async (records: Array<Record<string, any>>) => {
    if (records.some(item => item.content_fragment))
      throw new MailComposeError('MAIL_COMPOSE_CONTEXT_INCOMPLETE', 'The recent Sent metadata page requires content reassembly before composing.')
    if (records.some(item => typeof item.ref !== 'string'))
      throw new MailComposeError('MAIL_COMPOSE_CONTEXT_INVALID', 'A Sent example has no readable message reference.')
    const details = await readAllReferences({ domain: 'email', answer_contract: 'fact', read_mode: 'detail', count: 1 }, records.map(item => item.ref))
    return records.map((item, index) => {
      const detail = details[index]!
      if (!detail.records.length) throw new MailComposeError('MAIL_COMPOSE_CONTEXT_UNAVAILABLE', 'A selected Sent example is no longer readable.')
      return { metadata: item, pages: detail.records, receipts: detail.receipts }
    })
  }
  const loadCalendar = () => measured('calendar_ms', async () => {
    const start = new Date(), end = new Date(start.getTime() + 21 * 24 * 60 * 60 * 1000)
    const timeRange = { start: start.toISOString(), end: end.toISOString() }
    const timezone = profile.rows[0]?.timezone || 'Europe/Vienna'
    try {
      const page = await read({ domain: 'calendar', answer_contract: 'fact', read_mode: 'range',
        time_range: timeRange, count: 1,
        filters: { intent: 'availability', timezone, include_all_day: true } }, true)
      const availability = page.records[0]
      if (!availability || !Array.isArray(availability.free_ranges))
        return { status: 'unavailable', range: timeRange, timezone,
          reason: 'The calendar read did not supply a complete availability aggregate.', receipts: [{ ...page.meta, coverage: projectCoverageCounts({ ...page.meta.coverage }) }] }
      return { ...availability, receipts: [{ ...page.meta, coverage: projectCoverageCounts({ ...page.meta.coverage }) }],
        instruction: 'These slots are derived only from the stored copy. Report account sync ages/staleness when proposing slots; never claim a live calendar check. Propose only within supplied free_ranges, and no slots if coverage_complete is false. Respect the owner and recipient working hours where evidenced.' }
    } catch (error) {
      if (!(error instanceof MailComposeError) || error.status === 403) throw error
      return { status: 'unavailable', range: timeRange, timezone, reason: error.message, receipts: [] }
    }
  })

  const knowledgeRead = async (selectors: Record<string, unknown>) => {
    try {
      const page = await readAll(
        { domain: 'knowledge', answer_contract: 'fact', read_mode: 'object', ...selectors },
        'knowledge_cursor'
      )
      return { status: page.coverage_gap ? 'partial' as const : 'read' as const, ...page,
        ...(page.coverage_gap ? { reason: 'All issued stored-page continuations were read. The knowledge reader still reports a coverage gap without a continuation; its receipts describe the missing source/projection coverage. Do not claim complete knowledge or invent missing facts.' } : {}) }

    } catch (error) {
      if (
        !(error instanceof MailComposeError) ||
        error.code !== 'MAIL_COMPOSE_CONTEXT_UNAVAILABLE' ||
        error.status === 403
      )
        throw error
      return { status: 'unavailable' as const, records: [], receipts: [], reason: error.message }
    }
  }
  const loadCounterpartKnowledge = (contact: Record<string, any> | null | undefined) => measured('counterpart_knowledge_ms', async () => {
    const companyNames = [...new Set<string>((Array.isArray(contact?.companies) ? contact.companies : [])
      .map((company: any) => company.name)
      .filter((name: unknown): name is string => typeof name === 'string' && Boolean(name.trim())))]
    const [contactKnowledge, companies] = await Promise.all([
      contact?.record_type === 'external_contact' && contact.crm_contact === false
        ? Promise.resolve({ status: 'unavailable' as const, records: [], receipts: [],
            reason: 'Only a synchronized external contact source was resolved. Its complete admitted facts remain in recipient context; no CRM person or contact wiki identity was inferred.' })
        : knowledgeRead({ object_type: 'contact', ...(contact?.ref ? { record_ref: contact.ref } : { name: recipient }) }),
      Promise.all(companyNames.map(async name => ({ name, knowledge: await knowledgeRead({ object_type: 'company', name }) }))),
    ])
    return { contact: contactKnowledge, companies }
  })
  const contactPromise = measured('contact_ms', () => readAll({ domain: 'contact', answer_contract: 'fact', read_mode: 'by_email', email: recipient, count: 25 }, 'contact_cursor')
    .then(async matches => {
      if (matches.records.length > 1) throw new MailComposeError('MAIL_COMPOSE_CONTACT_AMBIGUOUS', 'More than one contact holds this address; choose a contact before composing.')
      const match = matches.records[0]
      // The canonical source reader already paged and authorized this synchronized record.
      // Its UUID identifies an external source, never a CRM person/detail reference.
      if (match?.record_type === 'external_contact' && match.crm_contact === false) return match
      if (match && ['ref', 'record_version', 'display_name', 'first_name', 'last_name', 'nickname', 'formality',
        'emails', 'phone', 'companies', 'created_at', 'updated_at'].every(field => Object.hasOwn(match, field))) return match
      return match?.ref
        ? (await readAll({ domain: 'contact', answer_contract: 'fact', read_mode: 'detail', record_ref: match.ref, count: 1 }, 'contact_cursor')).records[0] ?? null
        : null
    }))
  // Complete the contact lookup before mail reads can occupy the run's connections.
  const contact = await contactPromise
  const recentThreadsPromise = measured('thread_discovery_ms', () => read(threadSelectors))
  void recentThreadsPromise.catch(() => {})
  const earlySentPromise = measured('sent_ms', () => read({ ...earlySentSelectors,
    ...(input.email_cursor ? { email_cursor: input.email_cursor } : {}) })
    .then(async page => ({ page, examples: await loadSentExamples(page.records) })))
  void earlySentPromise.catch(() => {})
  void startReply().catch(() => {})
  const threadContextPromise = recentThreadsPromise.then(async recentThreads => {
    const replyData = await startReply()
    const reply = replyData?.reply ?? null
    if (replyData && ![...replyData.replyPrimary, ...replyData.replySenders].some(item => normalizeMailComposeRecipient(item.email) === recipient))
      throw new MailComposeError('MAIL_COMPOSE_REPLY_RECIPIENT_MISMATCH', 'The reply recipient must match an original Reply-To address or sender.')
    const refs = [...new Set([reply?.records[0]?.thread_ref,
      ...recentThreads.records.map(item => item.ref)].filter((ref): ref is string =>
        typeof ref === 'string' && ref.startsWith('email_thread:')))]
    const threadPages = await measured('thread_bodies_ms', () => readAllReferences({
      domain: 'email', answer_contract: 'list', read_mode: 'thread', order_by: 'oldest_first',
    }, refs))
    return { recentThreads, refs, threadPages, reply }
  })
  void threadContextPromise.catch(() => {})
  // After contact resolution, discovery, recipient Sent, reply and supporting reads share the same FIFO.
  if (!userProfile.default_signature_template?.trim() && [...addressRoles.values()].includes('own')) {
    const signatureDetails = globalSentPage().then(async page => {
      // Keep unavailable-page and malformed-reference handling with the existing consumers.
      if (page.meta.predicate_facts?.executed === null || page.meta.predicate_facts?.unserved_fields?.length ||
        page.meta.query_shape?.endsWith('_unavailable') || page.meta.query_shape?.endsWith('.deadline_unserved') ||
        ['deadline', 'timed_out'].includes(page.meta.read_outcome?.status ?? '') ||
        page.records.some(item => typeof item.ref !== 'string')) return
      await readAllReferences({ domain: 'email', answer_contract: 'fact', read_mode: 'detail', count: 1 }, page.records.map(item => item.ref))
    })
    void signatureDetails.catch(() => {})
  }
  const counterpartKnowledgePromise = contactPromise.then(loadCounterpartKnowledge)
  void counterpartKnowledgePromise.catch(() => {})
  const calendarPromise = loadCalendar()
  void calendarPromise.catch(() => {})
  let [{ recentThreads, refs, threadPages, reply }, earlySentResult] = await Promise.all([
    threadContextPromise, earlySentPromise,
  ])

  const admitted = [
    ...threadPages.flatMap((page) => page.records),
    ...(reply?.records ?? []),
    ...earlySentResult.examples.flatMap((example) => example.pages),
  ]
  const participantCards = admitted.flatMap(item => Array.isArray(item.participants) ? item.participants : [])
    .filter(card => card && typeof card.email === 'string')
  const cardLinks = (card: any) => (Array.isArray(card.links) ? card.links : [])
    .filter((link: any) => link && typeof link.url === 'string' && ['booking','linkedin','website','phone'].includes(link.kind))
    .map((link: any) => ({ url: link.url, kind: link.kind,
      owner: { email: card.email, name: card.name ?? null, role: composeAddressRole(card.email, addressRoles)! } }))
  const sourceByRef = new Map<string, AdmittedMailSource>()
  const segmentByRef = new Map<string, EmailThreadSegment[]>()
  const readerSegmentRefs = new Set<string>()
  const loadSources = async (items: Array<Record<string, any>>) => {
    for (const item of items) {
      if (segmentByRef.has(item.ref)) continue
      let segments = readerComposeSegments(item.segments)
      if (!segments && item.body_source === 'speaker_view') {
        // Lean thread ranges use the participant card for the head. Reply/style details already
        // provide full segments; do not re-read every thread message or parse Format F.
        readerSegmentRefs.add(item.ref)
        continue
      }
      if (segments) {
        segmentByRef.set(item.ref, segments)
        readerSegmentRefs.add(item.ref)
      }
    }
    const missing = items.filter(
      (item) => typeof item.ref === 'string' && !segmentByRef.has(item.ref) && !readerSegmentRefs.has(item.ref)
    )
    await input.checkAccess?.()
    for (const row of await loadAdmittedMailSources(
      input,
      missing.map((item) => item.ref),
      db
    ))
      sourceByRef.set(`email_message:${row.id}`, row)
    const sources = [...sourceByRef.values()]
    for (const [ref, row] of sourceByRef)
      if (!readerSegmentRefs.has(ref))
        segmentByRef.set(ref, composeSourceSegments(row, sources, addressRoles))
  }
  await measured('speaker_sources_ms', () => loadSources(admitted))
  if (reply) reply = { ...reply, records: reply.records.map(item => composeWriterMessage(item, segmentByRef.get(item.ref) ?? [], addressRoles)) }
  const latestOwnSignature = async (): Promise<OwnComposeSignatureContext | null> => {
    if (userProfile.default_signature_template?.trim()) return null
    if (![...addressRoles.values()].includes('own')) return { text: null, segments: [], message_ref: null,
      source: 'own_identity_unknown', lookup: { global_status: 'not_attempted', scope: 'own_identity_unknown' } }
    const footerJudgments = new Map<string, Promise<ReadonlySet<string>>>()
    const signatureFooterLines = async (texts: string[]): Promise<ReadonlySet<string>> => {
      const lines = [...new Set(texts.flatMap(text => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)))]
      const newLines = lines.filter(line => !footerJudgments.has(line))
      if (newLines.length) {
        const judgment = (async () => {
          await input.checkAccess?.()
          return judgeDeviceFooterLines(input, newLines)
        })()
        for (const line of newLines) footerJudgments.set(line, judgment)
      }
      const judgments = await Promise.all(lines.map(line => footerJudgments.get(line)!))
      return new Set(lines.filter((line, index) => judgments[index]!.has(line)))
    }
    const signatureFromSegments = async (segments: EmailThreadSegment[]) => {
      const texts = ownComposeSignatureCandidates(segments, addressRoles).map(candidate => candidate.text)
      return ownComposeSignature(segments, addressRoles, userProfile, await signatureFooterLines(texts))
    }
    const receipts: unknown[] = []
    const unavailable = async (reason: string): Promise<OwnComposeSignatureContext> => {
      const candidates = await Promise.all([...segmentByRef.entries()].map(async ([ref, segments]) => ({ ref, segments, text: await signatureFromSegments(segments),
        date: Math.max(0, ...segments.filter(segment => !segment.quoted && composeAddressRole(segment.author.email, addressRoles) === 'me')
          .map(segment => segment.sent_at ? new Date(segment.sent_at).getTime() : 0)) })))
      const selected = candidates.filter(item => item.text).sort((a, b) => b.date - a.date)[0]
      let card = null
      let cardText = null
      if (!selected) {
        for (const candidate of participantCards) {
          if (composeAddressRole(candidate.email, addressRoles) !== 'me') continue
          const text = candidate.signature?.text
          if (typeof text === 'string') {
            cardText = cleanOwnComposeSignatureText(text, { email: candidate.email, name: candidate.name ?? null },
              addressRoles, userProfile, await signatureFooterLines([text]))
          }
          if (cardText || typeof candidate.signature?.source?.message_ref === 'string' && Array.isArray(candidate.signature.source.span)) {
            card = candidate
            break
          }
        }
      }
      if (card && !cardText) {
        const ref=card.signature.source.message_ref,span=card.signature.source.span
        if (!admitted.some(item=>item.ref===ref) || !Array.isArray(span) || span.length!==2 ||
          !span.every(Number.isSafeInteger) || span[0]<0 || span[1]<=span[0])
          throw new MailComposeError('MAIL_COMPOSE_CONTEXT_UNAVAILABLE','The signature reference has no admitted source and valid span.')
        const detail=await readAll({domain:'email',answer_contract:'fact',read_mode:'detail',record_ref:ref,count:1})
        receipts.push(...detail.receipts)
        const full=detail.records.find(item=>item.ref===ref && readerComposeSegments(item.segments)!==null)?.segments
        if (!Array.isArray(full)) throw new MailComposeError('MAIL_COMPOSE_CONTEXT_UNAVAILABLE','The referenced signature source is no longer readable.')
        const text=full.map(segment=>segment.text).join('')
        const covered=full.filter(segment=>segment.end_char>span[0]&&segment.start_char<span[1])
        if(span[1]>text.length || !covered.length || covered.some(segment=>
          !['signature','quoted_signature'].includes(segment.kind) || segment.confidence!=='high' ||
          composeAddressRole(segment.author.email,addressRoles)!=='me'))
          throw new MailComposeError('MAIL_COMPOSE_CONTEXT_UNAVAILABLE','The referenced signature is not confidently owned by this user.')
        const signatureText = text.slice(span[0], span[1])
        cardText = cleanOwnComposeSignatureText(signatureText, { email: card.email, name: card.name ?? null },
          addressRoles, userProfile, await signatureFooterLines([signatureText]))
      }
      return { text: selected?.text ?? cardText ?? null, segments: selected?.segments ?? [],
        message_ref: selected?.ref ?? (cardText ? card?.signature.source?.message_ref : null) ?? null,
        source: selected ? 'selected_context_own_signature' : cardText ? 'selected_context_participant_signature' : 'unavailable',
        links: !selected && cardText && card ? cardLinks(card) : [],
        lookup: { global_status: 'unavailable', scope: cardText && !selected ? 'richest_signature_in_authorized_participant_card' : 'already_admitted_selected_mail_context', receipts, reason } }
    }
    let cursor: string | undefined
    const seen = new Set<string>()
    try {
      do {
        const page = await globalSentPage(cursor)
        receipts.push(page.meta)
        if (page.meta.predicate_facts?.executed === null || page.meta.predicate_facts?.unserved_fields?.length ||
          page.meta.query_shape?.endsWith('_unavailable') || page.meta.query_shape?.endsWith('.deadline_unserved') ||
          ['deadline', 'timed_out'].includes(page.meta.read_outcome?.status ?? ''))
          return unavailable('The global Sent signature lookup did not complete; this does not establish absence of an own signature.')
        for (const metadata of page.records) {
          if (typeof metadata.ref !== 'string') throw new MailComposeError('MAIL_COMPOSE_CONTEXT_INVALID', 'A Sent signature candidate has no readable reference.')
          let segments = segmentByRef.get(metadata.ref)
          if (!segments || completeDetailPages.has(metadata.ref)) {
            const detail = await readAll({ domain: 'email', answer_contract: 'fact', read_mode: 'detail', record_ref: metadata.ref, count: 1 })
            receipts.push(...detail.receipts)
            if (!segments) {
              await loadSources(detail.records)
              segments = segmentByRef.get(metadata.ref)
            }
          }
          const text = await signatureFromSegments(segments ?? [])
          if (text) return { text, segments: segments!, message_ref: metadata.ref, source: 'latest_authorized_own_signature',
            lookup: { global_status: 'complete', scope: 'authorized_sent_newest_first', receipts } }
        }
        cursor = page.meta.continuation.token ?? undefined
        if (page.meta.coverage.has_more && !cursor) throw new MailComposeError('MAIL_COMPOSE_CONTEXT_INCOMPLETE', 'More own Sent signature context exists without a continuation.')
        if (cursor && seen.has(cursor)) throw new MailComposeError('MAIL_COMPOSE_CONTEXT_STALLED', 'Own Sent signature continuation repeated.')
        if (cursor) seen.add(cursor)
      } while (cursor)
      return { text: null, segments: [], message_ref: null, source: 'not_found',
        lookup: { global_status: 'complete', scope: 'all_authorized_sent', receipts } }
    } catch (error) {
      if (!(error instanceof MailComposeError) || error.code !== 'MAIL_COMPOSE_CONTEXT_UNAVAILABLE' || error.status === 403 || error.supporting_read_deadline) throw error
      return unavailable(error.message)
    }
  }
  const [signature, counterpartKnowledge] = await Promise.all([
    measured('own_signature_ms', latestOwnSignature),
    counterpartKnowledgePromise,
  ])
  const me = ownComposeHead(input.userId, userProfile, addressRoles, signature)
  const cleanupStartedAt = performance.now()
  const messages = new Map<string, Record<string, any>>()
  for (const page of threadPages) for (const item of page.records) messages.set(item.ref, item)
  const conversation = refs.length ? { records: [...messages.values()].map(item => composeWriterMessage(item, segmentByRef.get(item.ref) ?? [], addressRoles)),
    receipts: threadPages.flatMap(page => page.receipts),
    threads: refs, selection: 'The latest 12 authorized recipient threads, inbound and outbound, plus the explicit reply thread when present. Every selected thread was read completely; older threads are outside this recent context window.',
    discovery: { selectors: threadSelectors, coverage: recentThreads.meta.coverage,
      continuation: recentThreads.meta.continuation, limitations: recentThreads.meta.limitations },
  } : null
  const replyThreadIndex = refs.indexOf(reply?.records[0]?.thread_ref)
  const replyThreadRecords = replyThreadIndex >= 0 ? threadPages[replyThreadIndex].records : []
  const threadHeaders = replyThreadRecords.find(item => item.thread_context)?.thread_context
  const chronologicalReplyMessages = replyThreadRecords.map(item => {
    const sender = threadHeaders?.senders?.[item.headers?.[0]]
    return { message_ref: item.ref,
      at: item.sent_at ?? item.headers?.[2]?.[0] ?? null,
      author_role: composeAddressRole(item.from_email_norm ?? sender?.[0], addressRoles),
      direction: item.direction ?? sender?.[2] ?? null,
      message: composeWriterMessage(item, segmentByRef.get(item.ref) ?? [], addressRoles) }
  }).sort((a, b) => Date.parse(a.at ?? '') - Date.parse(b.at ?? ''))
  const latestReplyMessage = chronologicalReplyMessages.at(-1) ?? null
  const latestCounterpartMessage = [...chronologicalReplyMessages].reverse().find(item => item.author_role === 'counterpart') ?? null
  const latestOwnMessage = [...chronologicalReplyMessages].reverse().find(item => item.author_role === 'me') ?? null
  const appointmentCounterpartText = chronologicalReplyMessages.filter(item => item.author_role === 'counterpart')
    .map(item => {
      const message: Record<string, any> = item.message
      if (typeof message.speaker_text === 'string') return message.speaker_text
      return Array.isArray(message.segments) ? message.segments
        .filter(segment => segment.author?.role === 'counterpart' && !segment.quoted)
        .map(segment => segment.text).join('\n') : ''
    }).filter(Boolean).join('\n\n')
  const replyThreadState = { latest_message: latestReplyMessage, latest_counterpart_message: latestCounterpartMessage, latest_own_message: latestOwnMessage,
    action: latestReplyMessage?.author_role === 'me' ? 'follow_up' : latestReplyMessage?.author_role === 'counterpart' ? 'reply' : 'unknown',
    instruction: 'If the latest message is by me, follow up on that already sent message. Never copy it as an unsent reply or thank me for my own message. The selected older incoming message is context, not a new unanswered message. The embedded latest_message.message is the already dispatched original, not a draft to rewrite or send again. An acknowledgement must not recast its completed action as a new or future proposal.' }
  phaseTimings.cleanup_ms = Math.round(performance.now() - cleanupStartedAt)
  // A smaller explicit style sample is sufficient when the complete recent threads supply facts.
  // Its canonical cursor starts after the actual sample, so all older own mails remain reachable.
  const styleCount = refs.length && [...messages.values()].some(item => typeof item.body_text === 'string' && item.body_text.trim()) ? 3 : 12
  const sentSelectors = { domain: 'email', answer_contract: 'list', direction: 'outbound',
    participants: [{ email: recipient, role: 'recipient' }], order_by: 'newest_first', count: styleCount }
  const sentRecords = [...earlySentResult.page.records]
  const examples = [...earlySentResult.examples]
  // Requested sample size belongs to this compose view, not the native reader coverage contract.
  type SentMeta = Omit<typeof earlySentResult.page.meta, 'coverage'> & {
    coverage: typeof earlySentResult.page.meta.coverage & { requested_count?: number }
  }
  let sentMeta: SentMeta = earlySentResult.page.meta
  const seenSentCursors = new Set<string>()
  while (sentRecords.length < styleCount && sentMeta.coverage.has_more) {
    const cursor = sentMeta.continuation.token
    if (!cursor) throw new MailComposeError('MAIL_COMPOSE_CONTEXT_INCOMPLETE', 'More recent Sent context exists without a readable continuation.')
    if (seenSentCursors.has(cursor)) throw new MailComposeError('MAIL_COMPOSE_CONTEXT_STALLED', 'Recent Sent context continuation repeated.')
    seenSentCursors.add(cursor)
    const page = await read({ ...sentSelectors, count: styleCount - sentRecords.length, email_cursor: cursor })
    sentRecords.push(...page.records)
    examples.push(...await loadSentExamples(page.records))
    sentMeta = { ...page.meta,
      limitations: [...new Set([...sentMeta.limitations, ...page.meta.limitations])] }
  }
  sentMeta = { ...sentMeta,
    coverage: { ...sentMeta.coverage, requested_count: styleCount, returned_count: sentRecords.length } }
  await loadSources(examples.flatMap((example) => example.pages))
  type StyleExample = { metadata: Record<string, any>; pages: Array<Record<string, any>>; receipts: unknown[]; provenance?: Record<string, unknown> }
  const styleExamples: StyleExample[] = examples.map((example) => ({
    ...example,
    pages: example.pages.map((item) => {
      const own = (segmentByRef.get(item.ref) ?? []).filter(
        (segment) =>
          segment.kind === 'own_text' &&
          segment.confidence === 'high' &&
          !segment.quoted &&
          composeAddressRole(segment.author.email, addressRoles) === 'me'
      )
      return {
        ref: item.ref,
        subject: item.subject ?? null,
        sent_at: item.sent_at ?? null,
        from_email_norm: item.from_email_norm ?? null,
        own_text: own
          .map((segment) => segment.text)
          .join('')
          .trim(),
        style_source: 'own_text', already_sent: true,
        ...(own.length
          ? {}
          : {
              unavailable_reason:
                'No confidently attributed own text is available for this admitted example.',
            }),
      }
    }).filter((item) => item.own_text.length > 0),
  })).filter((example) => example.pages.length > 0)

  const ownerStyleFallback = async () => {
    const selectors = { domain: 'email', answer_contract: 'list', direction: 'outbound', order_by: 'newest_first', count: 3 }
    const selected: StyleExample[] = []
    const receipts: unknown[] = []
    const seenRefs = new Set<string>()
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    let lastMeta: Record<string, any> | null = null
    let examined = 0, unavailable = 0
    let status = 'no_current_own_text_samples'
    const roles = await ownIdentityService.getAddressRoles(input.tenantId, input.userId)
    if (![...roles.values()].includes('own')) status = 'own_identity_unknown'
    else do {
      const page = await globalSentPage(cursor, 3 - selected.length)
      lastMeta = page.meta
      receipts.push(page.meta)
      if (page.meta.predicate_facts?.executed === null || page.meta.predicate_facts?.unserved_fields?.length ||
        page.meta.query_shape?.endsWith('_unavailable') || page.meta.query_shape?.endsWith('.deadline_unserved') ||
        ['deadline', 'timed_out'].includes(page.meta.read_outcome?.status ?? '')) { status = 'lookup_unavailable'; break }
      if (page.records.some((item) => item.content_fragment) || page.records.length > 3 - selected.length)
        throw new MailComposeError('MAIL_COMPOSE_CONTEXT_INCOMPLETE', 'The owner style sample page could not be read completely.')
      const readableCandidates: Array<{ metadata: Record<string, any>; detail: Awaited<ReturnType<typeof readAll>> }> = []
      for (const metadata of page.records) {
        if (typeof metadata.ref !== 'string') throw new MailComposeError('MAIL_COMPOSE_CONTEXT_INVALID', 'An owner style candidate has no readable message reference.')
        if (seenRefs.has(metadata.ref)) continue
        seenRefs.add(metadata.ref)
        examined++
        let detail: Awaited<ReturnType<typeof readAll>>
        try { detail = await readAll({ domain: 'email', answer_contract: 'fact', read_mode: 'detail', record_ref: metadata.ref, count: 1 }) }
        catch (error) {
          if (!(error instanceof MailComposeError) || error.code !== 'MAIL_COMPOSE_CONTEXT_UNAVAILABLE' || error.status === 403 || error.supporting_read_deadline) throw error
          unavailable++; continue
        }
        if (!detail.records.some((item) => item.ref === metadata.ref)) { unavailable++; continue }
        await input.checkAccess?.()
        readableCandidates.push({ metadata, detail })
      }
      if (readableCandidates.length) {
        await input.checkAccess?.()
        const currentSources = await loadAdmittedMailSources(input, readableCandidates.map(item => item.metadata.ref), db)
        const currentRoles = await ownIdentityService.getAddressRoles(input.tenantId, input.userId)
        for (const { metadata, detail } of readableCandidates) {
          const source = currentSources.find((row) => `email_message:${row.id}` === metadata.ref && row.direction === 'outbound' && composeAddressRole(row.from_email_norm, currentRoles) === 'me')
          if (!source) { unavailable++; continue }
          const item = detail.records.find((record) => record.ref === metadata.ref)!
          const segments = readerComposeSegments(item.segments) ?? composeSourceSegments(source, [source], currentRoles)
          const own = segments.filter((segment) => segment.kind === 'own_text' && !segment.quoted && segment.confidence === 'high' &&
            segment.author.email?.trim().toLowerCase() === source.from_email_norm?.trim().toLowerCase() && composeAddressRole(segment.author.email, currentRoles) === 'me')
          const text = own.map((segment) => segment.text).join('').trim()
          if (!text) continue
          selected.push({ metadata: { ref: metadata.ref, sent_at: source.sent_at },
            pages: [{ ref: metadata.ref, sent_at: source.sent_at, from_email_norm: source.from_email_norm, own_text: text, style_source: 'own_text', already_sent: true }],
            receipts: detail.receipts, provenance: { message_ref: metadata.ref, author_email: source.from_email_norm,
              source_scope: 'current_authorized_own_outbound', purpose: 'owner_style_only', recipient_facts: false, recipient_formality: false } })
        }
      }
      cursor = page.meta.continuation.token ?? undefined
      if (page.meta.coverage.has_more && !cursor) throw new MailComposeError('MAIL_COMPOSE_CONTEXT_INCOMPLETE', 'More owner style sources exist without a continuation.')
      if (cursor && seenCursors.has(cursor)) throw new MailComposeError('MAIL_COMPOSE_CONTEXT_STALLED', 'Owner style continuation repeated.')
      if (cursor) seenCursors.add(cursor)
      if (selected.length === 3) break
    } while (cursor)
    if (selected.length && status !== 'lookup_unavailable') status = 'selected'
    const continuation = status === 'lookup_unavailable' && cursor
      ? { supported: true, token: cursor } : lastMeta?.continuation ?? { supported: false, token: null }
    return { examples: selected, sample_scope: 'owner_across_recipients' as const, status,
      selection: 'Latest three current authorized own outbound own_text examples across recipients, for owner writing style only. Names, facts, commitments, recipient profiles and formality in these samples do not describe the current recipient.',
      read_selectors: selectors, continuation, coverage: { ...lastMeta?.coverage, ...(status === 'lookup_unavailable' ? { status: 'unavailable' } : {}), requested_count: 3, returned_count: selected.length, examined_message_count: examined, unavailable_message_count: unavailable },
      limitations: [...(lastMeta?.limitations ?? []), ...(status === 'own_identity_unknown' ? ['Own address identity is unavailable; no global style lookup was attempted.'] : []),
        ...(unavailable ? ['Some listed sources no longer supplied current authorized own text.'] : [])], receipts, next_page: null,
      next_read: continuation.token ? { ...selectors, email_cursor: continuation.token } : status === 'lookup_unavailable' ? selectors : null }
  }
  const recentSent = styleExamples.length ? {
    examples: styleExamples, sample_scope: 'exact_recipient' as const,
    selection: `Latest ${styleCount} authorized Sent messages addressed to this exact recipient; a style sample, not the full correspondence. Recent inbound and outbound threads are supplied separately as conversation facts.`,
    read_selectors: sentSelectors, continuation: sentMeta.continuation, coverage: { ...sentMeta.coverage, returned_count: styleExamples.length },
    limitations: sentMeta.limitations, next_page: sentMeta.continuation.token
      ? `/api/mail-compose/profile?recipient=${encodeURIComponent(recipient)}&email_cursor=${encodeURIComponent(sentMeta.continuation.token)}` : null,
  } : await measured('owner_style_fallback_ms', ownerStyleFallback)
  const counterpartLinks = [...new Map([...ownedComposeLinks(
    [...segmentByRef.values()].flat(), recipient, addressRoles
  ), ...participantCards.filter(card => card.email.trim().toLowerCase() === recipient).flatMap(cardLinks)]
    .map(link => [link.url, link])).values()]
  const sourceName =
    [...sourceByRef.values()]
      .filter((row) => row.from_email_norm?.toLowerCase() === recipient && row.from_name?.trim())
      .sort(
        (a, b) =>
          (b.sent_at ? new Date(b.sent_at).getTime() : 0) -
          (a.sent_at ? new Date(a.sent_at).getTime() : 0)
      )[0]?.from_name ?? null
  const counterpart = {
    role: composeAddressRole(recipient, addressRoles),
    email: recipient,
    name: contact?.display_name?.trim() || sourceName || participantCards.find(card => card.email.trim().toLowerCase() === recipient)?.name || null,
    contact,
    companies: contact?.companies ?? [],
    knowledge: counterpartKnowledge,
    links: counterpartLinks,
    booking_links: counterpartLinks.filter((link) => link.kind === 'booking'),
  }
  const calendarAvailability = await calendarPromise
  phaseTimings.total_ms = Math.round(performance.now() - contextStartedAt)
  phaseTimings.broker_span_ms = phaseTimings.last_broker_offset_ms - phaseTimings.first_broker_offset_ms
  phaseTimings.assembly_after_last_read_ms = phaseTimings.total_ms - phaseTimings.last_broker_offset_ms
  return { phase_timings_ms: phaseTimings, recipient, settings, contact, identity, me, counterpart, base_communication_tone: profile.rows[0]?.base_communication_tone ?? null,
    signature: me.signature, user_language: profile.rows[0]?.language ?? null,
    confirmed_profile: settings.profiles[recipient] ?? null,
    recent_sent: recentSent,
    appointment_counterpart_text: appointmentCounterpartText,
    reply, conversation, reply_thread_state: replyThreadState, calendar_availability: calendarAvailability,
    refresh_calendar_availability: async () => calendarAvailability }
  }).catch(error => {
    if (!(error instanceof ToolBrokerError)) throw error
    throw new MailComposeError('MAIL_COMPOSE_CONTEXT_UNAVAILABLE',
      `The canonical mail context reader refused this request (${error.code}). This context read did not change a draft or send mail. Any existing draft remains available.`,
      error.code === 'AUTHORIZATION_DENIED' ? 403 : 422)
  })
}
