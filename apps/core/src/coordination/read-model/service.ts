import {
  type ClaimExplanationDto,
  type EmployeeMailboxDto,
  type ReadPageInfo,
  type ReadPageQuery,
  type SubprocessDetailDto,
  type TaskCoordinationDto,
  type TeamOverviewDto,
  type TeamReadAuthorizationContext,
  TeamReadModelError,
} from './contracts'
import {
  projectCapabilityPresence,
  projectClaimExplanation,
  projectEmployeeMailbox,
  projectSubprocessDetail,
  projectTaskCoordination,
  projectTeamOverview,
} from './projectors'
import type {
  TeamCapabilityReadPort,
  TeamReadAuthorizationPort,
  TeamReadModelSourcePort,
  TeamReadSubject,
} from './ports'

const SAFE_RUNTIME_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const DEFAULT_PAGE_LIMIT = 50
const MAX_PAGE_LIMIT = 100
const RELATED_LIMIT_PER_EMPLOYEE = 100
const MAX_SUBPROCESS_DETAIL_ROWS = 100
const MAX_CAPABILITY_PRODUCERS = 50

interface NormalizedPageQuery {
  readonly limit: number
  readonly cursor: string | null
}

function requireRuntimeId(value: string, field: string): string {
  if (!SAFE_RUNTIME_ID.test(value)) {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_QUERY',
      `${field} must be a bounded runtime identifier.`
    )
  }
  return value
}

function normalizePageQuery(query: ReadPageQuery = {}): NormalizedPageQuery {
  const limit = query.limit ?? DEFAULT_PAGE_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_QUERY',
      `limit must be an integer between 1 and ${MAX_PAGE_LIMIT}.`
    )
  }
  const cursor = query.cursor ?? null
  const containsControlCharacter =
    cursor !== null &&
    Array.from(cursor).some((character) => {
      const code = character.charCodeAt(0)
      return code < 32 || code === 127
    })
  if (cursor !== null && (!cursor.length || cursor.length > 512 || containsControlCharacter)) {
    throw new TeamReadModelError('READ_MODEL_INVALID_QUERY', 'cursor is invalid or unbounded.')
  }
  return { limit, cursor }
}

function boundedPageInfo(input: {
  readonly query: NormalizedPageQuery
  readonly rawItemCount: number
  readonly projectedItemCount: number
  readonly appliedCursor: string | null
  readonly nextCursor: string | null
}): ReadPageInfo {
  if (input.appliedCursor !== input.query.cursor) {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_SOURCE',
      'Read adapter did not apply the exact authorized cursor.'
    )
  }
  if (input.rawItemCount > input.query.limit) {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_SOURCE',
      'Read adapter returned more rows than the authorized bound.'
    )
  }
  if (
    (input.nextCursor !== null && input.projectedItemCount === 0) ||
    (input.nextCursor !== null && input.nextCursor === input.appliedCursor)
  ) {
    throw new TeamReadModelError(
      'READ_MODEL_INVALID_SOURCE',
      'Read adapter returned a non-progressing pagination cursor.'
    )
  }
  return { limit: input.query.limit, nextCursor: input.nextCursor }
}

export interface TeamReadModelServiceOptions {
  readonly authorization: TeamReadAuthorizationPort
  readonly sources: TeamReadModelSourcePort
  readonly capabilities: TeamCapabilityReadPort
}

export class TeamReadModelService {
  constructor(private readonly options: TeamReadModelServiceOptions) {}

  private async authorize(
    context: TeamReadAuthorizationContext,
    subject: TeamReadSubject
  ): Promise<void> {
    requireRuntimeId(context.tenantId, 'authenticated tenant')
    requireRuntimeId(context.actorId, 'authenticated actor')
    if (!(await this.options.authorization.canRead({ ...context, subject }))) {
      throw new TeamReadModelError(
        'READ_MODEL_UNAUTHORIZED',
        'Actor is not authorized to inspect this tenant coordination subject.'
      )
    }
  }

  async overview(
    context: TeamReadAuthorizationContext,
    query: ReadPageQuery = {}
  ): Promise<TeamOverviewDto> {
    await this.authorize(context, { kind: 'team_overview' })
    const page = normalizePageQuery(query)
    const [sources, producers] = await Promise.all([
      this.options.sources.loadOverview({
        tenantId: context.tenantId,
        page,
        relatedLimitPerEmployee: RELATED_LIMIT_PER_EMPLOYEE,
      }),
      this.options.capabilities.loadProducerAvailability({ tenantId: context.tenantId }),
    ])
    if (
      sources.delegatedWork.length > sources.employees.length * RELATED_LIMIT_PER_EMPLOYEE ||
      sources.subprocesses.length > sources.employees.length * RELATED_LIMIT_PER_EMPLOYEE
    ) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        'Overview adapter exceeded the bounded related-row envelope.'
      )
    }
    if (producers.length > MAX_CAPABILITY_PRODUCERS) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        'Capability adapter exceeded the bounded producer envelope.'
      )
    }
    const projected = projectTeamOverview({ tenantId: context.tenantId, ...sources, producers })
    return {
      ...projected,
      pageInfo: boundedPageInfo({
        query: page,
        rawItemCount: sources.employees.length,
        projectedItemCount: projected.employees.length,
        appliedCursor: sources.appliedCursor,
        nextCursor: sources.nextCursor,
      }),
    }
  }

  async mailbox(
    context: TeamReadAuthorizationContext,
    employeeId: string,
    query: ReadPageQuery = {}
  ): Promise<EmployeeMailboxDto> {
    requireRuntimeId(employeeId, 'employeeId')
    await this.authorize(context, { kind: 'employee_mailbox', employeeId })
    const page = normalizePageQuery(query)
    const sourcePage = await this.options.sources.loadMailbox({
      tenantId: context.tenantId,
      employeeId,
      page,
    })
    if (sourcePage === null) {
      throw new TeamReadModelError('READ_MODEL_NOT_FOUND', 'Employee mailbox is not visible.')
    }
    const projected = projectEmployeeMailbox({
      tenantId: context.tenantId,
      employeeId,
      messages: sourcePage.items,
    })
    return {
      ...projected,
      pageInfo: boundedPageInfo({
        query: page,
        rawItemCount: sourcePage.items.length,
        projectedItemCount: projected.conversations.reduce(
          (count, conversation) => count + conversation.messages.length,
          0
        ),
        appliedCursor: sourcePage.appliedCursor,
        nextCursor: sourcePage.nextCursor,
      }),
    }
  }

  async taskCoordination(
    context: TeamReadAuthorizationContext,
    taskId: string
  ): Promise<TaskCoordinationDto> {
    requireRuntimeId(taskId, 'taskId')
    await this.authorize(context, { kind: 'task_coordination', taskId })
    const source = await this.options.sources.loadTaskCoordination({
      tenantId: context.tenantId,
      taskId,
    })
    if (!source) throw new TeamReadModelError('READ_MODEL_NOT_FOUND', 'Task is not visible.')
    if (source.tenantId !== context.tenantId) {
      throw new TeamReadModelError('READ_MODEL_TENANT_MISMATCH', 'Task source crossed tenants.')
    }
    if (source.taskRef !== `task:${taskId}`) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        'Task source does not match the authorized route subject.'
      )
    }
    return projectTaskCoordination(source)
  }

  async subprocess(
    context: TeamReadAuthorizationContext,
    subprocessId: string
  ): Promise<SubprocessDetailDto> {
    requireRuntimeId(subprocessId, 'subprocessId')
    await this.authorize(context, { kind: 'subprocess', subprocessId })
    const sources = await this.options.sources.loadSubprocess({
      tenantId: context.tenantId,
      subprocessId,
    })
    if (!sources) {
      throw new TeamReadModelError('READ_MODEL_NOT_FOUND', 'Subprocess is not visible.')
    }
    if (sources.sources.length > MAX_SUBPROCESS_DETAIL_ROWS) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        'Subprocess adapter exceeded the bounded detail envelope.'
      )
    }
    if (sources.subprocessRef !== `subprocess:${subprocessId}`) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        'Subprocess source does not match the authorized route subject.'
      )
    }
    return projectSubprocessDetail({ tenantId: context.tenantId, ...sources })
  }

  async claimExplanation(
    context: TeamReadAuthorizationContext,
    employeeId: string,
    query: ReadPageQuery = {}
  ): Promise<ClaimExplanationDto> {
    requireRuntimeId(employeeId, 'employeeId')
    await this.authorize(context, { kind: 'claim_explanation', employeeId })
    const page = normalizePageQuery(query)
    const [sourcePage, producers] = await Promise.all([
      this.options.sources.loadClaimCandidates({
        tenantId: context.tenantId,
        employeeId,
        page,
      }),
      this.options.capabilities.loadProducerAvailability({ tenantId: context.tenantId }),
    ])
    if (sourcePage === null) {
      throw new TeamReadModelError('READ_MODEL_NOT_FOUND', 'Employee is not visible.')
    }
    if (producers.length > MAX_CAPABILITY_PRODUCERS) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        'Capability adapter exceeded the bounded producer envelope.'
      )
    }
    const capabilityAvailable = projectCapabilityPresence(producers).team_self_claim
    const projected = projectClaimExplanation({
      tenantId: context.tenantId,
      employeeId,
      capabilityAvailable,
      candidates: sourcePage.items,
    })
    return {
      ...projected,
      pageInfo: boundedPageInfo({
        query: page,
        rawItemCount: sourcePage.items.length,
        projectedItemCount: projected.candidates.length,
        appliedCursor: sourcePage.appliedCursor,
        nextCursor: sourcePage.nextCursor,
      }),
    }
  }
}
