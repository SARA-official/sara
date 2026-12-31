import { createHash } from 'crypto'
import { getDatabase } from '../config/database'
import { OperationError } from '../utils/errors'
import { emitTeamRewired } from '../coreengine/registry/teamRegistry'

interface TeamConfigMemberInput {
  agent_id: string
  is_enabled?: boolean
  sort_order?: number
}

interface TeamRoutingInput {
  route_key: string
  agent_id: string
  constraints_json?: unknown
}

interface CreateDraftInput {
  tenant_id: string
  created_by: string
  source_team_config_id?: string | null
}

interface UpdateDraftInput {
  members?: TeamConfigMemberInput[]
  routing?: TeamRoutingInput[]
}

function hashPayload(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export class TeamConfigService {
  private db = getDatabase()

  async list(tenantId: string) {
    const rows = await this.db
      .selectFrom('team_config')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('version', 'desc')
      .execute()

    return rows
  }

  async getById(tenantId: string, id: string) {
    const config = await this.db
      .selectFrom('team_config')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst()

    if (!config) {
      return null
    }

    const [members, routing] = await Promise.all([
      this.db
        .selectFrom('agent_team_membership as membership')
        .innerJoin('agent as agent', 'agent.id', 'membership.agent_id')
        .select([
          'membership.agent_id',
          'membership.is_enabled',
          'membership.sort_order',
          'agent.name',
          'agent.display_name',
          'agent.agent_key',
          'agent.status',
          'agent.policy_id',
        ])
        .where('membership.team_config_id', '=', id)
        .orderBy('membership.sort_order', 'asc')
        .execute(),
      this.db
        .selectFrom('team_routing')
        .select(['route_key', 'agent_id', 'constraints_json'])
        .where('team_config_id', '=', id)
        .orderBy('route_key', 'asc')
        .execute(),
    ])

    return {
      ...config,
      members,
      routing,
    }
  }

  async createDraft(input: CreateDraftInput) {
    const nextVersion = await this.nextVersion(input.tenant_id)
    const id = crypto.randomUUID()

    await this.db
      .insertInto('team_config')
      .values({
        id,
        tenant_id: input.tenant_id,
        version: nextVersion,
        status: 'draft',
        hash: 'pending',
        created_by: input.created_by,
        created_at: new Date(),
        activated_at: null,
      })
      .execute()

    const sourceTeamId =
      input.source_team_config_id || (await this.getActiveTeamConfigId(input.tenant_id))

    if (sourceTeamId) {
      const sourceMembers = await this.db
        .selectFrom('agent_team_membership')
        .select(['agent_id', 'is_enabled', 'sort_order'])
        .where('team_config_id', '=', sourceTeamId)
        .execute()

      if (sourceMembers.length) {
        await this.db
          .insertInto('agent_team_membership')
          .values(
            sourceMembers.map((member) => ({
              team_config_id: id,
              agent_id: member.agent_id,
              is_enabled: member.is_enabled,
              sort_order: member.sort_order,
            }))
          )
          .execute()
      }

      const sourceRouting = await this.db
        .selectFrom('team_routing')
        .select(['route_key', 'agent_id', 'constraints_json'])
        .where('team_config_id', '=', sourceTeamId)
        .execute()

      if (sourceRouting.length) {
        await this.db
          .insertInto('team_routing')
          .values(
            sourceRouting.map((route) => ({
              team_config_id: id,
              route_key: route.route_key,
              agent_id: route.agent_id,
              constraints_json: route.constraints_json ?? {},
            }))
          )
          .execute()
      }
    } else {
      const agents = await this.db
        .selectFrom('agent')
        .select(['id', 'status'])
        .where('tenant_id', '=', input.tenant_id)
        .where('status', '!=', 'archived')
        .orderBy('created_at', 'asc')
        .execute()

      if (agents.length) {
        await this.db
          .insertInto('agent_team_membership')
          .values(
            agents.map((agent, index) => ({
              team_config_id: id,
              agent_id: agent.id,
              is_enabled: agent.status === 'active',
              sort_order: index,
            }))
          )
          .execute()
      }
    }

    await this.refreshHash(id)
    return this.getById(input.tenant_id, id)
  }

  async updateDraft(tenantId: string, id: string, input: UpdateDraftInput) {
    const config = await this.db
      .selectFrom('team_config')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst()

    if (!config) {
      throw new OperationError('Team config not found', 'NOT_FOUND', 404)
    }

    if (config.status !== 'draft') {
      throw new OperationError('Only draft team configs can be updated', 'VALIDATION_ERROR', 400)
    }

    if (input.members) {
      await this.validateAgents(
        tenantId,
        input.members.map((member) => member.agent_id)
      )
      await this.db.deleteFrom('agent_team_membership').where('team_config_id', '=', id).execute()

      if (input.members.length) {
        await this.db
          .insertInto('agent_team_membership')
          .values(
            input.members.map((member, index) => ({
              team_config_id: id,
              agent_id: member.agent_id,
              is_enabled: member.is_enabled ?? true,
              sort_order: member.sort_order ?? index,
            }))
          )
          .execute()
      }
    }

    if (input.routing) {
      await this.validateAgents(
        tenantId,
        input.routing.map((route) => route.agent_id)
      )
      await this.db.deleteFrom('team_routing').where('team_config_id', '=', id).execute()

      if (input.routing.length) {
        await this.db
          .insertInto('team_routing')
          .values(
            input.routing.map((route) => ({
              team_config_id: id,
              route_key: route.route_key,
              agent_id: route.agent_id,
              constraints_json: route.constraints_json ?? {},
            }))
          )
          .execute()
      }
    }

    await this.refreshHash(id)
    return this.getById(tenantId, id)
  }

  async activate(tenantId: string, id: string) {
    const activatedAt = new Date()

    await this.db.transaction().execute(async (trx) => {
      const config = await trx
        .selectFrom('team_config')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .executeTakeFirst()

      if (!config) {
        throw new OperationError('Team config not found', 'NOT_FOUND', 404)
      }

      const activeConfig = await trx
        .selectFrom('team_config')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'active')
        .orderBy('version', 'desc')
        .forUpdate()
        .executeTakeFirst()

      if (activeConfig?.id !== id) {
        const [tenantAgents, currentMembers, nextMembers] = await Promise.all([
          trx
            .selectFrom('agent')
            .select(['id', 'name', 'status'])
            .where('tenant_id', '=', tenantId)
            .execute(),
          activeConfig?.id
            ? trx
                .selectFrom('agent_team_membership')
                .select(['agent_id', 'is_enabled'])
                .where('team_config_id', '=', activeConfig.id)
                .execute()
            : Promise.resolve([]),
          trx
            .selectFrom('agent_team_membership')
            .select(['agent_id', 'is_enabled'])
            .where('team_config_id', '=', id)
            .execute(),
        ])

        const tenantAgentsById = new Map(tenantAgents.map((agent) => [agent.id, agent]))
        const activeAgentIds = new Set(
          tenantAgents.filter((agent) => agent.status === 'active').map((agent) => agent.id)
        )
        const effectiveActiveAgentIds = (
          memberships: Array<{ agent_id: string; is_enabled: boolean }>
        ): Set<string> => {
          const tenantMemberships = memberships.filter((member) =>
            tenantAgentsById.has(member.agent_id)
          )

          if (tenantMemberships.length === 0) {
            return activeAgentIds
          }

          return new Set(
            tenantMemberships
              .filter((member) => member.is_enabled && activeAgentIds.has(member.agent_id))
              .map((member) => member.agent_id)
          )
        }

        const currentAgentIds = effectiveActiveAgentIds(currentMembers)
        const nextAgentIds = effectiveActiveAgentIds(nextMembers)
        const droppedAgents = [...currentAgentIds]
          .filter((agentId) => !nextAgentIds.has(agentId))
          .map((agentId) => tenantAgentsById.get(agentId))
          .filter((agent): agent is (typeof tenantAgents)[number] => Boolean(agent))
          .sort((left, right) => left.name.localeCompare(right.name))

        if (droppedAgents.length > 0) {
          const names = droppedAgents.map((agent) => agent.name).join(', ')
          throw new OperationError(
            `Team activation would remove ${droppedAgents.length} currently active agent(s): ${names}. Keep them enabled or deactivate them before activation.`,
            'VALIDATION_ERROR',
            400
          )
        }
      }

      await trx
        .updateTable('team_config')
        .set({ status: 'archived' })
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'active')
        .execute()

      await trx
        .updateTable('team_config')
        .set({
          status: 'active',
          activated_at: activatedAt,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .execute()
    })

    await emitTeamRewired({
      tenant_id: tenantId,
      reason: 'team_config.activated',
      changed_entities: ['team_config', 'agent_team_membership', 'team_routing'],
    })

    return this.getById(tenantId, id)
  }

  private async nextVersion(tenantId: string): Promise<number> {
    const row = await this.db
      .selectFrom('team_config')
      .select(({ fn }) => fn.max<number>('version').as('max_version'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    return (row?.max_version ?? 0) + 1
  }

  private async getActiveTeamConfigId(tenantId: string): Promise<string | null> {
    const row = await this.db
      .selectFrom('team_config')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'active')
      .orderBy('version', 'desc')
      .executeTakeFirst()

    return row?.id ?? null
  }

  private async refreshHash(teamConfigId: string) {
    const [members, routes] = await Promise.all([
      this.db
        .selectFrom('agent_team_membership')
        .select(['agent_id', 'is_enabled', 'sort_order'])
        .where('team_config_id', '=', teamConfigId)
        .orderBy('sort_order', 'asc')
        .execute(),
      this.db
        .selectFrom('team_routing')
        .select(['route_key', 'agent_id', 'constraints_json'])
        .where('team_config_id', '=', teamConfigId)
        .orderBy('route_key', 'asc')
        .execute(),
    ])

    const hash = hashPayload({ members, routes })

    await this.db.updateTable('team_config').set({ hash }).where('id', '=', teamConfigId).execute()

    return hash
  }

  private async validateAgents(tenantId: string, agentIds: string[]) {
    if (!agentIds.length) {
      return
    }

    const rows = await this.db
      .selectFrom('agent')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', agentIds)
      .execute()

    if (rows.length !== new Set(agentIds).size) {
      throw new OperationError(
        'One or more agents do not belong to tenant',
        'VALIDATION_ERROR',
        400
      )
    }
  }
}

export const teamConfigService = new TeamConfigService()
