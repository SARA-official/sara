import { resolve } from 'node:path'

import dotenv from 'dotenv'

import { listAtomicContextProfileContracts } from '../services/atomic-units/AtomicContextProfileContract'
import {
  ATOMIC_CONTEXT_READ_CAPABILITY_ID,
  ATOMIC_CONTEXT_READ_CAPABILITY_VERSION,
} from '../services/atomic-units/AtomicContextReadCapability'
import {
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../services/chat/ChatAtomicUnitMaterializationContract'
import {
  OBJECT_WIKI_EDIT_CAPABILITY_ID,
  OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
  OBJECT_WIKI_PROJECTION_CAPABILITY_ID,
  OBJECT_WIKI_PROJECTION_CAPABILITY_VERSION,
} from '../services/semantic-memory/wiki/ObjectWikiProjectionContracts'
import { getToolBrokerCapabilityOwner } from '../toolbroker/governance/CapabilityOwnershipRegistry'
import { normalizeToolBrokerError, ToolBrokerError } from '../toolbroker/errors/ToolBrokerError'
import type {
  RequestToolBrokerRolloutDecisionInput,
  ToolBrokerRolloutDecisionRecord,
  ToolBrokerRolloutDecisionResult,
} from '../toolbroker/rollout/ToolBrokerRolloutService'

/**
 * Idempotent seed of the per-VERSION rollout rows the object wiki needs for one tenant (design
 * section F), through the canonical decision store (`ToolBrokerRolloutService.requestDecision`,
 * operator activation). Never a raw INSERT: `decision_sequence` is GENERATED ALWAYS and the
 * decision hash is computed by the store. A capability whose owner is not registered yet is
 * reported and skipped, so the script can be re-run after that owner lands.
 *
 * Usage (from apps/core): pnpm exec tsx src/scripts/atomic-units-seed-wiki-rollout.ts
 *   --tenant <uuid> --decided-by <user uuid> [--dry-run] [--reason TEXT]
 */
export const OBJECT_WIKI_ROLLOUT_SEED_SCHEMA = 'sara.object-wiki-rollout-seed.v2' as const
export const OBJECT_WIKI_ROLLOUT_IDEMPOTENCY_REVISION = 'v2' as const

export interface SeedCapability {
  readonly capabilityId: string
  readonly capabilityVersion: string
  readonly purpose: string
}

export interface ObjectWikiRolloutSeedInput {
  tenantId: string
  decidedBy: string | null
  dryRun: boolean
  reason: string
}

export interface ObjectWikiRolloutSeedDependencies {
  isOwnerRegistered(capability: SeedCapability): boolean
  getCurrentAppliedDecision(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): Promise<ToolBrokerRolloutDecisionRecord | null>
  findDecisionByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<unknown | null>
  requestDecision(
    input: RequestToolBrokerRolloutDecisionInput
  ): Promise<ToolBrokerRolloutDecisionResult>
}

type SeedResult = Record<string, unknown> & {
  capability: string
  action: string
  idempotency_revision: typeof OBJECT_WIKI_ROLLOUT_IDEMPOTENCY_REVISION
  idempotency_key: string
  idempotency_key_status: string
}

export interface ObjectWikiRolloutSeedReport {
  schema: typeof OBJECT_WIKI_ROLLOUT_SEED_SCHEMA
  idempotency_revision: typeof OBJECT_WIKI_ROLLOUT_IDEMPOTENCY_REVISION
  tenant_id: string
  dry_run: boolean
  outcome: 'success' | 'partial_failure' | 'failure'
  summary: {
    total: number
    already_applied: number
    requested_default: number
    would_request_default: number
    skipped_unregistered_owner: number
    failed: number
    not_attempted_after_failure: number
    default_ready: number
    committed_applied: number
  }
  results: SeedResult[]
}

function option(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1]?.trim() || null : null
}

function isUuid(value: string | null): value is string {
  return (
    value !== null && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)
  )
}

export function objectWikiRolloutSeedPlan(): readonly SeedCapability[] {
  return [
    {
      capabilityId: ATOMIC_CONTEXT_READ_CAPABILITY_ID,
      capabilityVersion: ATOMIC_CONTEXT_READ_CAPABILITY_VERSION,
      purpose: 'AU4 bounded context read (base capability)',
    },
    ...listAtomicContextProfileContracts().map((profile) => ({
      capabilityId: profile.rolloutCapabilityId,
      capabilityVersion: profile.rolloutCapabilityVersion,
      purpose: `AU4 profile cell ${profile.profileKey}`,
    })),
    {
      capabilityId: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
      capabilityVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
      purpose: 'Chat producer: explicit chat materialization',
    },
    {
      capabilityId: OBJECT_WIKI_PROJECTION_CAPABILITY_ID,
      capabilityVersion: OBJECT_WIKI_PROJECTION_CAPABILITY_VERSION,
      purpose: 'Object wiki projection writer',
    },
    {
      capabilityId: OBJECT_WIKI_EDIT_CAPABILITY_ID,
      capabilityVersion: OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
      purpose: 'Object wiki item actions',
    },
  ]
}

export function objectWikiRolloutIdempotencyKey(
  tenantId: string,
  capability: SeedCapability
): string {
  const coordinate = `${capability.capabilityId}@${capability.capabilityVersion}`
  return `object-wiki-rollout:${tenantId}:${coordinate}:${OBJECT_WIKI_ROLLOUT_IDEMPOTENCY_REVISION}`
}

function safeFailure(error: unknown): Record<string, unknown> {
  const normalized = normalizeToolBrokerError(error).toJSON()
  return {
    schema: normalized.schema,
    name: normalized.name,
    code: normalized.code,
    message: normalized.message,
    error_class: normalized.error_class,
    retryable: normalized.retryable,
    runtime_retryable: normalized.runtime_retryable,
    planner_retryable: normalized.planner_retryable,
    recovery: normalized.recovery,
  }
}

function counts(results: SeedResult[]): ObjectWikiRolloutSeedReport['summary'] {
  const count = (action: string) => results.filter((result) => result.action === action).length
  const alreadyApplied = count('already_applied')
  const requestedDefault = count('requested_default')
  return {
    total: results.length,
    already_applied: alreadyApplied,
    requested_default: requestedDefault,
    would_request_default: count('would_request_default'),
    skipped_unregistered_owner: count('skipped_unregistered_owner'),
    failed: count('failed'),
    not_attempted_after_failure: count('not_attempted_after_failure'),
    default_ready: alreadyApplied + requestedDefault,
    committed_applied: requestedDefault,
  }
}

export async function runObjectWikiRolloutSeed(
  input: ObjectWikiRolloutSeedInput,
  dependencies: ObjectWikiRolloutSeedDependencies
): Promise<{ report: ObjectWikiRolloutSeedReport; exitCode: 0 | 1 }> {
  const results: SeedResult[] = []
  let failureSeen = false

  for (const capability of objectWikiRolloutSeedPlan()) {
    const coordinate = `${capability.capabilityId}@${capability.capabilityVersion}`
    const idempotencyKey = objectWikiRolloutIdempotencyKey(input.tenantId, capability)
    const base = {
      capability: coordinate,
      purpose: capability.purpose,
      idempotency_revision: OBJECT_WIKI_ROLLOUT_IDEMPOTENCY_REVISION,
      idempotency_key: idempotencyKey,
    } as const

    if (failureSeen) {
      results.push({
        ...base,
        action: 'not_attempted_after_failure',
        idempotency_key_status: 'not_checked_after_failure',
        transaction_status: 'not_started_after_failure',
      })
      continue
    }

    if (!dependencies.isOwnerRegistered(capability)) {
      results.push({
        ...base,
        action: 'skipped_unregistered_owner',
        idempotency_key_status: 'not_checked_unregistered_owner',
        transaction_status: 'not_started_unregistered_owner',
      })
      continue
    }

    let requestStarted = false
    try {
      const current = await dependencies.getCurrentAppliedDecision(
        input.tenantId,
        capability.capabilityId,
        capability.capabilityVersion
      )
      if (current && current.to_stage === 'default' && !current.emergency_disabled) {
        results.push({
          ...base,
          action: 'already_applied',
          idempotency_key_status: 'not_needed',
          transaction_status: 'not_started_already_applied',
          decision: {
            id: current.id,
            status: current.decision,
            sequence: current.decision_sequence,
            hash: current.decision_hash,
          },
          effective: {
            stage: current.to_stage,
            emergency_disabled: current.emergency_disabled,
            decision_id: current.id,
          },
        })
        continue
      }

      if (input.dryRun) {
        const occupied = await dependencies.findDecisionByIdempotencyKey(
          input.tenantId,
          idempotencyKey
        )
        if (occupied) {
          failureSeen = true
          results.push({
            ...base,
            action: 'failed',
            idempotency_key_status: 'occupied',
            transaction_status: 'not_started_dry_run',
            failure_kind: 'idempotency_key_occupied',
            current_stage: current?.to_stage ?? null,
            current_emergency_disabled: current?.emergency_disabled ?? null,
            error: safeFailure(
              new ToolBrokerError({
                code: 'INVALID_ARGUMENT',
                message: 'The rollout candidate idempotency key is already occupied.',
              })
            ),
          })
          continue
        }
        results.push({
          ...base,
          action: 'would_request_default',
          idempotency_key_status: 'available',
          transaction_status: 'not_started_dry_run',
          current_stage: current?.to_stage ?? null,
          current_emergency_disabled: current?.emergency_disabled ?? null,
        })
        continue
      }

      requestStarted = true
      const decision = await dependencies.requestDecision({
        tenantId: input.tenantId,
        capabilityId: capability.capabilityId,
        capabilityVersion: capability.capabilityVersion,
        idempotencyKey,
        toStage: 'default',
        reason: input.reason,
        decidedBy: input.decidedBy,
        operatorActivationOptIn: true,
        expectedDecisionId: current?.id ?? null,
      })
      const decisionResult = {
        id: decision.decision.id,
        status: decision.decision.decision,
        sequence: decision.decision.decision_sequence,
        hash: decision.decision.decision_hash,
      }
      const effectiveResult = {
        stage: decision.effective.stage,
        emergency_disabled: decision.effective.emergency_disabled,
        decision_id: decision.effective.decision_id,
      }
      const failureKind =
        decision.decision.decision !== 'applied'
          ? 'decision_rejected'
          : decision.effective.stage !== 'default' || decision.effective.emergency_disabled
            ? 'effective_rollout_not_default'
            : null
      if (failureKind) {
        failureSeen = true
        results.push({
          ...base,
          action: 'failed',
          idempotency_key_status: 'used',
          transaction_status:
            failureKind === 'decision_rejected'
              ? 'committed_rejected_decision'
              : 'committed_non_default_decision',
          failure_kind: failureKind,
          decision: decisionResult,
          effective: effectiveResult,
          error: safeFailure(
            new ToolBrokerError({
              code: 'TOOL_DISABLED',
              message: 'The rollout request did not produce an applied default decision.',
            })
          ),
        })
        continue
      }
      results.push({
        ...base,
        action: 'requested_default',
        idempotency_key_status: 'used',
        transaction_status: 'committed_applied_default',
        decision: decisionResult,
        effective: effectiveResult,
      })
    } catch (error) {
      failureSeen = true
      results.push({
        ...base,
        action: 'failed',
        idempotency_key_status: input.dryRun
          ? 'check_failed'
          : requestStarted
            ? 'request_failed'
            : 'not_checked_read_failed',
        transaction_status: input.dryRun
          ? 'not_started_dry_run_read_failed'
          : requestStarted
            ? 'unknown_after_request_error'
            : 'not_started_current_state_read_failed',
        failure_kind: 'thrown_error',
        error: safeFailure(error),
      })
    }
  }

  const summary = counts(results)
  const incomplete = summary.failed > 0 || summary.skipped_unregistered_owner > 0
  const outcome = !incomplete
    ? 'success'
    : summary.default_ready > 0
      ? 'partial_failure'
      : 'failure'
  return {
    report: {
      schema: OBJECT_WIKI_ROLLOUT_SEED_SCHEMA,
      idempotency_revision: OBJECT_WIKI_ROLLOUT_IDEMPOTENCY_REVISION,
      tenant_id: input.tenantId,
      dry_run: input.dryRun,
      outcome,
      summary,
      results,
    },
    exitCode: incomplete ? 1 : 0,
  }
}

export async function executeObjectWikiRolloutSeed(
  input: ObjectWikiRolloutSeedInput,
  dependencies: ObjectWikiRolloutSeedDependencies,
  write: (output: string) => void
): Promise<0 | 1> {
  const outcome = await runObjectWikiRolloutSeed(input, dependencies)
  write(`${JSON.stringify(outcome.report, null, 2)}\n`)
  return outcome.exitCode
}

function printHelp(): void {
  process.stdout.write(
    'Usage: pnpm exec tsx src/scripts/atomic-units-seed-wiki-rollout.ts --tenant UUID --decided-by UUID [--dry-run] [--reason TEXT]\n'
  )
}

async function main(): Promise<number> {
  dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
  dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })
  if (process.argv.includes('--help')) {
    printHelp()
    return 0
  }
  const tenantId = option('--tenant')
  const decidedBy = option('--decided-by')
  const dryRun = process.argv.includes('--dry-run')
  if (!isUuid(tenantId)) {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message: '--tenant must be a tenant UUID.',
    })
  }
  if (!dryRun && !isUuid(decidedBy)) {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message: '--decided-by must be a user UUID.',
    })
  }
  const reason =
    option('--reason') ??
    'The platform operator explicitly enabled the object wiki (AU6) and its Atomic Unit inputs for this tenant.'

  const [{ closeDatabase, getDatabase }, { runWithDatabaseTenantContext }, rolloutModule] =
    await Promise.all([
      import('../config/database'),
      import('../services/DatabaseTenantContext'),
      import('../toolbroker/rollout/ToolBrokerRolloutService'),
    ])

  try {
    return await runWithDatabaseTenantContext(
      { tenantId, userId: decidedBy ?? null, tenantRole: 'admin', isPlatformAdmin: true },
      async () => {
        const database = getDatabase()
        const rollouts = new rolloutModule.ToolBrokerRolloutService(database)
        const idempotencyReader = new rolloutModule.KyselyToolBrokerRolloutStore(database)
        return executeObjectWikiRolloutSeed(
          { tenantId, decidedBy, dryRun, reason },
          {
            isOwnerRegistered: (capability) =>
              getToolBrokerCapabilityOwner(
                capability.capabilityId,
                capability.capabilityVersion
              ) !== null,
            getCurrentAppliedDecision: (...args) => rollouts.getCurrentAppliedDecision(...args),
            findDecisionByIdempotencyKey: (...args) =>
              idempotencyReader.findDecisionByIdempotencyKey(...args),
            requestDecision: (request) => rollouts.requestDecision(request),
          },
          (output) => process.stdout.write(output)
        )
      }
    )
  } finally {
    await closeDatabase()
  }
}

const isEntrypoint = process.argv[1]
  ?.replaceAll('\\', '/')
  .endsWith('/atomic-units-seed-wiki-rollout.ts')
if (isEntrypoint) {
  void main().then(
    (exitCode) => {
      process.exitCode = exitCode
    },
    (error: unknown) => {
      const safe = safeFailure(error)
      process.stderr.write(`${String(safe.code)}: ${String(safe.message)}\n`)
      process.exitCode = 1
    }
  )
}
