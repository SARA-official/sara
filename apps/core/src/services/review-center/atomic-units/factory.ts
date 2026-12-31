import type { Kysely } from 'kysely'

import type { Database } from '../../../config/database'
import { createAtomicContextService } from '../../atomic-units/AtomicContextService'
import { KyselyAtomicUnitAu7GovernanceGate } from '../../atomic-units/AtomicUnitAu7Governance'
import {
  RedisAtomicUnitReviewActionTokenStore,
  type AtomicUnitReviewRedisClient,
} from './AtomicUnitReviewActionTokenStore'
import { KyselyAtomicUnitReviewRepository } from './AtomicUnitReviewRepository'
import { AtomicUnitReviewService } from './AtomicUnitReviewService'
import type { AtomicUnitReviewCenterAtomicUnitsApi } from './contracts'

export interface AtomicUnitReviewCenterAtomicUnitsFactoryInput {
  readonly db: Kysely<Database>
  readonly redis: AtomicUnitReviewRedisClient
  readonly tokenTtlSeconds?: number
}

/**
 * Main wires this API into the authenticated Review Center route and hands resolved
 * action inputs to the existing AtomicUnitGovernedActionCoordinator.
 */
export function createAtomicUnitReviewCenterAtomicUnitsApi(
  input: AtomicUnitReviewCenterAtomicUnitsFactoryInput
): AtomicUnitReviewCenterAtomicUnitsApi {
  return new AtomicUnitReviewService(
    createAtomicContextService(input.db, undefined, { ignoreHistoryWindow: true }),
    new KyselyAtomicUnitReviewRepository(input.db),
    new KyselyAtomicUnitAu7GovernanceGate(input.db),
    new RedisAtomicUnitReviewActionTokenStore(input.redis),
    undefined,
    input.tokenTtlSeconds
  )
}
