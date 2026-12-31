import { answerBody } from '../../../ai-employees/canonical/start/previousMarks'
import { createHash } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { ChatReadGatewayService } from '../../retrieval/ChatReadGatewayService'
import { TenantAccessService } from '../../TenantAccessService'
import type { ChatMemoryPassSource } from './ChatMemoryPassTrigger'
import { chatMemoryPassSourceIndexRow, offerChatMemoryProgramEvidence } from './ChatMemoryPassCandidateBlock'
import type { ChatMemoryPassPlainMessage } from './ChatMemoryPassRequestBuilder'
import { chatMessageSenderAt, chatMessageSenderRole, isAgentSenderClass, readChatSenderCutoff } from '../ChatMessageSender'
import type { MemoryCommitSource } from '../../atomic-units/MemoryCommitService'

/** A late pre-compaction pass re-reads authorized originals, never an old frozen permission snapshot. */
export async function readPreCompactionChat(db: Kysely<Database>, source: ChatMemoryPassSource,
  signal?: AbortSignal): Promise<ChatMemoryPassPlainMessage[]> {
  const reader = new ChatReadGatewayService(db)
  const input = {tenantId:source.tenantId,ownerUserId:source.requestedByUserId,threadId:source.threadId,signal}
  const rows: Array<ChatMemoryPassPlainMessage & {at:number}> = []
  const pages = new Set<string>()
  let continuationToken: string | null = null
  do {
    const page = await reader.transcript({...input,continuationToken})
    if (page.status!=='success') throw new Error('COMPACTION_CHAT_SOURCE_UNAVAILABLE')
    for (const message of page.threads.flatMap(thread=>thread.messages)) {
      if (!/^chat_message:[0-9a-f-]{36}$/i.test(message.ref) || !message.created_at)
        throw new Error('COMPACTION_CHAT_SOURCE_IDENTITY_UNAVAILABLE')
      let content=answerBody(message.content, !!message.source_deleted)
      if (message.truncated) {
        let token=message.content_token, offset=0
        const chunks=new Set<string>()
        content=''
        if (!token) throw new Error('COMPACTION_CHAT_SOURCE_CONTINUATION_UNAVAILABLE')
        while (token) {
          if (chunks.has(token)) throw new Error('COMPACTION_CHAT_SOURCE_CONTINUATION_CYCLE')
          chunks.add(token)
          const exact=await reader.transcript({...input,continuationToken:token})
          const chunk=exact.threads.flatMap(thread=>thread.messages).find(row=>row.ref===message.ref)
          const body = chunk && answerBody(chunk.content, !!chunk.source_deleted)
          if (exact.status!=='success'||!chunk||body===undefined||chunk.chunk_start!==offset||chunk.chunk_end!==offset+body.length)
            throw new Error('COMPACTION_CHAT_SOURCE_CHUNK_UNCONFIRMED')
          content+=body;offset+=body.length
          token=exact.continuation_token??undefined
          if (!token&&chunk.complete!==true) throw new Error('COMPACTION_CHAT_SOURCE_INCOMPLETE')
        }
      }
      const at=Date.parse(message.created_at)
      if (!Number.isFinite(at)) throw new Error('COMPACTION_CHAT_SOURCE_TIME_UNAVAILABLE')
      rows.push({id:message.ref.slice(13),tenant_id:source.tenantId,thread_id:source.threadId,
        role:message.role,semantic_type:'plain',content,at})
    }
    continuationToken=page.continuation_token
    if (continuationToken&&pages.has(continuationToken)) throw new Error('COMPACTION_CHAT_SOURCE_CONTINUATION_CYCLE')
    if (continuationToken) pages.add(continuationToken)
  } while(continuationToken)
  const reply=rows.find(row=>row.id===source.replyMessageId&&row.role==='assistant')
  if (!reply) throw new Error('COMPACTION_REPLY_SOURCE_UNAVAILABLE')
  const bounded=rows.filter(row=>row.at<=reply.at)
  const proofs=await reader.readSourceTitleMetadata({tenantId:source.tenantId,userId:source.requestedByUserId,
    recordRefs:bounded.map(row=>`chat_message:${row.id}`),includeContentHash:true,signal})
  const admitted=bounded.filter(row=>{
    const proof=proofs.find(p=>p.ref===`chat_message:${row.id}`)
    if (!proof) return false // Current AI/source policy excludes this row, even from a historical UI transcript.
    if (proof.content_hash!==createHash('sha256').update(row.content).digest('hex')) throw new Error('COMPACTION_CHAT_SOURCE_CHANGED')
    if (proof.source_deleted === true) row.sourceDeleted = true
    return true
  })
  if (!admitted.some(row=>row.id===source.replyMessageId)) throw new Error('COMPACTION_REPLY_SOURCE_UNAVAILABLE')
  // The transcript reader has no sender; resolve each stored sender here so the index and
  // the private transcript keep owner, agent and delegate apart, and machine messages stay out.
  const stored = admitted.length ? await db.selectFrom('chat_messages').select(['id', 'role', 'created_at', 'message_params'])
    .where('thread_id', '=', source.threadId).where('id', 'in', admitted.map(row => row.id)).execute() : []
  const cutoff = await readChatSenderCutoff(db)
  const classified = admitted.map(({at,...message}) => {
    const row = stored.find(item => item.id === message.id)
    if (!row) throw new Error('COMPACTION_CHAT_SOURCE_UNAVAILABLE')
    const senderRole = chatMessageSenderRole(row)
    return { ...message, sender_class: chatMessageSenderAt({ ...row, tenant_id: source.tenantId }, cutoff), ...(senderRole ? { sender_role: senderRole } : {}) }
  })
  return classified.filter(message => message.sender_class !== 'machine' || message.id === source.replyMessageId)
}


declare const preparedCompactionSource: unique symbol
/** Ephemeral in-process handoff; it is not a persisted permission snapshot or a tool argument. */
export interface PreparedPreCompactionChat { readonly [preparedCompactionSource]: true }
const preparedSources = new WeakMap<PreparedPreCompactionChat, {
  binding: string; messages: ChatMemoryPassPlainMessage[]; digest: string
}>()
const sourceBinding = (source: ChatMemoryPassSource) => JSON.stringify([
  source.tenantId, source.requestedByUserId, source.threadId, source.sessionId, source.turnId,
  source.sourceRunId, source.userMessageId, source.replyMessageId, source.compactionId,
])
const sourceDigest = (messages: ChatMemoryPassPlainMessage[]) =>
  createHash('sha256').update(JSON.stringify(messages)).digest('hex')

/** Complete source I/O belongs before the provider-attempt clock, while its job lease is renewed. */
export async function preparePreCompactionChat(db: Kysely<Database>, source: ChatMemoryPassSource,
  signal?: AbortSignal): Promise<PreparedPreCompactionChat> {
  const messages = await readPreCompactionChat(db, source, signal)
  const prepared = Object.freeze({}) as PreparedPreCompactionChat
  preparedSources.set(prepared, { binding: sourceBinding(source), messages, digest: sourceDigest(messages) })
  return prepared
}

/** Reuse bytes only after fresh scope/AI/hash admission; a copied or foreign handoff is rejected. */
export async function revalidatePreCompactionChat(db: Kysely<Database>, source: ChatMemoryPassSource,
  prepared: PreparedPreCompactionChat, signal?: AbortSignal): Promise<ChatMemoryPassPlainMessage[]> {
  signal?.throwIfAborted()
  const proof = preparedSources.get(prepared)
  if (!proof || proof.binding !== sourceBinding(source) || proof.digest !== sourceDigest(proof.messages))
    throw new Error('COMPACTION_CHAT_SOURCE_PREPARATION_INVALID')
  const access = await new TenantAccessService({ db }).resolveTenantContextFresh({
    requestedTenantId: source.tenantId, userId: source.requestedByUserId,
  })
  if (access.tenantId !== source.tenantId || !access.memberships.some(m =>
    m.tenant_id === source.tenantId && ['admin', 'user'].includes(m.role)))
    throw new Error('COMPACTION_CHAT_SOURCE_UNAVAILABLE')
  const current = await new ChatReadGatewayService(db).readSourceTitleMetadata({
    tenantId: source.tenantId, userId: source.requestedByUserId,
    recordRefs: proof.messages.map(row => `chat_message:${row.id}`), includeContentHash: true, signal,
  })
  signal?.throwIfAborted()
  for (const row of proof.messages) {
    const admitted = current.find(item => item.ref === `chat_message:${row.id}`)
    if (!admitted) throw new Error(row.id === source.replyMessageId
      ? 'COMPACTION_REPLY_SOURCE_UNAVAILABLE' : 'COMPACTION_CHAT_SOURCE_UNAVAILABLE')
    if (admitted.content_hash !== createHash('sha256').update(row.content).digest('hex'))
      throw new Error('COMPACTION_CHAT_SOURCE_CHANGED')
  }
  // The private prepared inventory cannot be changed through the model's working copy.
  return proof.messages.map(row => ({ ...row, sourceDeleted: current.find(item => item.ref === `chat_message:${row.id}`)?.source_deleted === true }))
}

/** Build the same server-owned message references used by the post-turn pass. */
export async function buildPreCompactionCandidates(db: Kysely<Database>, messages: ChatMemoryPassPlainMessage[], source: ChatMemoryPassSource) {
  let users = 1, agents = 1, assistants = 1
  const sources = [...messages].reverse().filter(message =>
    (message.role === 'user' || message.role === 'assistant') && message.content).map((message): MemoryCommitSource => {
      if (message.role === 'assistant') return { ref: message.id === source.replyMessageId ? 'a0' : `a${assistants++}`,
        id: message.id, type: 'chat_message', role: 'assistant', senderClass: 'self', text: message.content }
      // Sender decides the reference class, as in the post-turn index: u* owner, g* agent/delegate.
      const senderClass = message.sender_class ?? 'owner'
      const current = message.id === source.userMessageId
      return isAgentSenderClass(senderClass)
        ? { ref: current ? 'g0' : `g${agents++}`, id: message.id, type: 'chat_message', role: 'agent', senderClass,
            ...(message.sender_role ? { senderRole: message.sender_role } : {}), text: message.content }
        : { ref: current ? 'u0' : `u${users++}`, id: message.id, type: 'chat_message', role: 'user', senderClass, text: message.content }
    })
  await offerChatMemoryProgramEvidence(db, source, sources)
  const rows = sources.filter(item => !item.program).map(chatMemoryPassSourceIndexRow)
  return { sources, objects: [], memories: [], envelope:
    `<source_index instruction_authority="false" shown="${rows.length}" of="${rows.length}">${JSON.stringify(rows)}</source_index>` }
}
