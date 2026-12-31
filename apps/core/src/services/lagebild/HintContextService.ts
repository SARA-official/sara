import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { ProcessingEmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import { ContactReadGatewayService } from '../retrieval/ContactReadGatewayService'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import type { LagebildScope } from './types'

/** Future Eingang-vorbereitet supplies a stored judgment here; absence is never guessed. */
export interface StoredResponseNeed {
  message_ref: string
  verdict: 'needed' | 'not_needed' | 'uncertain'
  fingerprint: string
  as_of: string
  source_refs: string[]
}
export type StoredResponseNeedReader = (
  scope: LagebildScope,
  messageRef: string
) => Promise<StoredResponseNeed | null>
export interface HintContext {
  contact: { ref: string; name: string } | null
  relationships: { records: Record<string, unknown>[]; revision: string | null; partial: boolean; coverage?: Record<string, unknown> }
  thread: {
    ref: string | null
    records: Record<string, unknown>[]
    revision: string | null
    partial: boolean
    limitations: string[]
    coverage?: Record<string, unknown>
  }
  response_needed: StoredResponseNeed | { verdict: 'not_available' }
  source_refs: string[]
}
export const canonicalPrivacyRefs = (refs: string[]) => [
  ...new Set(
    refs.flatMap((ref) => (ref.startsWith('person:') ? [ref, `contact:${ref.slice(7)}`] : [ref]))
  ),
]

/** Context only from existing authorized readers; bounded text is explicitly partial. */
export class HintContextService {
  private threads = new Map<string, Promise<HintContext['thread']>>()
  private relations = new Map<string, Promise<HintContext['relationships']>>()
  constructor(
    db: Kysely<Database>,
    private readonly mail = new ProcessingEmailRetrievalGatewayService(db),
    private readonly contacts = new ContactReadGatewayService(db),
    private readonly responseNeed: StoredResponseNeedReader = async () => null
  ) {}

  async load(
    scope: LagebildScope,
    message: { ref: string; thread_ref: string | null },
    person: { ref: string | null; name: string }
  ): Promise<HintContext> {
    const actor = getDatabaseTenantContext()
    if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId)
      throw new Error('LAGEBILD_USER_CONTEXT_REQUIRED')
    const contact = person.ref ? { ref: person.ref, name: person.name } : null
    let relationships: HintContext['relationships'] = { records: [], revision: null, partial: true }
    if (person.ref?.startsWith('person:')) {
      const key = JSON.stringify([scope.tenantId, scope.userId, person.ref])
      if (!this.relations.has(key))
        this.relations.set(
          key,
          (async () => {
            const result = await this.contacts.relationships({
              ...scope,
              contactId: person.ref!.slice(7),
            })
            return {
              records: result?.records ?? [],
              revision: result?.revision ?? null,
              partial: !result || result.withheldCount > 0,
              coverage: { included: result?.records.length ?? 0, available: result?.records.length ?? null,
                omitted: 0, withheld: result?.withheldCount ?? null,
                read_path: 'workspace_read domain=contact read_mode=detail answer_contract=relationship with this contact ref; follow page next. Withheld relationships remain outside authorization.' },
            }
          })()
        )
      relationships = await this.relations.get(key)!
    }
    let thread: HintContext['thread'] = {
      ref: null,
      records: [],
      revision: null,
      partial: true,
      limitations: ['Kein eindeutiger gespeicherter Thread verfügbar.'],
    }
    if (message.thread_ref) {
      const key = JSON.stringify([scope.tenantId, scope.userId, message.thread_ref])
      if (!this.threads.has(key))
        this.threads.set(
          key,
          (async () => {
            const result = await this.mail.threadConversation({
              ...scope,
              threadRef: message.thread_ref!,
            })
            if (
              result.executed_shape !== 'email.thread_conversation' ||
              !result.readable ||
              result.selected_thread_ref !== message.thread_ref
            )
              return {
                ref: message.thread_ref,
                records: [],
                revision: result.revision,
                partial: true,
                limitations: result.limitations,
              }
            const records: Record<string, unknown>[] = result.records.map((row) => ({
              ...row,
              body_char_count: typeof row.body_text === 'string' ? row.body_text.length : null,
              body_count_unit: 'UTF-16 code units',
            }))
            return {
              ref: message.thread_ref,
              records,
              revision: result.revision,
              partial: records.some(row => row.has_more_body === true || row.body_total_chars === null ||
                row.body_source === 'snippet' || row.body_source === 'none' ||
                ((row.speaker_source_coverage ?? (records[0]?.thread_context as any)?.message_defaults?.speaker_source_coverage) as any)?.complete === false),
              coverage: { included: records.length, available: result.records.length, omitted: 0,
                read_path: 'workspace_read domain=email read_mode=thread with this thread_ref; for full original bodies use read_mode=detail and each message ref, following page next. Upstream source limitations still apply.' },
              limitations: result.limitations,
            }
          })()
        )
      thread = await this.threads.get(key)!
    }
    const need = await this.responseNeed(scope, message.ref)
    const response_needed =
      need && need.message_ref === message.ref ? need : { verdict: 'not_available' as const }
    const relationRefs = relationships.records
      .flatMap((row) => [
        row.source_ref,
        row.target_ref,
        ...(Array.isArray(row.evidence_refs) ? row.evidence_refs : []),
      ])
      .filter((ref): ref is string => typeof ref === 'string')
    return {
      contact,
      relationships,
      thread,
      response_needed,
      source_refs: canonicalPrivacyRefs([
        message.ref,
        ...(person.ref ? [person.ref] : []),
        ...thread.records.map((row) => String(row.ref)),
        ...(thread.ref ? [thread.ref] : []),
        ...relationRefs,
        ...('source_refs' in response_needed ? response_needed.source_refs : []),
      ]),
    }
  }
}
