import { getDatabase } from '../config/database'
import { OperationError } from '../utils/errors'
import { emitTeamRewired } from '../coreengine/registry/teamRegistry'

interface UpsertPolicyAssignmentInput {
  tenant_id: string
  principal_type: 'human' | 'agent'
  principal_id: string
  policy_id: string
  scope_hat_id?: string | null
}

export class PolicyAssignmentService {
  private db = getDatabase()

  async listForTenant(tenantId: string) {
    return this.db
      .selectFrom('policy_assignment')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('created_at', 'desc')
      .execute()
  }

  async upsert(input: UpsertPolicyAssignmentInput) {
    if (input.principal_type === 'agent') {
      const agent = await this.db
        .selectFrom('agent')
        .select(['id'])
        .where('id', '=', input.principal_id)
        .where('tenant_id', '=', input.tenant_id)
        .executeTakeFirst()

      if (!agent) {
        throw new OperationError('Agent principal not found for tenant', 'VALIDATION_ERROR', 400)
      }
    }

    const policy = await this.db
      .selectFrom('ai_policy')
      .select(['id'])
      .where('id', '=', input.policy_id)
      .where('tenant_id', '=', input.tenant_id)
      .executeTakeFirst()

    if (!policy) {
      throw new OperationError('Policy not found for tenant', 'VALIDATION_ERROR', 400)
    }

    const existing = await this.db
      .selectFrom('policy_assignment')
      .select(['id'])
      .where('tenant_id', '=', input.tenant_id)
      .where('principal_type', '=', input.principal_type)
      .where('principal_id', '=', input.principal_id)
      .where('scope_hat_id', 'is', input.scope_hat_id ?? null)
      .executeTakeFirst()

    if (existing) {
      await this.db
        .updateTable('policy_assignment')
        .set({
          policy_id: input.policy_id,
        })
        .where('id', '=', existing.id)
        .execute()

      await emitTeamRewired({
        tenant_id: input.tenant_id,
        reason: 'policy_assignment.updated',
        changed_entities: ['policy_assignment'],
      })

      return this.db
        .selectFrom('policy_assignment')
        .selectAll()
        .where('id', '=', existing.id)
        .executeTakeFirstOrThrow()
    }

    const inserted = await this.db
      .insertInto('policy_assignment')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenant_id,
        principal_type: input.principal_type,
        principal_id: input.principal_id,
        policy_id: input.policy_id,
        scope_hat_id: input.scope_hat_id ?? null,
        created_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    await emitTeamRewired({
      tenant_id: input.tenant_id,
      reason: 'policy_assignment.updated',
      changed_entities: ['policy_assignment'],
    })

    return inserted
  }
}

export const policyAssignmentService = new PolicyAssignmentService()
