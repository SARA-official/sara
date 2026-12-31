import { readFilledPage, readKnowledgeFirstPage, readsFilledPages } from './knowledgeFirstPage'
import { currentSupportingEmailReadBudgetMs, isMailComposePriorMailRead } from '../../config/workspaceReadBudget'
import { getChatTurnSnapshotScope } from '../chat/ChatTurnSnapshot'
import { CurrentStateReadAdapter, type CurrentStateWorkspaceReadInput } from './CurrentStateReadAdapter'
import { BackgroundWorkReadAdapter, type BackgroundWorkWorkspaceReadInput } from './BackgroundWorkReadAdapter'
import { loadCanonicalPromptPreferences } from '../../ai-employees/canonical/promptContext'
import { LagebildReadAdapter, type LagebildWorkspaceReadInput } from './LagebildReadAdapter'
import { KnowledgeRetrievalService } from '../KnowledgeRetrievalService'
import { ActivityIntelligenceService } from '../ActivityIntelligenceService'
import { BoardQueryService } from '../BoardQueryService'
import { BoardService } from '../BoardService'
import { EntitySchemaService } from '../EntitySchemaService'
import { EntityValueService } from '../EntityValueService'
import { readOpenCalendarEventRefs } from '../../db/repositories/privateCalendarEvents'
import { countTasksClosedToAi, findTasksClosedToAi, tasksClosedToAiNote } from '../../db/repositories/objectRef'
import { readCalendarSyncGaps } from '../calendarSyncGaps'
import { ownIdentityService } from '../OwnIdentityService'
import { TaskSupportService } from '../TaskSupportService'
import { tenantAccessService } from '../TenantAccessService'
import { ActivityReadAdapter, type ActivityWorkspaceReadInput } from './ActivityReadAdapter'
import { CalendarReadAdapter, type CalendarWorkspaceReadInput } from './CalendarReadAdapter'
import { CanonicalCalendarReadGateway } from './CanonicalCalendarReadGateway'
import { ChatReadAdapter, type ChatWorkspaceReadInput } from './ChatReadAdapter'
import { ChatReadGatewayService } from '../retrieval/ChatReadGatewayService'
import { readRoutineDetail, RoutineReadAdapter, type RoutineWorkspaceReadInput } from './RoutineReadAdapter'
import { CompanyReadAdapter, type CompanyWorkspaceReadInput } from './CompanyReadAdapter'
import { CompanyReadGatewayService } from '../retrieval/CompanyReadGatewayService'
import { ContactReadAdapter, type ContactWorkspaceReadInput } from './ContactReadAdapter'
import { ContactReadGatewayService } from '../retrieval/ContactReadGatewayService'
import { EmailReadAdapter, type EmailWorkspaceReadInput } from './EmailReadAdapter'
import { EmailRetrievalGatewayService, ProcessingEmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import { asOwnWork } from '../MailboxReadAccess'
import { CanonicalTaskReadGateway } from './CanonicalTaskReadGateway'
import { TaskReadAdapter, type TaskWorkspaceReadInput } from './TaskReadAdapter'
import { DocumentReadAdapter, type DocumentWorkspaceReadInput } from './DocumentReadAdapter'
import { NoteReadAdapter, type NoteWorkspaceReadInput } from './NoteReadAdapter'
import { WorkspaceDocumentReadGateway } from './WorkspaceDocumentReadGateway'
import { WorkspaceNoteReadGateway } from './WorkspaceNoteReadGateway'
import { InitiativeReadAdapter, type InitiativeWorkspaceReadInput } from './InitiativeReadAdapter'
import { InitiativeReadGatewayService } from '../retrieval/InitiativeReadGatewayService'
import {
  KnowledgeReadAdapter,
  type KnowledgeObjectWikiReadPort,
  type KnowledgeWorkspaceReadInput,
} from './KnowledgeReadAdapter'
import { readPlanMirrorRecords } from './PlanMirrorRecords'
import {
  ProductHelpReadAdapter,
  type ProductHelpWorkspaceReadInput,
} from './ProductHelpReadAdapter'
import { BoardReadAdapter, type BoardWorkspaceReadInput } from './BoardReadAdapter'
import type { WorkspaceReadDomain } from './domains'
import { buildReadAdapterResult, runReadAdapterWithDeadline, ReadAdapterRequestError, type ReadAdapter, type ReadAdapterDeadlineContinuation, type ReadAdapterResult, type ServerReadPage } from './ReadAdapter'
import { emailSearchRecoveryDirective } from './answerability'
import { addBrokerEmailReadMetric, recordStepTiming, timeBrokerEmailRead, timeStepAwait } from '../../ai-employees/canonical/runtime/stepTimings'

/** What was asked for, in the words of the request. */
function emptyMailResult({ participants, dateRange, topicTerms, direction, hasAttachments, replyStates, noise }: EmailWorkspaceReadInput): string {
  const people = (participants ?? []).map(person => (person.role === 'sender' ? 'from ' : person.role === 'recipient' ? 'to ' : 'with ') +
    (person.name ?? person.email ?? 'the chosen contact')).join(' or ')
  // The whole moment, not its date: midnight as the end leaves that day out, and an instant in UTC can carry the day before.
  const period = [dateRange?.from && 'from ' + dateRange.from, dateRange?.to && 'to ' + dateRange.to].filter(Boolean).join(' ')
  const filtered = topicTerms?.length || (direction && direction !== 'all') || hasAttachments !== undefined || replyStates?.length || noise
  return `0 mails ${people}${period ? ' ' + period : ''}${filtered ? ' that match the other filters of this read' : ''}. ` +
    `${period ? 'The whole period' : 'All of it'} was searched in the imported mail, so this is a result and no failed read. Mail that was never imported stays unknown.`
}

function withEmailSearchRecovery(
  result: ReadAdapterResult<Record<string, unknown>>,
  input: EmailWorkspaceReadInput
): ReadAdapterResult<Record<string, unknown>> {
  if (input.readMode === 'detail' || input.readMode === 'thread' || input.readMode === 'waiting_on_me' || input.readMode === 'drafts') return result
  const timedOut = result.meta.read_outcome?.status === 'deadline' || result.meta.read_outcome?.status === 'timed_out'
  if (timedOut && input.topicTerms?.length) {
    result = { ...result, meta: { ...result.meta, limitations: [...result.meta.limitations,
      'Each search term is a search of its own, and a common word matches thousands of mails. Fewer or more specific terms, a date range or a sender make the search faster. A changed search answers only what it asks.'] } }
  }
  if (timedOut && input.participants?.length && result.meta.coverage.examined_count === 0) {
    return { ...result, meta: { ...result.meta, answerability: {
      ...result.meta.answerability, reason_code: 'email_filter_deadline_exceeded',
    } } }
  }
  // The rest of a list can be gone when its next page is read. The mails of the pages before were still matches.
  if (result.meta.coverage.shown_before) return result
  // examined_count is the matching population: a completed authorized search can have zero matches.
  // Only the canonical coverage proof distinguishes that from an unresolved or unserved read.
  const textSearch = result.meta.predicate_facts?.executed?.text_search as Record<string, unknown> | null | undefined
  const completedImportedPredicate = result.meta.query_shape === 'email.text_search' &&
    result.meta.predicate_facts?.executed?.question_role === 'literal_word_predicate' &&
    textSearch && typeof textSearch === 'object' && !Array.isArray(textSearch) &&
    typeof textSearch.examined_count === 'number' && textSearch.examined_count >= 0 &&
    textSearch.matched_count === 0 && Array.isArray(textSearch.import_window)
  const provenEmpty = result.meta.coverage.complete_for_request && result.meta.coverage.predicate_exhausted &&
    (result.meta.coverage.negative_claims_allowed || completedImportedPredicate) && !result.meta.coverage.has_more
  if (input.participants?.length && result.records.length === 0 && result.meta.coverage.examined_count === 0 && !provenEmpty) {
    // Supporting correspondence is optional evidence, not a request to prove absence.
    // Keep the exact insufficient coverage/negative-claim flags in the durable Broker receipt.
    // Ordinary Chat/search reads never enter this server-only Composer scope.
    const completedPriorQuery = result.meta.predicate_facts
      ? result.meta.predicate_facts.executed !== null && result.meta.predicate_facts.unserved_fields.length === 0
      : result.meta.query_shape === 'email.participant_thread_recency' &&
        result.meta.answerability.resolution?.outcome === 'unambiguous'
    const completed = !timedOut && completedPriorQuery && !result.meta.coverage.has_more &&
      !result.meta.continuation.token && !result.meta.query_shape.endsWith('_unavailable')
    // A search that ran to its end and found nothing has answered. Calling it failed made the model search again.
    // Mailboxes that are off or never synced keep a read from proving absence. The page names them on its own.
    const known = result.meta.answerability.resolution ? result.meta.answerability.resolution.outcome === 'unambiguous'
      : result.meta.coverage.predicate_exhausted
    if (!isMailComposePriorMailRead() && completed && known) {
      const zero = emptyMailResult(input) + (result.meta.answerability.resolution?.address_count === 0
        ? ' No address is stored for this contact, so only mails linked to it could be found.' : '')
      return { ...result, meta: { ...result.meta, limitations: [zero, ...result.meta.limitations],
        answerability: { ...result.meta.answerability, directive: zero } } }
    }
    if (isMailComposePriorMailRead() && completed) {
      const disclosure = 'No usable prior correspondence was returned for this Composer context read. Imported coverage is not proven complete; this is not evidence that no correspondence exists. Preserve the coverage receipt, use only admitted reply/owner evidence, and do not invent a previous relationship or Sent style.'
      return { ...result, meta: { ...result.meta,
        limitations: [...new Set([...result.meta.limitations, disclosure])],
        answerability: { ...result.meta.answerability,
          directive: result.meta.answerability.directive?.includes(disclosure) ? result.meta.answerability.directive
            : [result.meta.answerability.directive, disclosure].filter(Boolean).join('\n') },
      } }
    }
    const reason = 'EMAIL_FILTER_ZERO_EXAMINED'
    throw new ReadAdapterRequestError('not_found',
      `${reason}: the supplied participant filter produced no completed examined population (${result.meta.answerability.reason_code}). This is a failed or unresolved read, not proof that no matching mail exists. No unfiltered or knowledge search was substituted.`)
  }
  const relevanceUnresolved = result.meta.predicate_facts?.unserved_fields.includes('topic_relevance') ?? false
  const lexicalMiss = result.records.length > 0 && result.records.every(record => {
    const relevance = record.relevance as Record<string, unknown> | undefined
    return relevance?.semantic_indexed === true && relevance.word_match === false &&
      relevance.stored_source_reference !== true
  })
  if (result.records.length > 0 && !timedOut && !relevanceUnresolved && !lexicalMiss) return result
  const recovery = emailSearchRecoveryDirective({topicTerms:input.topicTerms ?? [],timedOut,relevanceUnresolved,lexicalMiss,
    scope:{participants:input.participants ?? [],direction:input.direction ?? 'all',
      date_range:input.dateRange ?? null,has_attachments:input.hasAttachments ?? null,
      reply_state:input.replyStates ?? [],noise:input.noise ?? null}})
  const previous = result.meta.answerability.directive
  if (previous?.includes(recovery)) return result
  return {...result,meta:{...result.meta,answerability:{...result.meta.answerability,
    directive:previous ? `${previous}\n${recovery}` : recovery}}}
}

/** Every domain read request, discriminated by the same `domain` the model selects. */
export type WorkspaceReadInput =
  | CalendarWorkspaceReadInput
  | EmailWorkspaceReadInput
  | ContactWorkspaceReadInput
  | TaskWorkspaceReadInput
  | NoteWorkspaceReadInput
  | DocumentWorkspaceReadInput
  | InitiativeWorkspaceReadInput
  | CompanyWorkspaceReadInput
  | RoutineWorkspaceReadInput
  | ChatWorkspaceReadInput
  | KnowledgeWorkspaceReadInput
  | ProductHelpWorkspaceReadInput
  | ActivityWorkspaceReadInput
  | BoardWorkspaceReadInput
  | LagebildWorkspaceReadInput
  | BackgroundWorkWorkspaceReadInput
  | CurrentStateWorkspaceReadInput

export type WorkspaceReadInputFor<TDomain extends WorkspaceReadDomain> = Extract<
  WorkspaceReadInput,
  { domain: TDomain }
>

/**
 * Exhaustive in both directions.
 *
 * A domain in the enum with no adapter is a compile error, and an adapter for a domain the enum
 * does not name cannot be registered. That matters because the enum is what the model is shown: a
 * value it can select and the server cannot serve is worse than one that was never offered, since
 * the refusal arrives after the model has committed to a plan.
 */
export type ReadAdapterRegistry = Readonly<{
  [TDomain in WorkspaceReadDomain]: ReadAdapter<
    WorkspaceReadInputFor<TDomain>,
    Record<string, unknown>
  >
}> & { readonly calendar: Pick<CalendarReadAdapter, 'prepare'>; readonly contact: Pick<ContactReadAdapter, 'overview'>
  readonly current_state: Pick<CurrentStateReadAdapter, 'news'> }

/** Plain server-resolved domain map. This is runtime implementation, not model discovery. */
export function createReadAdapterRegistry(input: ReadAdapterRegistry): ReadAdapterRegistry {
  return Object.freeze({
    calendar: input.calendar,
    email: input.email,
    contact: input.contact,
    task: input.task,
    note: input.note,
    document: input.document,
    initiative: input.initiative,
    company: input.company,
    routine: input.routine,
    chat: input.chat,
    product_help: input.product_help,
    knowledge: input.knowledge,
    activity: input.activity,
    board: input.board,
    lagebild: input.lagebild,
    my_background_work: input.my_background_work,
    current_state: input.current_state,
  })
}

/**
 * The object wiki, resolved on the first read rather than at import.
 *
 * `ObjectWikiProjectionRuntime` is a composition root: it reaches the AI runtime, the provider
 * transport and the whole Atomic Unit production runtime, and one module in that closure builds a
 * service at module scope that throws without provider credentials. A static import here would put
 * that failure into the import closure of everything that touches this registry — measured
 * 2026-08-31, `ai-employees/canonical/sources/atomicContextToolExposure.test.ts`, which reads none
 * of it, stopped collecting at all with `AUTH_JSON_KEY_UNAVAILABLE`. Every other domain's gateway is
 * a constructor over `db` and costs nothing to build; this one is not, so it is deferred to a call
 * that actually wants a page, and memoised so it is built once.
 */
function lazyObjectWikiRead(db: unknown): KnowledgeObjectWikiReadPort {
  let service: Promise<KnowledgeObjectWikiReadPort> | null = null
  return {
    async read(input) {
      service ??= import('../atomic-units/ObjectWikiProjectionRuntime').then((module) =>
        module.createObjectWikiProjectionService(db as never)
      )
      return (await service).read(input)
    },
  }
}

function lazyAtomicKnowledgeRead(db: unknown) {
  return {async read(input: import('./KnowledgeAtomicReadGateway').KnowledgeAtomicReadInput) {
    const {KnowledgeAtomicReadGateway}=await import('./KnowledgeAtomicReadGateway')
    return new KnowledgeAtomicReadGateway(db as never).read(input)
  }, async withDevelopmentChangeScan<T>(
    scope: Parameters<import('./KnowledgeAtomicReadGateway').KnowledgeAtomicReadGateway['withDevelopmentChangeScan']>[0],
    consume: (readPage: (cursor?: string) => Promise<import('./KnowledgeAtomicReadGateway').KnowledgeAtomicReadResult | null>) => Promise<T>,
  ) {
    const { KnowledgeAtomicReadGateway } = await import('./KnowledgeAtomicReadGateway')
    return new KnowledgeAtomicReadGateway(db as never).withDevelopmentChangeScan(scope, consume)
  }, async readExactSubject(input: Parameters<import('./KnowledgeAtomicReadGateway').KnowledgeAtomicReadGateway['readExactSubject']>[0]) {
    const { KnowledgeAtomicReadGateway } = await import('./KnowledgeAtomicReadGateway')
    return new KnowledgeAtomicReadGateway(db as never).readExactSubject(input)
  }, async readUnitVersions(input: Parameters<import('./KnowledgeAtomicReadGateway').KnowledgeAtomicReadGateway['readUnitVersions']>[0]) {
    const { KnowledgeAtomicReadGateway } = await import('./KnowledgeAtomicReadGateway')
    return new KnowledgeAtomicReadGateway(db as never).readUnitVersions(input)
  }, async resolveMailPerson(input: {tenantId:string;userId:string;name:string;signal?:AbortSignal}) {
    const {KnowledgeAtomicReadGateway}=await import('./KnowledgeAtomicReadGateway')
    return new KnowledgeAtomicReadGateway(db as never).resolveMailPerson(input)
  }, async resolveDevObject(input: {tenantId:string;userId:string;question:string;signal?:AbortSignal}) {
    const {KnowledgeAtomicReadGateway}=await import('./KnowledgeAtomicReadGateway')
    return new KnowledgeAtomicReadGateway(db as never).resolveDevObject(input)
  }}
}

export function createDefaultReadAdapterRegistry(db: unknown): ReadAdapterRegistry {
  return registryOver(db, new EmailRetrievalGatewayService(db as never))
}

/** For jobs SARA runs on its own: every read in it (mail, files, preparation) sees connected mailboxes only. */
export function createProcessingReadAdapterRegistry(db: unknown): ReadAdapterRegistry {
  const registry = registryOver(db, new ProcessingEmailRetrievalGatewayService(db as never))
  return Object.fromEntries(Object.entries(registry).map(([domain, adapter]) => [domain, new Proxy(adapter as object, {
    get(target, property) {
      const value = Reflect.get(target, property) as unknown
      return typeof value === 'function' ? (...args: unknown[]) => asOwnWork(() => value.apply(target, args)) : value
    },
  })])) as ReadAdapterRegistry
}

function registryOver(db: unknown, mail: EmailRetrievalGatewayService): ReadAdapterRegistry {
  const chat = new ChatReadGatewayService(db as never)
  return createReadAdapterRegistry({
    calendar: new CalendarReadAdapter(new CanonicalCalendarReadGateway(db, undefined, scope => ownIdentityService.getOwnAddresses(scope)), async (page, input, read, timeoutMs) => {
      if (input.filters?.intent !== 'preparation') return page
      const { prepareCalendarPage } = await import('./CalendarPreparation')
      return prepareCalendarPage(db as never, page, input, read, timeoutMs)
    }, (scope, looked) => readCalendarSyncGaps(db as never, scope, looked)),
    email: new EmailReadAdapter(mail),
    contact: new ContactReadAdapter(new ContactReadGatewayService(db as never), async (input, read, timeoutMs) => {
      const { readPersonOverview } = await import('./PersonOverview')
      return readPersonOverview(db as never, mail, input, read, timeoutMs)
    }),
    task: new TaskReadAdapter(new CanonicalTaskReadGateway(db as never)),
    note: new NoteReadAdapter(new WorkspaceNoteReadGateway(db as never)),
    document: new DocumentReadAdapter(new WorkspaceDocumentReadGateway(db as never)),
    initiative: new InitiativeReadAdapter(new InitiativeReadGatewayService(db as never)),
    company: new CompanyReadAdapter(new CompanyReadGatewayService(db as never)),
    routine: new RoutineReadAdapter({ async list(...args) {
      const { AutomationService } = await import('../AutomationService')
      return new AutomationService(db as never).list(...args)
    } }, readRoutineDetail(db as never, {
      async getCompletedPage(options) {
        const { ActiveWorkProjectionService } = await import('../ActiveWorkProjectionService')
        return new ActiveWorkProjectionService(() => db as never).getCompletedPage(options)
      },
    })),
    chat: new ChatReadAdapter(chat, async input => {
      const { chatRunSummary } = await import('./chatRunSummary')
      return chatRunSummary(db as never, input)
    }),
    product_help: new ProductHelpReadAdapter(),
    my_background_work: new BackgroundWorkReadAdapter(db as never),
    current_state: new CurrentStateReadAdapter(lazyAtomicKnowledgeRead(db), db as never, async (input, read, timeoutMs) => {
      const { readWorkspaceNews } = await import('./WorkspaceNews')
      return readWorkspaceNews(db as never, { mail, chat, knowledge: lazyAtomicKnowledgeRead(db) }, input, read, timeoutMs)
    }),
    lagebild: new LagebildReadAdapter({ async read(scope) {
      const { LagebildService } = await import('../lagebild/LagebildService')
      return new LagebildService(db as never).read(scope)
    } }, undefined, (scope, refs) => readOpenCalendarEventRefs(db as never, scope, refs),
      (scope, looked) => readCalendarSyncGaps(db as never, scope, looked)),
    // Existing wiki and person readers serve object pages; the existing retrieval service
    // serves actor-scoped historical search. All share this registry's database.
    knowledge: new KnowledgeReadAdapter(
      lazyObjectWikiRead(db),
      new ContactReadGatewayService(db as never),
      { resolveLanguage: async ({ tenantId, userId }) => {
          const { user_language } = await loadCanonicalPromptPreferences(db as never, tenantId, userId)
          return (user_language.primary_language ?? user_language.ui_locale)?.split(/[-_]/)[0] === 'de' ? 'de' : 'en'
        }, retrieval: new KnowledgeRetrievalService(db as never), atomic: lazyAtomicKnowledgeRead(db), mailIndexProgress: mail,
        companies:new CompanyReadGatewayService(db as never),
        planMirror: input => readPlanMirrorRecords(db as never, input) }
    ),
    // Wraps the same two services the Activity Intelligence dashboard cards call; see
    // `ActivityReadAdapter.ts`. No gateway of its own -- it runs no query.
    activity: new ActivityReadAdapter(
      new ActivityIntelligenceService(db as never),
      new TaskSupportService(db as never),
      (tenantId, taskIds) => findTasksClosedToAi(db as never, tenantId, taskIds)
    ),
    board: new BoardReadAdapter(
      tenantAccessService,
      new BoardService(db as never),
      new EntitySchemaService(db as never),
      new BoardQueryService(db as never),
      new EntityValueService(db as never),
      async tenantId => tasksClosedToAiNote(await countTasksClosedToAi(db as never, tenantId))
    ),
  })
}

/**
 * Dispatch a typed request to the adapter that owns its domain.
 *
 * A switch rather than an index, because indexing a registry whose value type depends on the key
 * cannot narrow the input: the compiler would have to accept a calendar request reaching the email
 * adapter. Adding a domain without a case here is a compile error, which is the whole point.
 */
export function readWorkspaceDomain(
  registry: ReadAdapterRegistry,
  input: WorkspaceReadInput,
  options?: {
    timeoutMs?: number
    serverPage?: ServerReadPage
    deadlineContinuation?: ReadAdapterDeadlineContinuation<Record<string, unknown>> & { restarting: boolean }
  }
): Promise<ReadAdapterResult<Record<string, unknown>>> {
  // Each of its readers keeps its own time limit, so what is ready is not lost with what is not.
  if (input.domain === 'contact' && input.readMode === 'open_and_new' && registry.contact.overview)
    return registry.contact.overview(input, child => readWorkspaceDomain(registry, child, { timeoutMs: options?.timeoutMs }), options?.timeoutMs)
  if (input.domain === 'current_state' && input.readMode === 'changes_digest' && input.stores === undefined && input.cursor === undefined && registry.current_state.news)
    return registry.current_state.news(input, child => readWorkspaceDomain(registry, child, { timeoutMs: options?.timeoutMs }), options?.timeoutMs)
  const supportingBudget = input.domain === 'email' ? currentSupportingEmailReadBudgetMs() : undefined
  if (options?.timeoutMs !== undefined) {
    const timeoutMs = supportingBudget ?? options.timeoutMs
    const continuation = input.domain === 'email' || input.domain === 'document'
      ? undefined : options.deadlineContinuation
    const unserved = buildReadAdapterResult<Record<string, unknown>>({
      records: [], sourceRefs: [], examinedCount: 0, hasMore: false,
      predicateExhausted: false, negativeClaimsAllowed: false,
      authority: { entity: registry[input.domain].entity,
        source_of_truth: 'read-adapter-registry', tenant_scoped: true,
        read_path: 'canonical_domain_service' },
      queryShape: `${input.domain}.deadline_unserved`,
      answerContract: input.answerContract,
      limitations: ['No authorized result page completed before the deadline; the matching population is unknown.'],
    })
    const attempt = () => {
      const canWaitForFirstPage = (input.domain === 'knowledge' && input.readMode === 'search' && !input.cursor) ||
        (input.domain === 'current_state' && input.readMode === 'changes_digest' && !input.cursor &&
          input.stores?.length === 1 && input.stores[0] === 'development')
      const run = canWaitForFirstPage &&
        !options.serverPage && getChatTurnSnapshotScope()?.readOrderedKnowledge
        ? readKnowledgeFirstPage : runReadAdapterWithDeadline<Record<string, unknown>>
      const request = {
        timeoutMs,
        signal: input.signal,
        emptyResult: unserved,
        continuation,
        read: (signal: AbortSignal) => readWorkspaceDomain(registry, { ...input, signal }, { serverPage: options.serverPage }),
      }
      const read = () => readsFilledPages() && !options.serverPage && supportingBudget === undefined
        ? readFilledPage({ ...request, readAt: (signal, cursor) =>
            readWorkspaceDomain(registry, { ...input, signal, cursor } as WorkspaceReadInput) })
        : run(request)
      if (input.domain !== 'email') return read()
      // Step diagnostics keep the attempt count and duration; neither enters source metadata or cursor revisions.
      recordStepTiming('email_read.attempt_count', 1)
      return timeBrokerEmailRead('attempt_1', () =>
        timeStepAwait('email_read.attempt_1_ms', read)).then(result => {
          const deadline = ['deadline', 'timed_out'].includes(result.meta.read_outcome?.status ?? '') ? 1 : 0
          recordStepTiming('email_read.attempt_1_deadline', deadline)
          addBrokerEmailReadMetric('attempt_1_deadline', deadline)
          return result
        })
    }
    return attempt().then(async first => {
      // The events are safe before any search begins. Each context reader keeps its own time limit.
      if (input.domain === 'calendar' && registry.calendar.prepare && !['deadline', 'timed_out'].includes(first.meta.read_outcome?.status ?? ''))
        first = await registry.calendar.prepare(first, input, child => readWorkspaceDomain(registry, child, { timeoutMs }), timeoutMs)
      if (continuation?.restarting) {
        first = { ...first, meta: { ...first.meta, limitations: [...first.meta.limitations,
          'The earlier in-process read is no longer available, so the server restarted the same read with unchanged selectors.'] } }
      }
      if (input.domain === 'email') {
        if (!['deadline', 'timed_out'].includes(first.meta.read_outcome?.status ?? '')) return withEmailSearchRecovery(first, input)
        input.signal?.throwIfAborted()
        // No blind unchanged retry: the first authorized checkpoint and its continuation go back at once.
        // The owner's supporting-read budget stays terminal for the composer.
        return withEmailSearchRecovery({ ...first,
          meta: { ...first.meta, read_outcome: { ...first.meta.read_outcome,
            status: 'deadline' as const, retryable: supportingBudget === undefined } },
        }, input)
      }
      if (input.domain !== 'document' || !['deadline', 'timed_out'].includes(first.meta.read_outcome?.status ?? '')) return first
      input.signal?.throwIfAborted()
      // A document deadline is terminal for this unchanged selection. The deadline helper
      // already retains the first fully authorized checkpoint and its authenticated continuation.
      const result = first
      const recordedTotal = result.meta.coverage.total_count
      const total = typeof recordedTotal === 'number' && Number.isSafeInteger(recordedTotal) &&
        recordedTotal >= result.records.length ? recordedTotal : 'unbekannt'
      const progressNotice = result.records.length
        ? `Geprüft bis mindestens ${result.records.length} Datensätze von ${total}.`
        : 'Geprüft bis unbekannt, Gesamtzahl unbekannt; keine autorisierte Teilseite abgeschlossen.'
      const deadlineNotice = `Die Dateisuche wurde nach einem Leseversuch mit ${(result.meta.read_outcome?.timeout_ms ?? timeoutMs) / 1000} s Frist abgebrochen (deadline). ${progressNotice} Verwende nur die tatsächlich gelesenen Inhalte; null gelieferte Dateien bedeuten hier nicht null Treffer. Wiederhole diese erfolglose Suche nicht erneut automatisch; benenne die fehlende Abdeckung und nutze eine vorhandene Fortsetzung für noch ungelesene Inhalte.`
      return {
        ...result,
        meta: {
          ...result.meta,
          read_outcome: { ...result.meta.read_outcome, status: 'deadline' as const, retryable: false },
          coverage: { ...result.meta.coverage,
            status: result.records.length ? 'partial' as const : 'unknown' as const,
            complete_for_request: false, negative_claims_allowed: false, predicate_exhausted: false },
          answerability: { ...result.meta.answerability,
            answerability: result.records.length ? 'USEFUL_PARTIAL' as const : 'INSUFFICIENT' as const,
            // Existing broker repeat fence consumes this terminal code; no new retry route.
            reason_code: 'document_deadline_retry_exhausted', directive: deadlineNotice },
          limitations: [deadlineNotice,
            ...result.meta.limitations.filter(notice => !notice.startsWith('No continuation cursor completed.'))],
        },
      }
    })
  }
  const readOrderedKnowledge = options?.serverPage ? undefined : getChatTurnSnapshotScope()?.readOrderedKnowledge
  switch (input.domain) {
    case 'calendar':
      return registry.calendar.read(input)
    case 'email':
      return registry.email.read(input, options?.serverPage).then(result => withEmailSearchRecovery(result,input))
    case 'contact':
      return registry.contact.read(input)
    case 'task':
      return registry.task.read(input, options?.serverPage)
    case 'note':
      return registry.note.read(input)
    case 'document':
      return registry.document.read(input)
    case 'initiative':
      return registry.initiative.read(input)
    case 'company':
      return registry.company.read(input)
    case 'routine':
      return registry.routine.read(input)
    case 'chat':
      return registry.chat.read(input, options?.serverPage)
    case 'product_help':
      return registry.product_help.read(input)
    case 'knowledge':
      if (readOrderedKnowledge) return readOrderedKnowledge(input, cursor => registry.knowledge.read({ ...input, cursor }))
      return registry.knowledge.read(input, options?.serverPage)
    case 'activity':
      return registry.activity.read(input)
    case 'current_state':
      if (readOrderedKnowledge) return readOrderedKnowledge(input, cursor => registry.current_state.read({ ...input, cursor }))
      return registry.current_state.read(input)
    case 'my_background_work':
      return registry.my_background_work.read(input)
    case 'lagebild':
      return registry.lagebild.read(input)
    case 'board':
      return registry.board.read(input)
  }
}
