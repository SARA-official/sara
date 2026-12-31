import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { KyselyToolBrokerRolloutStore, ToolBrokerRolloutService } from '../../toolbroker/rollout/ToolBrokerRolloutService'
import { OBJECT_WIKI_EDIT_CAPABILITY_ID, OBJECT_WIKI_EDIT_CAPABILITY_VERSION } from '../semantic-memory/wiki/ObjectWikiProjectionContracts'
import { ATOMIC_LABEL_KEYS } from './AtomicLabelRegistry'

/** What people say themselves is stored under these kinds. SARA's own and shared notes are not among them. */
export const OWN_STATEMENT_LABELS: readonly string[] = ATOMIC_LABEL_KEYS.filter(key => /^(chat|person|user)\./.test(key))

/**
 * In a new workspace people may take back their own statements from day one (decided 2026-12-29). Runs in
 * the transaction that creates the workspace.
 *
 * `semantics.wiki.edit` alone permits nothing: every change behind it also needs a decision per kind of
 * knowledge. The only decisions written here carry the own-statement policy, which withdraws and restores
 * and proves the author. Confirming, correcting and everything shared stay closed until an operator opens them.
 */
export async function releaseOwnStatementWithdrawal(
  trx: Transaction<Database>, input: { tenantId: string; actorId: string; idempotencyKey: string }
): Promise<void> {
  await sql`SELECT public.release_own_statement_withdrawal_v1(${input.tenantId}::uuid, ${[...OWN_STATEMENT_LABELS]}::text[])`.execute(trx)
  // Nobody else can know the workspace yet, so the lock and its nested transaction are not needed.
  const store = Object.assign(new KyselyToolBrokerRolloutStore(trx), { withCapabilityLock: undefined })
  await new ToolBrokerRolloutService(trx, store).requestDecision({
    tenantId: input.tenantId,
    capabilityId: OBJECT_WIKI_EDIT_CAPABILITY_ID,
    capabilityVersion: OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
    idempotencyKey: `${input.idempotencyKey}:${OBJECT_WIKI_EDIT_CAPABILITY_ID}`,
    toStage: 'default',
    reason: 'A new workspace lets people withdraw their own statements.',
    operatorActivationOptIn: true,
    decidedBy: input.actorId,
  })
}
