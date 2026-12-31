import * as agentSessionRepository from '../../../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { ChatMemoryPassSource } from './ChatMemoryPassTrigger'
import type { MemoryCommitSource } from '../../atomic-units/MemoryCommitService'

/** Candidate offering and fresh evidence admission use the same product-reader keys. */
export { CHAT_MEMORY_PASS_TOOL_SOURCE_KEYS } from '../../../db/repositories/agentSession'

const object = (v: unknown): Record<string, any> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {}

/** Only the broker's server receipt identifies native sources actually read in this conversation. */
export async function readMemoryPassNativeReferences(db: Kysely<Database>, source: ChatMemoryPassSource) {
  const reply = await db.selectFrom('chat_messages').select('created_at').where('thread_id', '=', source.threadId)
    .where('id', '=', source.replyMessageId).executeTakeFirstOrThrow()
  const scope = agentSessionRepository.agentSessionScope(source.tenantId, db)
  const first = await agentSessionRepository.listMemoryPassNativeBrokerReceiptsPage(scope, source.sessionId, source.requestedByUserId, reply.created_at)
  const rows = [...first.rows]
  let after = first.next
  while (after) {
    const page = await agentSessionRepository.listMemoryPassNativeBrokerReceiptsPage(scope, source.sessionId, source.requestedByUserId, reply.created_at, { after })
    rows.push(...page.rows)
    after = page.next
  }
  const refs = new Set<string>()
  for (const row of rows) {
    const envelope = object(row.result_json), result = Object.keys(object(envelope.result)).length ? object(envelope.result) : envelope
    const provenance = object(result.provenance)
    if (Array.isArray(provenance.source_refs)) for (const ref of provenance.source_refs)
      if (typeof ref === 'string' && /^(email_message|asset|contact|person|company|initiative):[\da-f-]{36}$/iu.test(ref)) refs.add(ref)
  }
  return [...refs]
}

const recordText = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(recordText).join('\n')
  return Object.values(object(value)).map(recordText).join('\n')
}

async function authorizeReferencedObjects(db: Kysely<Database>,
  source: Pick<ChatMemoryPassSource, 'tenantId' | 'requestedByUserId'>, nativeRefs: readonly string[]) {
  for (const ref of nativeRefs) {
      const [type,id]=ref.split(':')
      if (!id) return null
      if (type==='person'||type==='contact') {
        const {ContactReadGatewayService}=await import('../../retrieval/ContactReadGatewayService')
        if (!(await new ContactReadGatewayService(db).detail({tenantId:source.tenantId,contactId:id})).contacts.length) return null
      } else if(type==='company') {
        const {CompanyReadGatewayService}=await import('../../retrieval/CompanyReadGatewayService')
        if (!(await new CompanyReadGatewayService(db).detail({tenantId:source.tenantId,companyId:id})).companies.length) return null
      } else if(type==='initiative') {
        const {InitiativeReadGatewayService}=await import('../../retrieval/InitiativeReadGatewayService')
        if (!(await new InitiativeReadGatewayService(db).detail({tenantId:source.tenantId,initiativeId:id,includeArchived:true})).initiatives.length) return null
      } else if(type==='atomic_unit') {
        const {KnowledgeRetractionService}=await import('../../atomic-units/KnowledgeRetractionService')
        if (!await new KnowledgeRetractionService(db).readReceiptUnit({tenantId:source.tenantId,userId:source.requestedByUserId,unitId:id})) return null
      } else if(type==='chat_message') {
        const {readCurrentChatSourceTitles}=await import('../ChatSourceTitleReadService')
        const titles=await readCurrentChatSourceTitles({db,tenantId:source.tenantId,userId:source.requestedByUserId,timeZone:'UTC',
          sources:[{ref,kind:'chat_message',title:'',availability:'untitled'}]})
        if (!titles.length||titles[0]?.availability==='unavailable') return null
      } else if(['task','calendar_event','note','board'].includes(type!)) {
        const {createDefaultReadAdapterRegistry,readWorkspaceDomain}=await import('../../read-adapters/ReadAdapterRegistry')
        const domain=type==='calendar_event'?'calendar':type
        const current=await readWorkspaceDomain(createDefaultReadAdapterRegistry(db),{tenantId:source.tenantId,userId:source.requestedByUserId,
          domain,readMode:'detail',recordRef:ref,answerContract:'explain',count:1} as import('../../read-adapters/ReadAdapterRegistry').WorkspaceReadInput)
        if (!current.records.length) return null
      } else if(/^[a-z_]+:[\da-f-]{36}$/iu.test(ref)) return null

    }
  return true
}

// A preview may describe a whole object. A fact needs a literal UTF-16 span in one
// authorized text stream, never in the serialization of a gateway response.
function nativeQuoteSpan(tenantId: string, objectType: 'email_message' | 'asset', objectId: string,
  text: string, quote: string, previousLength = 0) {
  const start = text.indexOf(quote, Math.max(0, previousLength - quote.length + 1))
  if (start < 0) return null
  return { text, locator: { type: 'text_span' as const,
    segment_ref: { tenant_id: tenantId, object_type: objectType, object_id: objectId },
    start_offset: start, end_offset: start + quote.length } }
}

// A historical receipt can name several readable objects but quote just one.
// Keep a completed search with no match distinct from missing authorization (null).
const readableWithoutMatch = { matched: false } as const

async function readAuthorizedNativeReference(db: Kysely<Database>,
  source: Pick<ChatMemoryPassSource, 'tenantId' | 'requestedByUserId'>,
  selected: { type: 'email_message' | 'document'; id: string }, quote?: string) {
  if (quote !== undefined && !quote.trim()) return null
  const nativeRef = `${selected.type === 'email_message' ? 'email_message' : 'asset'}:${selected.id}`
  if (selected.type === 'email_message') {
    const { EmailRetrievalGatewayService } = await import('../../retrieval/EmailRetrievalGatewayService')
    const gateway = new EmailRetrievalGatewayService(db)
    let cursor: string | undefined, body = ''
    const seen = new Set<string>()
    do {
      const page = await gateway.messageDetail({ tenantId: source.tenantId, userId: source.requestedByUserId,
        messageRef: nativeRef, continuationToken: cursor })
      if (!page.message || (page.message.ref && page.message.ref !== nativeRef)) return null
      const mail = { objectType: 'email_message' as const, objectId: selected.id,
        createdAt: new Date(page.message.effective_at ?? 0), source: 'mail' as const }
      const previousLength = body.length
      body += page.message.body_preview ?? ''
      if (quote === undefined) return { ...mail, text: page.message.subject + '\n' + body,
        locator: { type: 'whole_object' as const } }
      const match = nativeQuoteSpan(source.tenantId, mail.objectType, mail.objectId, body, quote, previousLength)
        ?? (!cursor && nativeQuoteSpan(source.tenantId, mail.objectType, mail.objectId, page.message.subject, quote))
      if (match) return { ...mail, ...match }
      if (page.message.body_truncated === false) return readableWithoutMatch
      cursor = page.continuation_token ?? undefined
      if (cursor && seen.has(cursor)) throw new Error('MEMORY_PASS_SOURCE_CONTINUATION_INVALID')
      if (cursor) seen.add(cursor)
    } while (cursor)
    return readableWithoutMatch
  }
  if (selected.type === 'document') {
    const { WorkspaceDocumentReadGateway } = await import('../../read-adapters/WorkspaceDocumentReadGateway')
    const gateway = new WorkspaceDocumentReadGateway(db)
    let cursor: string | undefined
    const streams = { extracted_text: '', text: '', content: '' }
    const seen = new Set<string>()
    do {
      const page = await gateway.detail({ tenantId: source.tenantId, userId: source.requestedByUserId,
        domain: 'document', answerContract: 'explain', count: 1, readMode: 'detail', recordRef: nativeRef, cursor })
      const [record] = page.records
      if (!record || page.records.length !== 1 || (record.ref && record.ref !== nativeRef)) return null
      const document = { objectType: 'asset' as const, objectId: selected.id, createdAt: new Date(), source: 'document' as const }
      if (quote === undefined) return { ...document, text: recordText(page.records), locator: { type: 'whole_object' as const } }
      for (const field of ['extracted_text', 'text', 'content'] as const) {
        const part = record[field]
        if (typeof part !== 'string') continue
        const previousLength = streams[field].length
        streams[field] += part
        const match = nativeQuoteSpan(source.tenantId, document.objectType, document.objectId, streams[field], quote, previousLength)
        if (match) return { ...document, ...match }
      }
      cursor = page.continuation.token ?? undefined
      if (cursor && seen.has(cursor)) throw new Error('MEMORY_PASS_SOURCE_CONTINUATION_INVALID')
      if (cursor) seen.add(cursor)
    } while (cursor)
    return readableWithoutMatch
  }
  return null
}

type HistoricalArtifact = {
  sourceRunId: string; toolKey: string; args: Record<string, unknown>; text: string
}
type HistoricalArtifactScope = {
  tenantId: string; requestedByUserId: string; before: Date; quote: string
}

async function bindHistoricalArtifact(
  db: Kysely<Database>, input: HistoricalArtifact & HistoricalArtifactScope, sourceReadDb: Kysely<Database>,
): Promise<string[] | null> {
  const parsed = (() => { try { return object(JSON.parse(input.text)) } catch { return {} } })()
  const payload = Object.keys(object(parsed.result)).length ? object(parsed.result) : parsed
  const refs = object(payload.provenance).source_refs
  const declared = Array.isArray(refs) ? refs.filter((ref): ref is string => typeof ref === 'string') : []
  const domain = input.args.source ?? input.args.domain ?? input.args.object_type
  const nativeDomain = ['email', 'mail', 'document', 'asset'].includes(String(domain ?? '')) || /^email_(?:thread|message)_/.test(input.toolKey)
  const declaredNative = declared.filter(ref => /^(email_message|email_thread|asset|document):/.test(ref))
  if (!(await authorizeReferencedObjects(sourceReadDb, input, declared.filter(ref => !declaredNative.includes(ref))))) return null
  if (!nativeDomain && !declaredNative.length) return []
  const receipts = await db.selectFrom('tool_broker_run as broker').select('broker.result_json')
    .where('broker.tenant_id', '=', input.tenantId).where('broker.requested_by', '=', input.requestedByUserId)
    .where('broker.agent_session_run_id', '=', input.sourceRunId).where('broker.status', '=', 'completed')
    .where('broker.created_at', '<=', input.before)
    .$if(typeof parsed.broker_run_id === 'string', q => q.where('broker.id', '=', parsed.broker_run_id))
    .execute()
  const admitted = new Set<string>()
  for (const receipt of receipts) {
    const envelope = object(receipt.result_json)
    const result = Object.keys(object(envelope.result)).length ? object(envelope.result) : envelope
    const current = object(result.provenance).source_refs
    if (Array.isArray(current)) for (const ref of current)
      if (typeof ref === 'string' && /^(email_message|email_thread|asset|document):[\da-f-]{36}$/iu.test(ref)) admitted.add(ref)
  }
  const nativeRefs = declaredNative.length ? declaredNative : [...admitted].filter(ref => input.text.includes(ref.split(':')[1]!))
  if (!nativeRefs.length || nativeRefs.some(ref => !admitted.has(ref))) return null
  return nativeRefs
}

async function authorizeBoundHistoricalArtifact(
  sourceReadDb: Kysely<Database>, input: HistoricalArtifactScope, nativeRefs: readonly string[],
  mail?: { readableRefs: ReadonlySet<string>; matchingRefs: ReadonlySet<string> },
): Promise<boolean> {
  if (!nativeRefs.length) return true
  if (!input.quote.trim()) return false
  let quoteCurrent = false
  for (const ref of new Set(nativeRefs)) {
    const [type, id] = ref.split(':')
    if (!id) return false
    if (type === 'email_message' && mail) {
      if (!mail.readableRefs.has(ref)) return false
      if (mail.matchingRefs.has(ref)) quoteCurrent = true
      continue
    }
    if (type === 'email_thread') {
      const { EmailRetrievalGatewayService } = await import('../../retrieval/EmailRetrievalGatewayService')
      const current = await new EmailRetrievalGatewayService(sourceReadDb).threadConversation({
        tenantId: input.tenantId, userId: input.requestedByUserId, threadRef: ref })
      if (!current.readable || current.selected_thread_ref !== ref) return false
      if (!quoteCurrent) quoteCurrent = current.records.some(record => {
        const subjects = object(record.thread_context).subjects
        return [record.subject, record.body_text, record.text, ...(Array.isArray(subjects) ? subjects : [])]
          .some(field => typeof field === 'string' && field.includes(input.quote))
      })
      continue
    }
    if (!['email_message', 'asset', 'document'].includes(type!)) return false
    const selected = { type: type === 'email_message' ? 'email_message' as const : 'document' as const, id }
    const current = await readAuthorizedNativeReference(sourceReadDb, input, selected, quoteCurrent ? undefined : input.quote)
    if (!current) return false
    if ('locator' in current && current.locator.type === 'text_span') quoteCurrent = true
  }
  return quoteCurrent
}

function isHistoricalAccessDenied(error: unknown): boolean {
  const value = object(error)
  return [401, 403, 404].includes(Number(value.statusCode ?? value.status)) ||
    ['not_found', 'forbidden', 'MAILBOX_SCOPE_DENIED', 'EMAIL_MAILBOX_SCOPE_DENIED'].includes(String(value.code))
}

/** Current product-gateway authorization for an already authenticated historical tool step.
 * The caller supplies the independently checked run/step cutoff; this is not a memory-pass identity. */
export async function authorizeHistoricalToolArtifact(
  db: Kysely<Database>, input: HistoricalArtifact & HistoricalArtifactScope, sourceReadDb: Kysely<Database> = db,
): Promise<boolean> {
  try {
    const nativeRefs = await bindHistoricalArtifact(db, input, sourceReadDb)
    return nativeRefs !== null && await authorizeBoundHistoricalArtifact(sourceReadDb, input, nativeRefs)
  } catch (error) {
    if (isHistoricalAccessDenied(error)) return false
    throw error
  }
}

/** Shortened my_topics receipts share one mailbox read per historical page. The writer
 * still opens each selected quote with the canonical evidence and label checks. */
export async function authorizeShortenedHistoricalMailArtifacts(
  db: Kysely<Database>, scope: HistoricalArtifactScope, artifacts: readonly (HistoricalArtifact & { stepId: string })[],
): Promise<Map<string, boolean | { error: unknown }>> {
  const results = new Map<string, boolean | { error: unknown }>()
  const bound = new Map<string, string[]>()
  const mailRefs = new Set<string>()
  for (const artifact of artifacts) {
    try {
      const refs = await bindHistoricalArtifact(db, { ...artifact, ...scope }, db)
      if (!refs) {
        results.set(artifact.stepId, false)
        continue
      }
      bound.set(artifact.stepId, refs)
      for (const ref of refs) if (ref.startsWith('email_message:')) mailRefs.add(ref)
    } catch (error) {
      results.set(artifact.stepId, isHistoricalAccessDenied(error) ? false : { error })
    }
  }

  const { EmailRetrievalGatewayService } = await import('../../retrieval/EmailRetrievalGatewayService')
  try {
    const mail = await new EmailRetrievalGatewayService(db).readStoredMessageQuoteCandidates({
      tenantId: scope.tenantId, userId: scope.requestedByUserId, refs: [...mailRefs], quote: scope.quote,
    })
    for (const [stepId, refs] of bound) {
      try {
        results.set(stepId, await authorizeBoundHistoricalArtifact(db, scope, refs, mail))
      } catch (error) {
        results.set(stepId, isHistoricalAccessDenied(error) ? false : { error })
      }
    }
  } catch (error) {
    for (const stepId of bound.keys()) results.set(stepId, isHistoricalAccessDenied(error) ? false : { error })
  }
  return results
}

/** Permission is re-evaluated by the same gateways used for product reads, not by a copied SQL policy. */
async function readMemoryPassExternalSourceInternal(db: Kysely<Database>, source: ChatMemoryPassSource,
  selected: MemoryCommitSource, quote?: string) {
  // Earlier-note quotes are admitted only by the governed historical scratchpad writer.
  if (selected.type === 'atomic_unit') return null
  if (selected.type === 'agent_session_step') {
    const reply = await db.selectFrom('chat_messages').select('created_at').where('thread_id', '=', source.threadId)
      .where('id', '=', source.replyMessageId).executeTakeFirstOrThrow()
    const step = await agentSessionRepository.memoryPassReadExternalStep(agentSessionRepository.agentSessionScope(source.tenantId, db), source.sessionId, selected.id, reply.created_at)
    if (!step) return null
    // Native mail/document results must be re-opened through their current permission gateway.
    if (['email', 'mail', 'document', 'asset'].includes(String(step.input_json?.domain ?? ''))) return null
    const result = step.result_json?.tool_result
    const parsed=typeof result==='string'?(()=>{try{return object(JSON.parse(result))}catch{return {}}})():object(result)
    const payload=Object.keys(object(parsed.result)).length?object(parsed.result):parsed
    const refs=object(payload.provenance).source_refs
    const nativeRefs=Array.isArray(refs)?refs.filter((r):r is string=>typeof r==='string'):[]
    if (nativeRefs.some(ref=>/^(email_message|email_thread|asset|document):/u.test(ref))) return null
    if (!(await authorizeReferencedObjects(db, source, nativeRefs))) return null
    const text = typeof result === 'string' ? result : JSON.stringify(result)
    if (!text || quote && !text.includes(quote)) return null
    return { text, objectType: 'chat_run' as const, objectId: step.run_id, createdAt: step.created_at,
      source: /^(web_search|web_browse|web_fetch|fetch_url)$/u.test(step.tool_key) || step.input_json?.domain === 'web' ? 'web' as const : 'tool' as const,
      locator: { type: 'tool_artifact' as const, artifact_ref: { tenant_id: source.tenantId, object_type: 'chat_run' as const, object_id: step.run_id },
        result_path: ['steps', `step-${selected.id}`, 'tool_result'] } }
  }
  const nativeRef = `${selected.type === 'email_message' ? 'email_message' : 'asset'}:${selected.id}`
  if (!(await readMemoryPassNativeReferences(db, source)).includes(nativeRef)) return null
  const native = await readAuthorizedNativeReference(db, source, {
    type: selected.type === 'email_message' ? 'email_message' : 'document', id: selected.id,
  }, quote)
  return native && 'locator' in native ? native : null
}

/** Permission loss is an entry rejection; transient infrastructure errors still fail the pass honestly. */
export async function readMemoryPassExternalSource(db:Kysely<Database>,source:ChatMemoryPassSource,selected:MemoryCommitSource,quote?:string) {
  try { return await readMemoryPassExternalSourceInternal(db,source,selected,quote) }
  catch(error) {
    const e=object(error)
    if ([401,403,404].includes(Number(e.statusCode??e.status)) || ['not_found','forbidden','MAILBOX_SCOPE_DENIED','EMAIL_MAILBOX_SCOPE_DENIED'].includes(String(e.code))) return null
    throw error
  }
}

/** A short object ref resolves to this exact current readable ID, even when names are ambiguous. */
export async function readMemoryPassKnownObject(db:Kysely<Database>,scope:Pick<ChatMemoryPassSource,'tenantId'>,
  selected:{id:string;type:'person'|'company'|'topic';name:string;ref:string}) {
  let name:string|undefined
  if (selected.type==='person') {
    const {ContactReadGatewayService}=await import('../../retrieval/ContactReadGatewayService')
    name=(await new ContactReadGatewayService(db).detail({tenantId:scope.tenantId,contactId:selected.id})).contacts[0]?.display_name
  } else if(selected.type==='company') {
    const {CompanyReadGatewayService}=await import('../../retrieval/CompanyReadGatewayService')
    name=(await new CompanyReadGatewayService(db).detail({tenantId:scope.tenantId,companyId:selected.id})).companies[0]?.name
  } else {
    const {InitiativeReadGatewayService}=await import('../../retrieval/InitiativeReadGatewayService')
    name=(await new InitiativeReadGatewayService(db).detail({tenantId:scope.tenantId,initiativeId:selected.id,includeArchived:true})).initiatives[0]?.name
  }
  return name?{...selected,name}:null
}
