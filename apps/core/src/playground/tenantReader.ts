import type { FastifyRequest } from 'fastify'

import { getDatabase } from '../config/database'
import { withIndependentDatabaseConnectionScope } from '../config/database-connection-scope'
import {
  TASK_OPEN_STATUSES,
  TASK_PRIORITIES,
  TASK_STATUSES,
} from '../config/workspaceTaskReadLimits'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { CanonicalTaskReadGateway } from '../services/read-adapters/CanonicalTaskReadGateway'
import { InitiativeReadAdapter } from '../services/read-adapters/InitiativeReadAdapter'
import { TaskReadAdapter } from '../services/read-adapters/TaskReadAdapter'
import {
  INITIATIVE_STATUSES,
  InitiativeReadGatewayService,
} from '../services/retrieval/InitiativeReadGatewayService'

export type TenantReadScope = { status?: 'open' | 'active'; assignee?: 'me' }

export type TenantReader = (
  entity: 'projects' | 'tasks',
  args: { query: string; cursor: string | null; limit: number } & TenantReadScope
) => Promise<{
  items: Record<string, unknown>[]
  total: number | null
  nextCursor: string | null
  complete: boolean
  source: unknown
}>

/** The playground uses a tenant membership even if the account can administer the platform. */
export function createPlaygroundTenantReader(request: FastifyRequest): TenantReader {
  const userId = request.user?.id
  const tenantId = request.tenantId
  const membership = request.tenantMemberships?.find((entry) => entry.tenant_id === tenantId)
  if (!userId || !tenantId || !membership) {
    throw new Error('Playground tenant reads require an authenticated tenant membership.')
  }
  const tenantRole = membership.role === 'platform_admin' ? 'user' : membership.role
  const context = { tenantId, userId, tenantRole, isPlatformAdmin: false }

  return (entity, { query, cursor, limit, status, assignee }) =>
    runWithDatabaseTenantContext(context, () =>
      withIndependentDatabaseConnectionScope(async () => {
        const db = getDatabase()
        const projects = entity === 'projects'
        const objectType = projects ? 'initiative' : 'task'
        const term = query.trim()
        const page = {
          tenantId,
          userId,
          count: limit,
          cursor: cursor ?? undefined,
          answerContract: 'list' as const,
        }

        const { records, meta } = projects
          ? await new InitiativeReadAdapter(new InitiativeReadGatewayService(db)).read({
              ...page,
              domain: 'initiative',
              readMode: 'overview',
              status: status === 'active' ? ['active'] : [...INITIATIVE_STATUSES],
            })
          : await new TaskReadAdapter(new CanonicalTaskReadGateway(db)).read({
              ...page,
              domain: 'task',
              readMode: 'open_enumeration',
              ...(assignee === 'me' && { assignee: { me: true } }),
              filters: {
                status: [...(status === 'open' ? TASK_OPEN_STATUSES : TASK_STATUSES)],
                // A bounded page uses the canonical order across all priorities. Passing its
                // full, non-null priority vocabulary bypasses open_enumeration's larger first
                // priority-overview response without excluding any matching task.
                ...(status === 'open' && { priority: [...TASK_PRIORITIES] }),
                ...(term ? { query: term } : {}),
              },
              sourceDisclosure: true,
            })

        const addressed = records.map<Record<string, unknown> & { ref: string; id: string }>(
          (record) => {
            if (typeof record.ref !== 'string' || !record.ref.startsWith(`${objectType}:`)) {
              throw new Error('A canonical read returned a record without its source reference.')
            }
            return { ...record, ref: record.ref, id: record.ref.slice(objectType.length + 1) }
          }
        )

        // The canonical readers own business records and cursor scope. Under sara_app RLS, the
        // separate Work Capture restriction on object_ref can hide asset refs only. Task and
        // initiative refs in this tenant remain visible here, including denied and deleted refs.
        const blocked = addressed.length
          ? await db
              .selectFrom('object_ref')
              .select('object_id')
              .where('tenant_id', '=', tenantId)
              .where('object_type', '=', objectType)
              .where(
                'object_id',
                'in',
                addressed.map(({ id }) => id)
              )
              .where(({ or, and, eb }) =>
                or([
                  eb('no_ai_usage', '=', true),
                  eb('deleted_at', 'is not', null),
                  and([
                    eb('visibility_scope', '!=', 'tenant'),
                    eb('owner_user_id', 'is distinct from', userId),
                  ]),
                ])
              )
              .execute()
          : []
        const blockedIds = new Set(blocked.map(({ object_id }) => object_id))
        const needle = term.toLowerCase()
        const items = addressed.filter(
          (record) =>
            !blockedIds.has(record.id) &&
            (!projects ||
              !needle ||
              [record.name, record.code].some(
                (value) => typeof value === 'string' && value.toLowerCase().includes(needle)
              ))
        )

        const nextCursor = meta.continuation.token
        const unresolvedAssignee =
          assignee === 'me' && meta.answerability.resolution?.outcome !== 'unambiguous'
        // On a native continuation, predicate_exhausted describes whether this one page proves the
        // whole population. The last page can end a fully traversed chain without proving that alone.
        const complete =
          !meta.read_outcome &&
          !unresolvedAssignee &&
          !meta.coverage.has_more &&
          nextCursor === null &&
          (meta.coverage.predicate_exhausted || cursor !== null)
        return {
          items,
          total: cursor === null && complete ? items.length : null,
          nextCursor,
          complete,
          source: {
            authority: meta.authority,
            shape: meta.query_shape,
            refs: items.map(({ ref }) => ref),
            limitations: [
              'Tenant records are limited to the authenticated member’s AI-accessible sources.',
              ...(projects
                ? [
                    'Projects are SARA initiatives. The overview omits definitions, notes, budgets and KPIs.',
                    ...(status === 'active'
                      ? ['The requested project scope includes active initiatives only.']
                      : []),
                    ...(needle
                      ? [
                          'Name and code filters apply to each page. Follow the cursor even when a page has no matches.',
                        ]
                      : []),
                  ]
                : [
                    'Tasks are ordered by stored priority, then earliest due date (undated last), then most recently updated.',
                    ...(status === 'open'
                      ? ['The requested task scope includes open statuses only.']
                      : []),
                    ...(assignee === 'me'
                      ? ['The requested task scope is explicitly assigned to the signed-in member.']
                      : []),
                    ...(unresolvedAssignee
                      ? [
                          'The signed-in member could not be resolved as a task assignee. An empty result does not establish that no assigned tasks exist.',
                        ]
                      : []),
                    'Task list records are previews. A marked is_test record is labeled tenant test data and should be reported separately.',
                  ]),
              ...(complete
                ? []
                : [
                    nextCursor
                      ? 'Follow the continuation for complete coverage. The authorized total is not established on this page.'
                      : 'The source did not confirm complete coverage or return a continuation.',
                  ]),
            ],
          },
        }
      })
    )
}
