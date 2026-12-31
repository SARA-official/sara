import { createHash } from 'node:crypto'

import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database } from '../../src/config/database'
import { ToolBrokerEvaluationService } from '../../src/toolbroker/rollout/ToolBrokerEvaluationService'
import {
  ToolBrokerC0PromotionRunner,
  type ToolBrokerC0PromotionRunInput,
  type ToolBrokerC0PromotionRunOutput,
} from './ToolBrokerC0PromotionRunner'

type PromotionRunner = Pick<ToolBrokerC0PromotionRunner, 'run'>

export function c0ClosureLockKey(tenantId: string, idempotencyKey: string): string {
  return createHash('sha256').update(`${tenantId}\u0000${idempotencyKey}`).digest('hex')
}

/** Owns the one transaction and advisory lock for canonical C0 publication. */
export class C0TransactionalPromotionPublisher {
  constructor(
    private readonly db: Pick<Kysely<Database>, 'transaction'>,
    private readonly options: {
      createRunner?: (transaction: Transaction<Database>) => PromotionRunner
      acquireLock?: (transaction: Transaction<Database>, lockKey: string) => Promise<void>
    } = {}
  ) {}

  async run(input: ToolBrokerC0PromotionRunInput): Promise<ToolBrokerC0PromotionRunOutput> {
    const lockKey = c0ClosureLockKey(input.tenantId, input.idempotencyKey)
    return this.db.transaction().execute(async (transaction) => {
      if (this.options.acquireLock) await this.options.acquireLock(transaction, lockKey)
      else {
        await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(
          transaction
        )
      }
      const runner = this.options.createRunner
        ? this.options.createRunner(transaction)
        : new ToolBrokerC0PromotionRunner(new ToolBrokerEvaluationService(transaction as any))
      const result = await runner.run(input)
      if (!result.scorecard.passed) {
        throw new Error('Canonical C0 publication rejected a failing aggregate scorecard.')
      }
      if (
        result.capability_scorecards.length === 0 ||
        result.capability_scorecards.some((scorecard) => scorecard.status !== 'passed')
      ) {
        throw new Error('Canonical C0 publication requires every capability scorecard to pass.')
      }
      return result
    })
  }
}
