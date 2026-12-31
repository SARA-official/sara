import type {
  ContactCreation,
  ContactByEmailInput,
  ContactByEmailResult,
  ContactDetailInput,
  ContactDetailResult,
  ContactIdentityResolution,
  ContactListInput,
  ContactListResult,
  ExternalContactSourceInput,
  ExternalContactSourceResult,
} from '../retrieval/ContactReadGatewayService'
import { parseContactRecordRef, isExternalContactSourceCursor } from '../retrieval/ContactReadGatewayService'
import type {readContactRelationships} from './ContactRelationshipReadGateway'
import type { AnswerContract } from './answerability'
import {
  buildReadAdapterResult,
  readCursorBinding,encodeReadOffsetCursor,decodeReadOffsetCursor,
  type ReadAdapter,
  type ReadAdapterAuthority,
  type ReadAdapterMeta,
  type ReadAdapterResult,
  ReadAdapterRequestError,
  type WorkspaceReadInputBase,
} from './ReadAdapter'
import type { ToolBrokerIntent } from '../../toolbroker/types'
import type { WorkspaceReadInput } from './ReadAdapterRegistry'

export const CONTACT_READ_DOMAIN = 'contact'

export type ContactReadMode = 'list' | 'detail' | 'by_email' | 'open_and_new'

export interface ContactWorkspaceReadInput extends WorkspaceReadInputBase, ContactCreation {
  cursor?: string
  domain: typeof CONTACT_READ_DOMAIN
  readMode: ContactReadMode
  /** Whole-word person-book match. Never a substring, never matched against an address. */
  name?: string
  /** Exact normalized address. Required for readMode=by_email. */
  email?: string
  /** Required for readMode=detail. */
  recordRef?: string
  /** Server only: what readMode=open_and_new may read from other domains. A kind without `true` is not read. */
  contextAccess?: ToolBrokerIntent['calendar_context_access']
}

/**
 * The canonical contact reader, as a port.
 *
 * `ContactReadGatewayService` satisfies this structurally. The adapter selects a shape, applies the
 * one ambiguity rule this domain has, and packages the result; it runs no query of its own.
 */
export interface ContactCanonicalReadGateway {
  list(input: ContactListInput): Promise<ContactListResult>
  detail(input: ContactDetailInput): Promise<ContactDetailResult>
  byEmail(input: ContactByEmailInput): Promise<ContactByEmailResult>
  externalSources?(input: ExternalContactSourceInput): Promise<ExternalContactSourceResult>
  relationships?(input:{tenantId:string;userId:string;contactId:string;signal?:AbortSignal}):ReturnType<typeof readContactRelationships>
}

/**
 * Contracts this domain cannot serve, and the shape that discloses each refusal.
 *
 * Split by reason rather than collapsed into one refusal, because the reasons are different and the
 * trace should say which one applied. Relationship detail reads the current recorded graph;
 * `explain` and `research` are refused because the person book carries no evidence semantics at all
 * and the research path owns that work (doc 10 §1, §3). `aggregate` is refused for the same reason
 * email refuses it: no counting shape has been reviewed here, and a bounded scan reported as a count
 * is the failure this whole design exists to stop.
 */
const UNSERVED_SHAPES: Partial<Record<AnswerContract, string>> = {
  explain: 'contact.interpretive_unavailable',
  research: 'contact.interpretive_unavailable',
  aggregate: 'contact.aggregate_unavailable',
}

const UNSERVED_LIMITATIONS: Readonly<Record<string, string>> = Object.freeze({
  'contact.relationship_unavailable':
    'This contact reader has no relationship-read implementation, so no graph was read. Read recorded knowledge or original evidence; do not infer that the relationship graph is empty.',
  'contact.interpretive_unavailable':
    'Contact reads carry no evidence semantics: the person book holds recorded facts about people, not material to interpret. Route explanation and research questions to evidence research.',
  'contact.aggregate_unavailable':
    'No counting shape has been reviewed for contacts, so this read did not count anything. Do not state a number.',
})

function authority(): ReadAdapterAuthority {
  return {
    entity: 'person',
    source_of_truth: 'canonical-contact-read-gateway',
    tenant_scoped: true,
    read_path: 'canonical_domain_service',
  }
}

function invalid(message: string): never {
  throw new ReadAdapterRequestError('invalid_request', message)
}

/**
 * Contract plus read mode to executed shape. Deterministic, and it never re-routes.
 *
 * A contract this domain cannot serve returns the disclosing shape rather than the nearest shape
 * that happens to run: handing a `relationship` question a list of names is how an absent capability
 * becomes a confident answer nobody reviewed.
 */
export function selectContactReadShape(input: {
  answerContract: AnswerContract
  readMode: ContactReadMode
}): string {
  const unserved = UNSERVED_SHAPES[input.answerContract]
  if (unserved) return unserved
  if(input.answerContract==='relationship'&&input.readMode==='detail')return 'contact.relationships'
  return `contact.${input.readMode}`
}

/**
 * Contact-specific validation and shape selection over the one canonical contact reader.
 *
 * The adapter does not compute the tri-state; it reports what it ran and what it covered and the
 * shared rule decides.
 */
export class ContactReadAdapter implements ReadAdapter<
  ContactWorkspaceReadInput,
  Record<string, unknown>
> {
  readonly entity = CONTACT_READ_DOMAIN

  constructor(
    private readonly gateway: ContactCanonicalReadGateway,
    /** Serves readMode=open_and_new from the readers of all domains. */
    readonly overview?: (
      input: ContactWorkspaceReadInput, read: (input: WorkspaceReadInput) => Promise<ReadAdapterResult<Record<string, unknown>>>,
      /** The time each of them may take. */
      timeoutMs?: number,
    ) => Promise<ReadAdapterResult<Record<string, unknown>>>
  ) {}

  async read(
    input: ContactWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    // Conditional requiredness cannot be expressed inside a discriminated-union member, so it is
    // enforced here and names the exact field. A field that belongs to another read mode fails the
    // same way rather than being accepted and ignored: silent acceptance of a filter nobody applies
    // is the defect class this facade replaced.
    if ((input.createdAt || input.createdOrder) && input.readMode !== 'list' && input.readMode !== 'by_email')
      invalid('Filter or order contact creation times with read_mode=list or by_email.')
    if (input.cursor && input.readMode === 'detail' && input.answerContract!=='relationship') {
      invalid('workspace_read cursor continues lists, not read_mode=detail.')
    }
    switch (input.readMode) {
      case 'list':
        if (input.recordRef) {
          invalid(
            'workspace_read contact read_mode=list does not take record_ref. Use read_mode=detail to read one contact by reference.'
          )
        }
        if (input.email) {
          invalid(
            'workspace_read contact read_mode=list does not take email. Use read_mode=by_email to find the contacts holding one exact address.'
          )
        }
        break
      case 'detail':
        if (!input.recordRef) {
          invalid('workspace_read contact read_mode=detail requires record_ref (person:<uuid>).')
        }
        if (input.name || input.email) {
          invalid(
            'workspace_read contact read_mode=detail is addressed by record_ref alone; name and email are not applied to it.'
          )
        }
        break
      case 'by_email':
        if (!input.email) {
          invalid('workspace_read contact read_mode=by_email requires email.')
        }
        if (input.name || input.recordRef) {
          invalid(
            'workspace_read contact read_mode=by_email matches one exact address; name and record_ref are not applied to it.'
          )
        }
        break
      default:
        invalid("workspace_read contact read_mode must be 'list', 'detail', 'by_email', or 'open_and_new'.")
    }

    const shape = selectContactReadShape({
      answerContract: input.answerContract,
      readMode: input.readMode,
    })
    if (shape in UNSERVED_LIMITATIONS) return this.unservedRead(input, shape)

    if (input.readMode === 'detail'&&input.answerContract==='relationship') return this.relationships(input)
    if (input.readMode === 'detail') return this.detail(input)
    if (input.readMode === 'by_email') return this.byEmail(input)
    return this.list(input)
  }

  private async list(
    input: ContactWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    if (input.cursor && isExternalContactSourceCursor({ ...input })) return this.externalSources(input)
    const result = await this.gateway.list({
      tenantId: input.tenantId,
      userId: input.userId,
      cursor: input.cursor,
      createdAt: input.createdAt, createdOrder: input.createdOrder,
      name: input.name,
      count: input.count,
      signal: input.signal,
    })

    if (result.contacts.length === 0 && result.matched_person_count === 0 &&
        result.coverage.predicate_exhausted && !result.coverage.has_more)
      return this.externalSources(input, result)

    return this.envelope({
      input,
      executedShape: result.executed_shape,
      records: result.contacts as unknown as Array<Record<string, unknown>>,
      sourceRefs: result.contacts.map((contact) => contact.ref),
      resolution: result.resolution ?? this.listAmbiguity(input, result),
      coverage: result.coverage,
      limitations: [
        ...result.limitations,
        ...(input.answerContract==='relationship'?['These are identity candidates, not relationship evidence. Read the chosen person record_ref with read_mode=detail and answer_contract=relationship for recorded relationships.']:[]),
        ...(result.matched_person_count > 1 && (input.name?.trim().length ?? 0) > 0
          ? [
              `This name matched ${result.matched_person_count} contacts and this read picked none of them.`,
            ]
          : []),
      ],
      continuation: result.continuation,
      stageTimings: result.stage_timings,
    })
  }

  /**
   * Preserve ambiguity for fact and relationship reads, and for spelling candidates under
   * every contract. The gateway supplies any positive identity resolution.
   */
  private listAmbiguity(
    input: ContactWorkspaceReadInput,
    result: ContactListResult
  ): ContactIdentityResolution | null {
    const named = (input.name?.trim().length ?? 0) > 0
    const spellingCandidates = result.retrieval.name_match === 'similar_spelling'
    if (result.matched_person_count === 0) return null
    if (!spellingCandidates && (!named || result.matched_person_count === 1 ||
        (input.answerContract !== 'fact' && input.answerContract !== 'relationship'))) return null
    return {
      input_kind: 'name',
      method: 'person_book',
      outcome: 'ambiguous',
      matched_person_count: result.matched_person_count,
      address_count: 0,
      // The count is the truth about the match; the list is bounded. Reporting the bounded length as
      // the count would understate an ambiguity precisely when it is worst.
      alternatives_count: result.matched_person_count,
      alternatives: result.matched_alternatives,
      name_tokens: result.retrieval.name_tokens,
    }
  }

  private async byEmail(
    input: ContactWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    if (input.cursor && isExternalContactSourceCursor({ ...input })) return this.externalSources(input)
    const result = await this.gateway.byEmail({
      tenantId: input.tenantId,
      userId: input.userId,
      cursor: input.cursor,
      createdAt: input.createdAt, createdOrder: input.createdOrder,
      email: input.email!,
      count: input.count,
      signal: input.signal,
    })

    if (result.contacts.length === 0 && result.resolution.matched_person_count === 0 &&
        result.coverage.predicate_exhausted && !result.coverage.has_more)
      return this.externalSources(input, result)

    return this.envelope({
      input,
      executedShape: result.executed_shape,
      records: result.contacts as unknown as Array<Record<string, unknown>>,
      sourceRefs: result.contacts.map((contact) => contact.ref),
      resolution: result.resolution,
      coverage: result.coverage,
      limitations: [...result.limitations,...(input.answerContract==='relationship'?[
        'These are resolved identity records. Read one chosen person record_ref with read_mode=detail and answer_contract=relationship to read its relationship graph.']:[])],
      continuation: result.continuation,
      stageTimings: result.stage_timings,
    })
  }

  /** User-facing fallback only. Synchronized source refs never enter canonical identity resolution. */
  private async externalSources(
    input: ContactWorkspaceReadInput,
    crm?: ContactListResult | ContactByEmailResult
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    const unavailable = () =>
      this.envelope({
        input,
        executedShape: `contact.external.${input.readMode}`,
        records: [],
        sourceRefs: [],
        resolution: null,
        coverage: {
          returned_count: 0,
          requested_count: input.count,
          has_more: false,
          predicate_exhausted: false,
          negative_claims_allowed: false,
          examined_count: 0,
        },
        limitations: [
          ...(crm?.limitations ?? []),
          input.createdAt ? 'External contacts lack creation times, so only CRM contacts could be checked against this date.'
            : 'Synchronized external contact sources could not be searched; this does not prove that no contact exists.',
        ],
        stageTimings: crm?.stage_timings,
      })
    if (input.createdAt || !this.gateway.externalSources) return unavailable()
    try {
      const result = await this.gateway.externalSources({
        tenantId: input.tenantId,
        userId: input.userId,
        name: input.name,
        email: input.email,
        cursor: input.cursor,
        createdOrder: input.createdOrder,
        count: input.count,
        signal: input.signal,
        crmNegativeClaimsAllowed: crm?.coverage.negative_claims_allowed === true,
      })
      const stageTimings = crm
        ? {
            pool_wait_ms: crm.stage_timings.pool_wait_ms + result.stage_timings.pool_wait_ms,
            book_scan_ms: crm.stage_timings.book_scan_ms + result.stage_timings.book_scan_ms,
            match_ms: crm.stage_timings.match_ms + result.stage_timings.match_ms,
            enrichment_ms: crm.stage_timings.enrichment_ms + result.stage_timings.enrichment_ms,
          }
        : result.stage_timings
      return this.envelope({
        input,
        executedShape: result.executed_shape,
        records: result.records as unknown as Array<Record<string, unknown>>,
        sourceRefs: result.records.flatMap((record) =>
          record.source_records.map((source) => source.ref)
        ),
        resolution:
          result.records.length === 0 &&
          result.coverage.negative_claims_allowed &&
          crm?.executed_shape === 'contact.by_email'
            ? crm.resolution
            : null,
        coverage: result.coverage,
        continuation: result.continuation,
        limitations: [...(crm?.limitations ?? []), ...result.limitations],
        stageTimings,
      })
    } catch {
      input.signal?.throwIfAborted()
      return unavailable()
    }
  }

  private async detail(
    input: ContactWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    let contactId: string
    try {
      contactId = parseContactRecordRef(input.recordRef!)
    } catch (error) {
      invalid(
        `workspace_read contact read_mode=detail: ${error instanceof Error ? error.message : 'record_ref is not a usable contact reference.'}`
      )
    }

    const result = await this.gateway.detail({
      tenantId: input.tenantId,
      contactId,
      signal: input.signal,
    })
    if (result.status === 'not_found') {
      // A reference that names nothing is not an empty read. Reporting it as one is how "this
      // contact has no data" gets said about a contact that does not exist.
      throw new ReadAdapterRequestError('not_found', result.limitations[0]!)
    }

    return this.envelope({
      input,
      executedShape: result.executed_shape,
      records: result.contacts as unknown as Array<Record<string, unknown>>,
      sourceRefs: result.contacts.map((contact) => contact.ref),
      resolution: result.resolution,
      coverage: result.coverage,
      limitations: result.limitations,
      stageTimings: result.stage_timings,
    })
  }

  private async relationships(input:ContactWorkspaceReadInput):Promise<ReadAdapterResult<Record<string,unknown>>>{
    if(!this.gateway.relationships)return this.unservedRead(input,'contact.relationship_unavailable')
    let contactId:string
    try{contactId=parseContactRecordRef(input.recordRef!)}catch{invalid('Contact relationship detail requires person:<uuid>.')}
    const start=Date.now(),page=await this.gateway.relationships({tenantId:input.tenantId,userId:input.userId,
      contactId,signal:input.signal})
    if(!page)throw new ReadAdapterRequestError('not_found','No currently readable contact matches this reference.')
    const claims={scope:{tenantId:input.tenantId,actorId:input.userId},adapter:CONTACT_READ_DOMAIN,
      shape:'contact.relationships',binding:readCursorBinding({contactId,count:input.count}),revision:page.revision}
    const position=input.cursor?decodeReadOffsetCursor({...claims,token:input.cursor,field:'contact_cursor'}):{offset:0,character:0}
    if(position.offset>page.records.length||(position.offset===page.records.length&&position.offset>0))
      invalid('This contact cursor points past the current relationships. Restart without it.')
    const build=(records:Array<Record<string,unknown>>,offset:number,character=0,fragment=false)=>{
      const more=offset<page.records.length||character>0
      return buildReadAdapterResult({records,
        sourceRefs:[...new Set(records.flatMap(record=>[record.source_ref,record.target_ref,
          ...(Array.isArray(record.evidence_refs)?record.evidence_refs:[])].filter((ref):ref is string=>typeof ref==='string')))],
        examinedCount:page.records.length,hasMore:more,predicateExhausted:!more,negativeClaimsAllowed:false,
        answerContract:input.answerContract,authority:authority(),queryShape:'contact.relationships',resolution:null,
        continuation:{supported:true,token:more?encodeReadOffsetCursor({...claims,position:{offset,character}}):null},
        stageTimings:{relationships_ms:Date.now()-start},limitations:[
          'Recorded active object relationships and tenant contact-book participant edges only. An interaction edge does not establish friendship, a business role or a particular personal relationship. No message body or private mailbox interaction counts were read.',
          `${page.records.length} readable relationship records; ${Math.max(0,page.records.length-offset)} remain after this window. Follow continuation.token as contact_cursor with identical selectors. ${page.withheldCount} object relationships failed current complete reference admission. Absence here is not evidence that no relationship exists.`,
          ...(fragment?['JSON content fragment: join text in Unicode code point order and follow contact_cursor to recover the complete relationship.']:[]),
        ]})
    }
    const fits=(result:ReadAdapterResult<Record<string,unknown>>)=>{
      const warnings=result.meta.limitations.map(message=>({code:'READ_ADAPTER_LIMITATION',message}))
      if(result.meta.coverage.has_more)warnings.unshift({code:'RESULT_COUNT_INCOMPLETE',message:`Returned ${result.meta.coverage.returned_count} workspace records; additional matching records exist.`})
      return Buffer.byteLength(JSON.stringify({result:{records:result.records,read_adapter_meta:result.meta,
        warnings,provenance:{source_refs:result.meta.source_refs}}},null,2),'utf8')+4096<=65536
    }
    const remaining=page.records.slice(position.offset,position.offset+input.count)
    if(!position.character){
      for(let take=remaining.length;take>0;take--){input.signal?.throwIfAborted();const result=build(remaining.slice(0,take),position.offset+take);if(fits(result))return result}
      if(!remaining.length)return build([],position.offset)
    }
    const record=page.records[position.offset]
    if(!record)invalid('This contact cursor has no remaining relationship.')
    const text=Array.from(JSON.stringify(record))
    if(position.character>=text.length)invalid('This contact cursor points past its relationship.')
    let low=1,high=text.length-position.character,best:ReadAdapterResult<Record<string,unknown>>|null=null
    while(low<=high){input.signal?.throwIfAborted();const take=Math.floor((low+high)/2),end=position.character+take,unfinished=end<text.length
      const result=build([{ref:record.ref,content_fragment:{encoding:'json',offset_unit:'unicode_code_point',offset:position.character,
        end,total:text.length,text:text.slice(position.character,end).join('')}}],unfinished?position.offset:position.offset+1,unfinished?end:0,true)
      if(fits(result)){best=result;low=take+1}else high=take-1
    }
    if(!best)invalid('Contact relationship continuation exceeds the tool byte contract.')
    return best
  }

  /** A read that ran nothing, because no reviewed shape can serve the contract. */
  private unservedRead(
    input: ContactWorkspaceReadInput,
    executedShape: string
  ): ReadAdapterResult<Record<string, unknown>> {
    return this.envelope({
      input,
      executedShape,
      records: [],
      sourceRefs: [],
      resolution: null,
      coverage: {
        returned_count: 0,
        requested_count: input.count,
        has_more: false,
        predicate_exhausted: false,
        negative_claims_allowed: false,
        examined_count: 0,
      },
      limitations: [UNSERVED_LIMITATIONS[executedShape]!],
    })
  }

  private envelope(input: {
    input: ContactWorkspaceReadInput
    executedShape: string
    records: Array<Record<string, unknown>>
    sourceRefs: string[]
    resolution: ContactIdentityResolution | null
    coverage: {
      returned_count: number
      requested_count: number
      has_more: boolean
      predicate_exhausted: boolean
      negative_claims_allowed: boolean
      examined_count: number
    }
    limitations: string[]
    /** Absent for a shape that ran nothing, which is not the same as a shape that was fast. */
    continuation?: ReadAdapterMeta['continuation']
    stageTimings?: ReadAdapterMeta['stage_timings']
  }): ReadAdapterResult<Record<string, unknown>> {
    return buildReadAdapterResult({
      records: input.records,
      sourceRefs: input.sourceRefs,
      examinedCount: input.coverage.examined_count,
      hasMore: input.coverage.has_more,
      predicateExhausted: input.coverage.predicate_exhausted,
      negativeClaimsAllowed: input.coverage.negative_claims_allowed,
      limitations: input.limitations,
      authority: authority(),
      queryShape: input.executedShape,
      answerContract: input.input.answerContract,
      resolution: input.resolution,
      continuation: input.continuation ?? { supported: false, token: null },
      stageTimings: input.stageTimings,
    })
  }
}
