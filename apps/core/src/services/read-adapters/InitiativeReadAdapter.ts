import type {
  InitiativeDetailInput,
  InitiativeDetailResult,
  InitiativeOverviewInput,
  InitiativeOverviewResult,
} from '../retrieval/InitiativeReadGatewayService'
import { parseInitiativeRecordRef } from '../retrieval/InitiativeReadGatewayService'
import type { AnswerContract } from './answerability'
import {
  buildReadAdapterResult,
  pageExactReadRecord,
  readCursorBinding,
  type ReadAdapter,
  type ReadAdapterAuthority,
  type ReadAdapterMeta,
  type ReadAdapterResult,
  ReadAdapterRequestError,
  type WorkspaceReadInputBase,
} from './ReadAdapter'

export const INITIATIVE_READ_DOMAIN = 'initiative'

export type InitiativeReadMode = 'overview' | 'detail'

export interface InitiativeWorkspaceReadInput extends WorkspaceReadInputBase {
  cursor?: string
  domain: typeof INITIATIVE_READ_DOMAIN
  readMode: InitiativeReadMode
  /**
   * Which statuses to read. Defaults to active + paused on the overview.
   *
   * On `detail` it is not a filter over a population of one — it is the ask that makes an archived
   * initiative readable at all. Doc 48: an archived ref read without that ask is a `not_found`
   * refusal, exactly like an unknown one.
   */
  status?: string[]
  /** `hat:<uuid>` or a bare uuid. Overview only. */
  hatRef?: string
  /** Exact initiative type. Overview only, and never a fragment. */
  type?: string
  /** Server-owned SDK overview scope. */
  sdkCollectionRead?: { query?: string }
  /** Required for readMode=detail. */
  recordRef?: string
}

/**
 * The canonical initiative reader, as a port.
 *
 * `InitiativeReadGatewayService` satisfies this structurally. The adapter selects a shape, validates
 * what belongs to it, and packages the result; it runs no query of its own.
 */
export interface InitiativeCanonicalReadGateway {
  overview(input: InitiativeOverviewInput): Promise<InitiativeOverviewResult>
  detail(input: InitiativeDetailInput): Promise<InitiativeDetailResult>
}

/**
 * Contracts this domain cannot serve, and the shape that discloses each refusal.
 *
 * Doc 48's unserved list is KPI time series, budget arithmetic and cross-initiative comparison —
 * all three of which arrive as an interpretive contract, and all three of which want a judgement the
 * initiative book holds no material for. It records recorded facts about work: a status word, dates
 * the owner set, budgets the owner typed, and how many tasks are open. "Is this project on track" is
 * a different question from "what does this row say", and answering the first from the second is the
 * confident-wrong-answer shape this facade exists to stop.
 */
const UNSERVED_SHAPES: Partial<Record<AnswerContract, string>> = {
  relationship: 'initiative.interpretive_unavailable',
  explain: 'initiative.interpretive_unavailable',
  research: 'initiative.interpretive_unavailable',
}

const UNSERVED_LIMITATIONS: Readonly<Record<string, string>> = Object.freeze({
  'initiative.interpretive_unavailable':
    'Initiative reads carry no evidence semantics and no analysis: the initiative book holds the status, dates, budgets and mission text recorded on a piece of work, not KPI time series, budget arithmetic, or a comparison across initiatives. Ask for the recorded facts on one initiative, or route the judgement to evidence research.',
})

function authority(): ReadAdapterAuthority {
  return {
    entity: 'initiative',
    source_of_truth: 'canonical-initiative-read-gateway',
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
 * that happens to run: handing an "is this on track" question a status word is how an absent
 * capability becomes a confident answer nobody reviewed.
 */
export function selectInitiativeReadShape(input: {
  answerContract: AnswerContract
  readMode: InitiativeReadMode
}): string {
  const unserved = UNSERVED_SHAPES[input.answerContract]
  if (unserved) return unserved
  return `initiative.${input.readMode}`
}

/**
 * Initiative-specific validation and shape selection over the one canonical initiative reader.
 *
 * The adapter does not compute the tri-state; it reports what it ran and what it covered and the
 * shared rule decides.
 */
export class InitiativeReadAdapter implements ReadAdapter<
  InitiativeWorkspaceReadInput,
  Record<string, unknown>
> {
  readonly entity = INITIATIVE_READ_DOMAIN

  constructor(private readonly gateway: InitiativeCanonicalReadGateway) {}

  async read(
    input: InitiativeWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    // Conditional requiredness cannot be expressed inside a discriminated-union member, so it is
    // enforced here and names the exact field. A field that belongs to another read mode fails the
    // same way rather than being accepted and ignored: silent acceptance of a filter nobody applies
    // is the defect class this facade replaced.
    switch (input.readMode) {
      case 'overview':
        if (input.recordRef) {
          invalid(
            'workspace_read initiative read_mode=overview does not take record_ref. Use read_mode=detail to read one initiative by reference.'
          )
        }
        break
      case 'detail':
        if (!input.recordRef) {
          invalid(
            'workspace_read initiative read_mode=detail requires record_ref (initiative:<uuid>).'
          )
        }
        if (input.hatRef || input.type) {
          invalid(
            'workspace_read initiative read_mode=detail is addressed by record_ref alone; hat_ref and type are not applied to it. status is accepted only to ask for an archived initiative.'
          )
        }
        break
      default:
        invalid("workspace_read initiative read_mode must be 'overview' or 'detail'.")
    }

    const shape = selectInitiativeReadShape({
      answerContract: input.answerContract,
      readMode: input.readMode,
    })
    if (shape in UNSERVED_LIMITATIONS) return this.unservedRead(input, shape)

    if (input.readMode === 'detail') return this.detail(input)
    return this.overview(input)
  }

  private async overview(
    input: InitiativeWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    let result: InitiativeOverviewResult
    try {
      result = await this.gateway.overview({
        tenantId: input.tenantId,
        userId: input.userId,
        cursor: input.cursor,
        statuses: input.status,
        hatId: input.hatRef,
        type: input.type,
        ...(input.sdkCollectionRead ? { sdkCollectionRead: input.sdkCollectionRead } : {}),
        count: input.count,
        signal: input.signal,
      })
    } catch (error) {
      // A selector the gateway rejects is a request defect, not a read that failed: it names the
      // field and the accepted values so the next call is right rather than a retry of the same one.
      if (error instanceof ReadAdapterRequestError) throw error
      invalid(
        `workspace_read initiative read_mode=overview: ${error instanceof Error ? error.message : 'the request is not usable.'}`
      )
    }

    return this.envelope({
      input,
      executedShape: result.executed_shape,
      records: result.initiatives as unknown as Array<Record<string, unknown>>,
      sourceRefs: result.initiatives.map((initiative) => initiative.ref),
      coverage: result.coverage,
      limitations: result.limitations,
      continuation: result.continuation,
      stageTimings: result.stage_timings,
    })
  }

  private async detail(
    input: InitiativeWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    let initiativeId: string
    try {
      initiativeId = parseInitiativeRecordRef(input.recordRef!)
    } catch (error) {
      invalid(
        `workspace_read initiative read_mode=detail: ${error instanceof Error ? error.message : 'record_ref is not a usable initiative reference.'}`
      )
    }

    const result = await this.gateway.detail({
      tenantId: input.tenantId,
      initiativeId,
      actorId: input.userId,
      includeArchived: (input.status ?? []).includes('archived'),
      signal: input.signal,
    })
    if (result.status === 'not_found') {
      // A reference that names nothing is not an empty read. Reporting it as one is how "this
      // initiative has no data" gets said about an initiative that does not exist.
      throw new ReadAdapterRequestError('not_found', result.limitations[0]!)
    }

    const initiative = result.initiatives[0]!
    const record = initiative as unknown as Record<string, unknown>
    return pageExactReadRecord({
      record, fragmentIdentity: { ref: initiative.ref, name: initiative.name, hat_id: initiative.hat_id },
      cursor: input.cursor, cursorField: 'initiative_cursor', signal: input.signal,
      claims: {
        scope: { tenantId: input.tenantId, actorId: input.userId }, adapter: this.entity, shape: result.executed_shape,
        binding: readCursorBinding({ initiativeId, status: input.status, answerContract: input.answerContract }),
        revision: readCursorBinding(record),
      },
      build: (record, token, fragment) => this.envelope({
        input, executedShape: result.executed_shape, records: [record], sourceRefs: [initiative.ref],
        coverage: { ...result.coverage, has_more: token !== null,
          predicate_exhausted: !fragment, negative_claims_allowed: !fragment },
        limitations: fragment ? [...result.limitations,
          'Join the JSON content fragments in Unicode code point order. Use page next to recover the remaining initiative detail.',
        ] : result.limitations,
        stageTimings: result.stage_timings,
        continuation: { supported: true, token },
      }),
    })
  }

  /** A read that ran nothing, because no reviewed shape can serve the contract. */
  private unservedRead(
    input: InitiativeWorkspaceReadInput,
    executedShape: string
  ): ReadAdapterResult<Record<string, unknown>> {
    return this.envelope({
      input,
      executedShape,
      records: [],
      sourceRefs: [],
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
    input: InitiativeWorkspaceReadInput
    executedShape: string
    records: Array<Record<string, unknown>>
    sourceRefs: string[]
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
      // The initiative book resolves no identity: an initiative is addressed by ref or enumerated
      // by predicate, and neither step has a person to be ambiguous about.
      resolution: null,
      continuation: input.continuation ?? { supported: false, token: null },
      stageTimings: input.stageTimings,
    })
  }
}
