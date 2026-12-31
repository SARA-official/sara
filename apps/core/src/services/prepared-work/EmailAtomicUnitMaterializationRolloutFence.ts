import { SemanticSourceInfrastructureError } from '../semantic-memory/admission/SemanticSourceFailure'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import {
  toolBrokerRolloutLockKey,
  ToolBrokerRolloutService,
} from '../../toolbroker/rollout/ToolBrokerRolloutService'
import { AtomicUnitToolBrokerDecisionStore } from '../atomic-units/AtomicUnitRolloutDecisionStore'
import {
  AtomicUnitRolloutService,
  type AtomicUnitEffectiveRollout,
  type AtomicUnitRolloutKey,
} from '../atomic-units/AtomicUnitRolloutService'

export type EmailAtomicUnitProviderEgressFenceResult<T> =
  | { readonly status: 'allowed'; readonly value: T }
  | { readonly status: 'disabled' }
  | { readonly status: 'unavailable' }

interface EmailAtomicUnitMaterializationRolloutFenceInternals {
  withSharedTransaction<T>(
    key: Readonly<AtomicUnitRolloutKey>,
    operation: (transaction: Kysely<Database>) => Promise<T>
  ): Promise<T>
  getEffectiveRollout(
    transaction: Kysely<Database>,
    key: Readonly<AtomicUnitRolloutKey>
  ): Promise<Readonly<AtomicUnitEffectiveRollout>>
}

/**
 * Linearizes provider egress with the canonical Tool Broker rollout writer. The shared transaction
 * lock permits concurrent extraction while preventing an emergency-disable decision from committing
 * until every already-authorized provider call has completed.
 */
export class EmailAtomicUnitMaterializationRolloutFence {
  private readonly internals: EmailAtomicUnitMaterializationRolloutFenceInternals
  private readonly rollout: AtomicUnitRolloutService

  constructor(
    db: Kysely<Database>,
    internals?: EmailAtomicUnitMaterializationRolloutFenceInternals
  ) {
    this.internals = internals ?? productionInternals(db)
    this.rollout = createRolloutService(db)
  }

  isExecutionAllowed(key: Readonly<AtomicUnitRolloutKey>, role: 'materializer'): Promise<boolean> {
    return this.rollout.isExecutionAllowed(key, role)
  }

  async withProviderEgressFence<T>(
    key: Readonly<AtomicUnitRolloutKey>,
    operation: () => Promise<T>
  ): Promise<EmailAtomicUnitProviderEgressFenceResult<T>> {
    return this.internals.withSharedTransaction(key, async (transaction) => {
      const rollout = await this.internals.getEffectiveRollout(transaction, key)
      if (rollout.state === 'decision_store_unavailable') return { status: 'unavailable' }
      if (!rollout.materialization_enabled) return { status: 'disabled' }
      return { status: 'allowed', value: await operation() }
    })
  }
}

function productionInternals(
  db: Kysely<Database>
): EmailAtomicUnitMaterializationRolloutFenceInternals {
  return {
    withSharedTransaction: (key, operation) =>
      db
        .transaction()
        .execute(async (transaction) =>
          withEmailAtomicUnitMaterializationSharedLock(transaction, key, () =>
            operation(transaction)
          )
        ),
    getEffectiveRollout: (transaction, key) => readEffectiveRollout(transaction, key),
  }
}

/** Shared transaction fence reused by provider egress and the Atomic Unit commit path. */
export async function lockAndReadEmailAtomicUnitMaterializationRollout(
  transaction: Kysely<Database>,
  key: Readonly<AtomicUnitRolloutKey>
): Promise<Readonly<AtomicUnitEffectiveRollout>> {
  return withEmailAtomicUnitMaterializationSharedLock(transaction, key, async () => {
    const effective = await readEffectiveRollout(transaction, key)
    if (effective.state === 'decision_store_unavailable') {
      throw new SemanticSourceInfrastructureError()
    }
    return effective
  })
}

export async function withEmailAtomicUnitMaterializationSharedLock<T>(
  transaction: Kysely<Database>,
  key: Readonly<AtomicUnitRolloutKey>,
  operation: () => Promise<T>
): Promise<T> {
  const lockKey = toolBrokerRolloutLockKey(key.tenant_id, key.capability_id, key.capability_version)
  await sql`select pg_advisory_xact_lock_shared(hashtextextended(${lockKey}, 0))`.execute(
    transaction
  )
  return operation()
}

function readEffectiveRollout(
  db: Kysely<Database>,
  key: Readonly<AtomicUnitRolloutKey>
): Promise<Readonly<AtomicUnitEffectiveRollout>> {
  return createRolloutService(db).getEffectiveRollout(key)
}

function createRolloutService(db: Kysely<Database>): AtomicUnitRolloutService {
  return new AtomicUnitRolloutService(
    new AtomicUnitToolBrokerDecisionStore(new ToolBrokerRolloutService(db as never))
  )
}
