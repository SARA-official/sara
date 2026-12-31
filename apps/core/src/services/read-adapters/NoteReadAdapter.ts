import {
  buildReadAdapterResult,
  type ReadAdapter,
  type ReadAdapterAuthority,
  type ReadAdapterResult,
  type ReadAdapterStageTimings,
  ReadAdapterRequestError,
  type WorkspaceReadInputBase,
} from './ReadAdapter'

export const NOTE_READ_DOMAIN = 'note'

/**
 * `recency` is the temporal scan over `updated_at`; `detail` is the single-record lookup.
 *
 * `search` matches a declared literal phrase in titles or readable current-version note text.
 * It does not require a linked contact and does not claim semantic/topic-search completeness.
 */
export type NoteReadMode = 'recency' | 'detail' | 'search'

export type NoteStatusFilter = 'active' | 'archived' | 'all'

/**
 * The note filters the gateway actually honours, named one by one.
 *
 * Named rather than passed as a record for the same reason the calendar filters are: a bag lets a
 * model invent a key, get a successful call, and never learn that the key was ignored.
 */
export interface NoteReadFilters {
  /** Only pinned notes. Rides `idx_notes_tenant_pinned_updated`. */
  pinned_only?: boolean
  title?: string
  /** Default `active`. `all` means active plus archived; deleted notes are never readable. */
  status?: NoteStatusFilter
  /** `note_folder:<uuid>`. */
  folder_ref?: string
  /** Only notes owned by the calling user. Rides `idx_notes_tenant_owner_updated`. */
  mine_only?: boolean
}

export interface NoteWorkspaceReadInput extends WorkspaceReadInputBase {
  domain: typeof NOTE_READ_DOMAIN
  /** Without a choice of the model: `search` when there is a query, otherwise `recency`. */
  readMode?: NoteReadMode
  /** Required for readMode=detail: `note:<uuid>`. */
  recordRef?: string
  query?: string
  /** Server only: match any of these literals in the same scan. `query` names the search. */
  anyOf?: readonly string[]
  cursor?: string
  filters?: NoteReadFilters
}

export interface NoteReadResult {
  records: Array<Record<string, unknown>>
  source_refs: string[]
  /** Matching records remaining in the executed scope, including this page. */
  examined_count: number
  returned_count: number
  has_more: boolean
  /** What the shaping of these records took away, stated by the code that took it away. */
  limitations: string[]
  stage_timings: ReadAdapterStageTimings
  continuation?: { supported: boolean; token: string | null }
  predicate_exhausted?: boolean
  negative_claims_allowed?: boolean
}

export interface NoteReadGateway {
  search(input: NoteWorkspaceReadInput): Promise<NoteReadResult>
  recency(input: NoteWorkspaceReadInput): Promise<NoteReadResult>
  detail(input: NoteWorkspaceReadInput): Promise<NoteReadResult>
}

function authority(): ReadAdapterAuthority {
  return {
    entity: 'note',
    source_of_truth: 'workspace-notes-table',
    tenant_scoped: true,
    read_path: 'canonical_domain_service',
  }
}

/**
 * Note-specific validation and shape selection over the one workspace note reader.
 *
 * The adapter does not compute the tri-state; it reports what it ran and what it covered and the
 * shared rule decides. Two sites that both decide answerability is how AUTHORITATIVE stops meaning
 * anything.
 */
export class NoteReadAdapter implements ReadAdapter<
  NoteWorkspaceReadInput,
  Record<string, unknown>
> {
  readonly entity = NOTE_READ_DOMAIN

  constructor(private readonly gateway: NoteReadGateway) {}

  async read(input: NoteWorkspaceReadInput): Promise<ReadAdapterResult<Record<string, unknown>>> {
    // A query names the shape: only a search takes one.
    const readMode = input.readMode ?? (input.query?.trim() && !input.recordRef ? 'search' : 'recency')
    let queryShape: string
    let result: NoteReadResult

    switch (readMode) {
      case 'search':
        if (!input.query?.trim() || input.recordRef) {
          throw new ReadAdapterRequestError(
            'invalid_request',
            'workspace_read note search requires query and takes no record_ref.'
          )
        }
        queryShape = 'note.literal_search'
        result = await this.gateway.search(input)
        break
      case 'recency':
        if (input.query || (input.cursor && !input.filters?.title))
          throw new ReadAdapterRequestError(
            'invalid_request',
            'Note query/cursor require search or detail; recency is not a search.'
          )
        queryShape = 'note.recency'
        result = await this.gateway.recency(input)
        break
      case 'detail':
        if (input.query || input.filters?.title)
          throw new ReadAdapterRequestError(
            'invalid_request',
            'Note detail takes record_ref, not query.'
          )
        // Conditional requiredness cannot be expressed inside a discriminated-union member, so it
        // is enforced here and names the exact field. A hard failure, never a silent default.
        if (!input.recordRef) {
          throw new ReadAdapterRequestError(
            'invalid_request',
            'workspace_read note read_mode=detail requires record_ref (note:<uuid>).'
          )
        }
        queryShape = 'note.direct_lookup'
        result = await this.gateway.detail(input)
        break
      default:
        throw new ReadAdapterRequestError(
          'invalid_request',
          "workspace_read note read_mode must be 'recency', 'search' or 'detail'."
        )
    }

    return buildReadAdapterResult({
      records: result.records,
      sourceRefs: result.source_refs,
      examinedCount: result.examined_count,
      hasMore: result.has_more,
      // Literal search and body fragments cannot establish semantic absence; the gateway
      // states those coverage limits explicitly. The original recency envelope stays unchanged.
      predicateExhausted: result.predicate_exhausted ?? (readMode !== 'search' && !result.has_more),
      negativeClaimsAllowed:
        result.negative_claims_allowed ?? (readMode !== 'search' && !result.has_more),
      limitations: result.limitations,
      authority: authority(),
      queryShape,
      answerContract: input.answerContract,
      continuation: result.continuation ?? { supported: false, token: null },
      stageTimings: result.stage_timings,
    })
  }
}
