import { sql } from 'kysely'

import { getDatabase, type ExternalHarness } from '../../config/database'
import { OperationError } from '../../utils/errors'
import { boardTaskStatusService } from '../BoardTaskStatusService'
import { boardService } from '../BoardService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { getOrCreateUnassignedHatId } from '../hat-context'
import { initiativeService } from '../InitiativeService'
import type { RequestActorContext } from '../logging/types'
import { preparedObjectRegistrationService } from '../prepared-metadata'
import { taskService } from '../TaskService'
import { EXTERNAL_EMPLOYEES } from './externalEmployees'

export interface WorkSetupInput {
  tenantId: string
  prefix: string
  name: string
  /** Only needed when the tenant has more than one administrator. */
  ownerEmail?: string
}

/** Columns of a new board, by group. The first status of a group is renamed, the others go. */
const COLUMNS = [
  ['inbox', 'Eingang'],
  ['todo', 'Offen'],
  ['in_progress', 'In Arbeit'],
  ['waiting', 'Wartet'],
  ['review', 'Abnahme'],
  ['complete', 'Fertig'],
  ['closed_not_done', 'Ohne Abnahme beendet'],
] as const

export interface WorkSetupReport {
  owner: { profileId: string; created: false }
  project: { id: string; created: boolean }
  board: { id: string; created: boolean; columnsAdded: string[] }
  employees: Array<{ name: string; id: string; harness: ExternalHarness; created: boolean }>
}

/**
 * Creates the project, its board and the external employees, each only if it is missing. Whatever
 * exists already stays as it is, so names and columns a person has changed survive a second run.
 */
export async function setUpWorkProject(input: WorkSetupInput): Promise<WorkSetupReport> {
  const owner = await findOwner(input)
  const context = { tenantId: input.tenantId, userId: owner.userId, tenantRole: 'admin', isPlatformAdmin: false }
  return runWithDatabaseTenantContext(context, async () => {
    const db = getDatabase()
    const actor: RequestActorContext = {
      traceId: crypto.randomUUID(), actorType: 'user', actorId: owner.userId, source: 'work-setup', tenantId: input.tenantId,
    }

    const employees: WorkSetupReport['employees'] = []
    for (const { key, name, harness, model } of EXTERNAL_EMPLOYEES) {
      const existing = await db.selectFrom('agent').select(['id', 'harness'])
        .where('tenant_id', '=', input.tenantId).where('agent_key', '=', key).executeTakeFirst()
      if (existing && existing.harness !== harness) {
        throw new OperationError(`Employee ${key} exists with harness ${existing.harness}`, 'WORK_SETUP_CONFLICT', 409)
      }
      const id = existing?.id ?? (await db.insertInto('agent').values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        name,
        display_name: name,
        agent_key: key,
        harness,
        role: 'project',
        role_name: 'Entwicklung',
        department: 'SARA Entwicklung',
        presence: 'On-demand',
        status: 'active',
        created_by: 'user',
        capabilities: model ? { model: model.name } : {},
        active_projects: [],
        created_at: new Date(),
        updated_at: new Date(),
      } as never).returning('id').executeTakeFirstOrThrow()).id
      employees.push({ name, id, harness, created: !existing })
    }

    const known = await db.selectFrom('initiative').select(['id', 'order_rules'])
      .where('tenant_id', '=', input.tenantId).where('order_prefix', '=', input.prefix).executeTakeFirst()
    if (known && !known.order_rules) {
      throw new OperationError(`Prefix ${input.prefix} belongs to an initiative without order rules`, 'WORK_SETUP_CONFLICT', 409)
    }
    const projectId = known?.id ?? (await initiativeService.create({
      tenant_id: input.tenantId,
      hat_id: await getOrCreateUnassignedHatId(db, input.tenantId),
      name: input.name,
      type: 'ongoing',
      status: 'active',
      order_rules: true,
      order_prefix: input.prefix,
      owner_user_profile_id: owner.profileId,
    } as unknown as Parameters<typeof initiativeService.create>[0], actor)).id

    // The scope of a board points to the object reference of its initiative. InitiativeService
    // registers it after its commit without waiting, so make sure that it is there.
    await preparedObjectRegistrationService.registerInitiativeById(input.tenantId, projectId)

    const board = await db.selectFrom('task_board').select('id')
      .where('tenant_id', '=', input.tenantId).where('initiative_id', '=', projectId).where('archived_at', 'is', null)
      .orderBy('created_at').executeTakeFirst()
    const boardId = board?.id ?? (await boardService.createLegacy({
      tenantId: input.tenantId, name: input.name, ownerType: 'initiative', initiativeId: projectId,
    })).id

    const scope = { tenantId: input.tenantId, boardId }
    const { groups } = await boardTaskStatusService.list(scope)
    const columnsAdded: string[] = []
    for (const [group, label] of COLUMNS) {
      const [first, ...rest] = groups.find((entry) => entry.key === group)?.statuses ?? []
      const kept = group === 'todo' ? ([first, ...rest].find((status) => status?.is_default) ?? first) : first
      if (!kept) {
        await boardTaskStatusService.create(scope, { status_group: group, label }, actor)
        columnsAdded.push(label)
      } else if (!board) {
        await boardTaskStatusService.update(scope, kept.id, { label }, actor, taskService)
        for (const status of [first, ...rest]) {
          if (status && status.id !== kept.id) {
            await boardTaskStatusService.delete(scope, status.id, { replacement_status_id: kept.id }, actor, taskService)
          }
        }
      }
    }
    return {
      owner: { profileId: owner.profileId, created: false },
      project: { id: projectId, created: !known },
      board: { id: boardId, created: !board, columnsAdded },
      employees,
    }
  })
}

/** The administrator of the tenant. With several, the caller has to say which one; nobody is guessed. */
async function findOwner(input: WorkSetupInput): Promise<{ profileId: string; userId: string }> {
  return runWithDatabaseTenantContext(
    { tenantId: input.tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
    async () => {
      const { rows } = await sql<{ profileId: string; userId: string }>`
        SELECT DISTINCT p.id AS "profileId", p.user_id AS "userId"
        FROM user_profiles p JOIN user_roles r ON r.user_id = p.user_id AND r.tenant_id = p.tenant_id
        WHERE p.tenant_id = ${input.tenantId}::uuid
          AND ${input.ownerEmail ? sql`lower(p.email) = lower(${input.ownerEmail})` : sql`r.role::text = 'admin'`}`
        .execute(getDatabase())
      if (rows.length !== 1) {
        throw new OperationError(
          `${rows.length} possible owners in this tenant; name one with --owner-email`, 'WORK_SETUP_OWNER_UNCLEAR', 409
        )
      }
      return rows[0]!
    }
  )
}
