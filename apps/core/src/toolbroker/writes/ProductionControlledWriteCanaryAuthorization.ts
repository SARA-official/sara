import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import type { DatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { ControlledWriteCanaryError } from './ControlledWriteCanaryContracts'

export interface ControlledWriteCanaryAuthorizationInput {
  tenantId: string
  actorId: string
  activeHatId: string
}

export interface ControlledWriteCanaryIdentityAuthorizationPort {
  authorize(input: ControlledWriteCanaryAuthorizationInput): Promise<DatabaseTenantContext>
}

export interface ControlledWriteCanaryIdentityLookup {
  tenant_role: 'admin' | 'user' | 'viewer' | null
  hat_available: boolean
}

export interface ControlledWriteCanaryIdentityStore {
  lookupIdentity(
    input: ControlledWriteCanaryAuthorizationInput
  ): Promise<ControlledWriteCanaryIdentityLookup>
}

export class KyselyControlledWriteCanaryIdentityStore implements ControlledWriteCanaryIdentityStore {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async lookupIdentity(
    input: ControlledWriteCanaryAuthorizationInput
  ): Promise<ControlledWriteCanaryIdentityLookup> {
    const result = await sql<ControlledWriteCanaryIdentityLookup>`
      SELECT
        (
          SELECT ur.role
          FROM user_roles ur
          WHERE ur.user_id = ${input.actorId}::uuid
            AND ur.tenant_id = ${input.tenantId}::uuid
          LIMIT 1
        ) AS tenant_role,
        EXISTS (
          SELECT 1
          FROM hats h
          WHERE h.id = ${input.activeHatId}::uuid
            AND h.tenant_id = ${input.tenantId}::uuid
        ) AS hat_available
    `.execute(this.db)
    return (
      result.rows[0] ?? {
        tenant_role: null,
        hat_available: false,
      }
    )
  }
}

export class ControlledWriteCanaryIdentityAuthorizationService implements ControlledWriteCanaryIdentityAuthorizationPort {
  constructor(
    private readonly store: ControlledWriteCanaryIdentityStore = new KyselyControlledWriteCanaryIdentityStore()
  ) {}

  async authorize(input: ControlledWriteCanaryAuthorizationInput): Promise<DatabaseTenantContext> {
    const identity = await this.store.lookupIdentity(input)
    if (!identity.tenant_role) {
      throw new ControlledWriteCanaryError(
        'CANARY_ACTOR_UNAUTHORIZED',
        'The actor is not a current member of the tenant.'
      )
    }
    if (!identity.hat_available) {
      throw new ControlledWriteCanaryError(
        'CANARY_HAT_UNAUTHORIZED',
        'The active hat does not belong to the tenant.'
      )
    }
    return {
      tenantId: input.tenantId,
      userId: input.actorId,
      tenantRole: identity.tenant_role,
      isPlatformAdmin: false,
    }
  }
}
