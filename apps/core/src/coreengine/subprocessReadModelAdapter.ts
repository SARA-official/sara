import { type Kysely } from 'kysely'

import { getDatabase, type Database } from '../config/database'
import { tenantAccessService, type TenantAccessService } from '../services/TenantAccessService'
import type {
  BoundedProjectionSourcePage,
  ClaimCandidateProjectionSource,
  CoordinationRef,
  MailboxMessageProjectionSource,
  SubprocessDetailProjectionSources,
  SubprocessProjectionSource,
  TaskCoordinationProjectionSource,
  TeamCapabilityReadPort,
  TeamOverviewProjectionSources,
  TeamReadAuthorizationContext,
  TeamReadAuthorizationPort,
  TeamReadModelSourcePort,
  TeamReadSubject,
} from '../coordination/read-model'

/**
 * Real, tenant-scoped, admin-gated `subprocess` backend for `subprocessReadModelRoutes`
 * (`../routes/agent-coordination-read-model.ts`), registered in `server.ts`.
 *
 * The four other P20 read-model subjects (`team_overview`, `employee_mailbox`,
 * `task_coordination`, `claim_explanation`) have no canonical store adapter yet and stay
 * unregistered -- see `readModel.source-contract.test.ts`. `TeamReadModelSourcePort` and
 * `TeamCapabilityReadPort` are still whole-service interfaces shared by every subject, so this
 * file provides real Kysely-backed methods only for `loadSubprocess` and stubs the rest with a
 * loud, typed failure: nothing in `server.ts` ever calls them, because only
 * `subprocessReadModelRoutes` is registered with `Pick<TeamReadModelService, 'subprocess'>`.
 */

const UNREACHABLE_SUBJECT_MESSAGE =
  'This TeamReadModelSourcePort/TeamCapabilityReadPort implementation only backs the ' +
  '"subprocess" subject. server.ts registers no route that can reach this method; if one ever ' +
  'is added, a real adapter method must replace this stub first.'

function subprocessRef(id: string): CoordinationRef {
  return `subprocess:${id}` as CoordinationRef
}

function resultRef(id: string): CoordinationRef {
  return `result:${id}` as CoordinationRef
}

function sessionWorkRef(parentSessionId: string): CoordinationRef {
  // `agent_subprocess_dispatch` carries no task/work id of its own -- the parent CoreEngine
  // session it was dispatched from (`parent_session_id`) is the only server-owned "what work is
  // this subprocess doing" reference the applied schema has. See the same absent-seam note in
  // `subprocessPersistencePorts.ts` (`loadSubprocessParentPolicyBudgetState`) for the sibling gap
  // on the write side.
  return `session:${parentSessionId}` as CoordinationRef
}

/** Minimal shape this file reads off `agent_subprocess_dispatch`; matches `AgentSubprocessDispatchTable`. */
interface DispatchRow {
  readonly id: string
  readonly tenant_id: string
  readonly owner_employee_id: string
  readonly parent_session_id: string
  readonly child_session_id: string
}

/** Minimal shape this file reads off `agent_subprocess_result`; matches `AgentSubprocessResultTable`. */
interface ResultRow {
  readonly id: string
  readonly subprocess_id: string
  readonly terminal_status:
    | 'completed'
    | 'failed'
    | 'needs_input'
    | 'budget_exhausted'
    | 'deadline_exceeded'
    | 'cancelled'
  readonly outbox_state: 'pending' | 'delivering' | 'delivered' | 'delivery_blocked'
  readonly blocked_reason: string | null
}

function mapExecutionState(result: ResultRow | undefined): SubprocessProjectionSource['state'] {
  if (!result) return 'running'
  switch (result.terminal_status) {
    case 'completed':
      return 'completed'
    case 'cancelled':
      return 'cancelled'
    // `needs_input` / `budget_exhausted` / `deadline_exceeded` are all terminal but have no
    // matching member in the read-model's `state` enum. Each ended the subprocess without
    // success, so `failed` is the closest bucket that does not misreport them as still running,
    // completed, or cancelled.
    case 'needs_input':
    case 'budget_exhausted':
    case 'deadline_exceeded':
    default:
      return 'failed'
  }
}

function mapDelivery(result: ResultRow | undefined): {
  readonly deliveryState: SubprocessProjectionSource['deliveryState']
  readonly deliveryBlockedReasonCode: string | null
} {
  if (!result) return { deliveryState: 'not_ready', deliveryBlockedReasonCode: null }
  if (result.outbox_state === 'delivery_blocked') {
    // `agent_subprocess_result_outbox_shape_ck` guarantees a non-empty `blocked_reason` whenever
    // `outbox_state = 'delivery_blocked'`; the fallback below only guards the TypeScript type.
    return {
      deliveryState: 'delivery_blocked',
      deliveryBlockedReasonCode: result.blocked_reason?.trim() || 'unspecified',
    }
  }
  return { deliveryState: result.outbox_state, deliveryBlockedReasonCode: null }
}

/** Upper bound on rows one `loadSubprocess` call may return; mirrors `MAX_SUBPROCESS_DETAIL_ROWS` in `service.ts`. */
const MAX_SUBPROCESS_DETAIL_ROWS = 100

/**
 * Kysely-backed `TeamReadModelSourcePort` for the `subprocess` subject.
 *
 * `loadSubprocess` is the one real method. Every query repeats `tenant_id` as its first
 * predicate (the idiom this codebase already uses in `EntityValueService.ts` and in
 * `subprocessPersistencePorts.ts` itself) so a caller can never read another tenant's subprocess
 * by guessing or reusing an id -- a mismatched `(tenantId, subprocessId)` pair simply finds no
 * row and the service maps that to `READ_MODEL_NOT_FOUND`, not to another tenant's data.
 */
export class SubprocessReadModelSourcePort implements TeamReadModelSourcePort {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async loadSubprocess(input: {
    readonly tenantId: string
    readonly subprocessId: string
  }): Promise<SubprocessDetailProjectionSources | null> {
    const target = await this.db
      .selectFrom('agent_subprocess_dispatch')
      .select(['id', 'tenant_id', 'owner_employee_id', 'parent_session_id', 'child_session_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.subprocessId)
      .executeTakeFirst()
    if (!target) return null

    const dispatchById = new Map<string, DispatchRow>([[target.id, target]])
    const parentIdById = new Map<string, string | null>()

    // Immediate parent only (see `sessionWorkRef` note above for why this table carries no
    // explicit nesting column): a dispatch is nested when some other dispatch's
    // `child_session_id` is this dispatch's `parent_session_id`. Only one level is fetched --
    // `projectSubprocessDetail` never renders an ancestor's own subtree, it only needs the
    // immediate parent present so the source graph's orphan-linkage check passes for `target`.
    // Reporting that ancestor as if it were itself a root (no further `parentSubprocessRef`) does
    // not change anything in the returned DTO.
    const parent = await this.db
      .selectFrom('agent_subprocess_dispatch')
      .select(['id', 'tenant_id', 'owner_employee_id', 'parent_session_id', 'child_session_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('child_session_id', '=', target.parent_session_id)
      .executeTakeFirst()
    if (parent) {
      dispatchById.set(parent.id, parent)
      parentIdById.set(parent.id, null)
    }
    parentIdById.set(target.id, parent ? parent.id : null)

    // Full descendant subtree, breadth-first, bounded so a pathological chain can never exceed
    // the service's own `MAX_SUBPROCESS_DETAIL_ROWS` envelope.
    let frontier: DispatchRow[] = [target]
    while (frontier.length > 0 && dispatchById.size < MAX_SUBPROCESS_DETAIL_ROWS) {
      const frontierSessionIds = frontier.map((row) => row.child_session_id)
      const children = await this.db
        .selectFrom('agent_subprocess_dispatch')
        .select(['id', 'tenant_id', 'owner_employee_id', 'parent_session_id', 'child_session_id'])
        .where('tenant_id', '=', input.tenantId)
        .where('parent_session_id', 'in', frontierSessionIds)
        .execute()
      const bySessionId = new Map(frontier.map((row) => [row.child_session_id, row.id]))
      const nextFrontier: DispatchRow[] = []
      for (const child of children) {
        if (dispatchById.has(child.id)) continue
        if (dispatchById.size >= MAX_SUBPROCESS_DETAIL_ROWS) break
        dispatchById.set(child.id, child)
        parentIdById.set(child.id, bySessionId.get(child.parent_session_id) ?? null)
        nextFrontier.push(child)
      }
      frontier = nextFrontier
    }

    // `dispatchRows` always has at least `target`, so this `in` list is never empty.
    const dispatchRows = [...dispatchById.values()]
    const resultRows = await this.db
      .selectFrom('agent_subprocess_result')
      .select(['id', 'subprocess_id', 'terminal_status', 'outbox_state', 'blocked_reason'])
      .where('tenant_id', '=', input.tenantId)
      .where(
        'subprocess_id',
        'in',
        dispatchRows.map((row) => row.id)
      )
      .execute()
    const resultByDispatchId = new Map(resultRows.map((row) => [row.subprocess_id, row]))

    const sources: SubprocessProjectionSource[] = dispatchRows.map((row) => {
      const result = resultByDispatchId.get(row.id)
      const delivery = mapDelivery(result)
      const parentId = parentIdById.get(row.id) ?? null
      return {
        tenantId: row.tenant_id,
        subprocessRef: subprocessRef(row.id),
        ownerEmployeeId: row.owner_employee_id,
        workRef: sessionWorkRef(row.parent_session_id),
        parentSubprocessRef: parentId ? subprocessRef(parentId) : null,
        state: mapExecutionState(result),
        resultRef: result ? resultRef(result.id) : null,
        deliveryState: delivery.deliveryState,
        deliveryBlockedReasonCode: delivery.deliveryBlockedReasonCode,
      }
    })

    return {
      sources,
      subprocessRef: subprocessRef(target.id),
      // A subprocess dispatch names one owning employee (`owner_employee_id`); nothing in the
      // applied schema distinguishes a separate "requester" from that owner for this subject (a
      // subprocess is spawned and consumed by the same employee's own run, unlike delegated
      // work), so both DTO fields are the same, real, tenant-checked value.
      requesterEmployeeId: target.owner_employee_id,
      responseOwnerEmployeeId: target.owner_employee_id,
    }
  }

  loadOverview(): Promise<TeamOverviewProjectionSources> {
    return Promise.reject(new Error(`loadOverview: ${UNREACHABLE_SUBJECT_MESSAGE}`))
  }

  loadMailbox(): Promise<BoundedProjectionSourcePage<MailboxMessageProjectionSource> | null> {
    return Promise.reject(new Error(`loadMailbox: ${UNREACHABLE_SUBJECT_MESSAGE}`))
  }

  loadTaskCoordination(): Promise<TaskCoordinationProjectionSource | null> {
    return Promise.reject(new Error(`loadTaskCoordination: ${UNREACHABLE_SUBJECT_MESSAGE}`))
  }

  loadClaimCandidates(): Promise<BoundedProjectionSourcePage<ClaimCandidateProjectionSource> | null> {
    return Promise.reject(new Error(`loadClaimCandidates: ${UNREACHABLE_SUBJECT_MESSAGE}`))
  }
}

/**
 * Admin-only `TeamReadAuthorizationPort` for the `subprocess` subject.
 *
 * Reuses the platform-admin check that already gates `/api/admin/tenants/selector`
 * (`../routes/admin-tenant-selector.ts`), `/api/admin/runtime-settings/*`
 * (`../routes/admin-runtime-settings.ts`) and `/api/admin/operations/*`
 * (`../routes/admin-operations.ts`): all three call `assertPlatformAdmin`, which is
 * `Boolean(request.user?.is_platform_admin)` (`isPlatformAdmin` in `../middleware/auth.ts`),
 * itself resolved from `TenantAccessService.isPlatformAdmin` (the `platform_admins` table). This
 * port has no `FastifyRequest` to read `request.user` off of -- `TeamReadAuthorizationContext`
 * carries only `{ tenantId, actorId }` -- so it calls the same `TenantAccessService` method
 * directly instead of re-deriving platform-admin status a second way. Per the product owner's
 * explicit scope decision, visibility is admin-only with no further per-role or per-tenant
 * nuance: this is a straight boolean, not a new authorization scheme.
 */
export class SubprocessAdminOnlyAuthorizationPort implements TeamReadAuthorizationPort {
  constructor(
    private readonly tenantAccess: Pick<
      TenantAccessService,
      'isPlatformAdmin'
    > = tenantAccessService
  ) {}

  async canRead(
    input: TeamReadAuthorizationContext & { readonly subject: TeamReadSubject }
  ): Promise<boolean> {
    // Fails closed for any subject other than `subprocess`: this port is only ever wired to the
    // `subprocess` slot of `TeamReadModelService`'s options, but a future caller that reuses it
    // for a different subject must not silently inherit an admin-only decision meant for this one.
    if (input.subject.kind !== 'subprocess') return false
    return this.tenantAccess.isPlatformAdmin(input.actorId)
  }
}

/** `TeamCapabilityReadPort` stub: `subprocess()` never calls it (see class doc above). */
export class UnreachableTeamCapabilityReadPort implements TeamCapabilityReadPort {
  loadProducerAvailability(): ReturnType<TeamCapabilityReadPort['loadProducerAvailability']> {
    return Promise.reject(new Error(`loadProducerAvailability: ${UNREACHABLE_SUBJECT_MESSAGE}`))
  }
}
