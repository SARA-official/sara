import type {
  CompanyDetailInput,
  CompanyDetailResult,
  CompanyListInput,
  CompanyListResult,
} from '../retrieval/CompanyReadGatewayService'
import { parseCompanyRecordRef } from '../retrieval/CompanyReadGatewayService'
import type { AnswerContract } from './answerability'
import {
  buildReadAdapterResult,
  type ReadAdapter,
  type ReadAdapterAuthority,
  type ReadAdapterMeta,
  type ReadAdapterResult,
  ReadAdapterRequestError,
  type WorkspaceReadInputBase,
} from './ReadAdapter'

export const COMPANY_READ_DOMAIN = 'company'

export type CompanyReadMode = 'list' | 'detail'

export interface CompanyWorkspaceReadInput extends WorkspaceReadInputBase {
  cursor?: string
  domain: typeof COMPANY_READ_DOMAIN
  readMode: CompanyReadMode
  /** Literal company-name words, consumed by the canonical company-book query. */
  name?: string
  query?: string
  /** Required for readMode=detail. */
  recordRef?: string
}

/**
 * The canonical company reader, as a port.
 *
 * `CompanyReadGatewayService` satisfies this structurally. The adapter selects a shape, validates
 * what belongs to it, and packages the result; it runs no query of its own.
 */
export interface CompanyCanonicalReadGateway {
  list(input: CompanyListInput): Promise<CompanyListResult>
  detail(input: CompanyDetailInput): Promise<CompanyDetailResult>
}

/**
 * Contracts this domain cannot serve, and the shape that discloses each refusal.
 *
 * Doc 48 serves the company book and the people on it, and declares topic search and interpretive
 * work unserved. The company row records what a company is called and what industry it is in; it
 * carries no material to interpret, and the relationships it names are exactly the current
 * affiliations `company.detail` already lists.
 */
const UNSERVED_SHAPES: Partial<Record<AnswerContract, string>> = {
  explain: 'company.interpretive_unavailable',
  research: 'company.interpretive_unavailable',
  relationship: 'company.relationship_unavailable',
}

const UNSERVED_LIMITATIONS: Readonly<Record<string, string>> = Object.freeze({
  'company.interpretive_unavailable':
    'Company reads carry no evidence semantics: the company book holds recorded facts about organisations, not material to interpret. Route explanation and research questions to evidence research.',
  'company.relationship_unavailable':
    'Company reads cannot answer relationship questions. The only relationship this book records is who is currently affiliated to a company, and read_mode=detail on one company_ref returns exactly that; anything beyond it would be inferred rather than read.',
})

function authority(): ReadAdapterAuthority {
  return {
    entity: 'company',
    source_of_truth: 'canonical-company-read-gateway',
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
 * that happens to run: handing a relationship question a list of names is how an absent capability
 * becomes a confident answer nobody reviewed.
 */
export function selectCompanyReadShape(input: {
  answerContract: AnswerContract
  readMode: CompanyReadMode
}): string {
  const unserved = UNSERVED_SHAPES[input.answerContract]
  if (unserved) return unserved
  return `company.${input.readMode}`
}

/**
 * Company-specific validation and shape selection over the one canonical company reader.
 *
 * The adapter does not compute the tri-state; it reports what it ran and what it covered and the
 * shared rule decides.
 */
export class CompanyReadAdapter implements ReadAdapter<
  CompanyWorkspaceReadInput,
  Record<string, unknown>
> {
  readonly entity = COMPANY_READ_DOMAIN

  constructor(private readonly gateway: CompanyCanonicalReadGateway) {}

  async read(
    input: CompanyWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    if (input.name && input.query && input.name !== input.query) {
      invalid('Company name and query must agree; no ambiguous filter was selected.')
    }
    if (input.readMode === 'detail' && (input.name || input.query)) {
      invalid('Company detail uses record_ref; name/query filters belong to list.')
    }
    if (input.cursor && input.readMode === 'detail') {
      invalid('workspace_read cursor continues lists, not read_mode=detail.')
    }
    switch (input.readMode) {
      case 'list':
        if (input.recordRef) {
          invalid(
            'workspace_read company read_mode=list does not take record_ref. Use read_mode=detail to read one company by reference.'
          )
        }
        break
      case 'detail':
        if (!input.recordRef) {
          invalid('workspace_read company read_mode=detail requires record_ref (company:<uuid>).')
        }
        break
      default:
        invalid("workspace_read company read_mode must be 'list' or 'detail'.")
    }

    const shape = selectCompanyReadShape({
      answerContract: input.answerContract,
      readMode: input.readMode,
    })
    if (shape in UNSERVED_LIMITATIONS) return this.unservedRead(input, shape)

    if (input.readMode === 'detail') return this.detail(input)
    return this.list(input)
  }

  private async list(
    input: CompanyWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    const result = await this.gateway.list({
      tenantId: input.tenantId,
      userId: input.userId,
      cursor: input.cursor,
      name: input.name ?? input.query,
      count: input.count,
      signal: input.signal,
    })

    return this.envelope({
      input,
      executedShape: result.executed_shape,
      records: result.companies as unknown as Array<Record<string, unknown>>,
      sourceRefs: result.companies.map((company) => company.ref),
      coverage: result.coverage,
      limitations: result.limitations,
      continuation: result.continuation,
      stageTimings: result.stage_timings,
    })
  }

  private async detail(
    input: CompanyWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    let companyId: string
    try {
      companyId = parseCompanyRecordRef(input.recordRef!)
    } catch (error) {
      invalid(
        `workspace_read company read_mode=detail: ${error instanceof Error ? error.message : 'record_ref is not a usable company reference.'}`
      )
    }

    const result = await this.gateway.detail({
      tenantId: input.tenantId,
      companyId,
      signal: input.signal,
    })
    if (result.status === 'not_found') {
      // A reference that names nothing is not an empty read. Reporting it as one is how "this
      // company has nobody" gets said about a company that does not exist.
      throw new ReadAdapterRequestError('not_found', result.limitations[0]!)
    }

    return this.envelope({
      input,
      executedShape: result.executed_shape,
      records: result.companies as unknown as Array<Record<string, unknown>>,
      sourceRefs: result.companies.map((company) => company.ref),
      coverage: result.coverage,
      limitations: result.limitations,
      stageTimings: result.stage_timings,
    })
  }

  /** A read that ran nothing, because no reviewed shape can serve the contract. */
  private unservedRead(
    input: CompanyWorkspaceReadInput,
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
    input: CompanyWorkspaceReadInput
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
      // The company book resolves no identity: a company is addressed by ref or enumerated whole,
      // and neither step has a name to be ambiguous about.
      resolution: null,
      continuation: input.continuation ?? { supported: false, token: null },
      stageTimings: input.stageTimings,
    })
  }
}
