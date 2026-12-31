import { readAtomicGovernanceDecision } from '../../db/repositories/atomicUnitGovernanceDecision'
import { type Kysely } from 'kysely'
import { z } from 'zod'

import type { Database } from '../../config/database'
import { canonicalJson } from './AtomicUnitStore'

export const ATOMIC_UNIT_AU7_DECISION_SCHEMA = 'sara.atomic-unit-au7-decision.v1' as const

export type AtomicUnitAu7Stage = 'disabled' | 'shadow' | 'canary' | 'default'

export type AtomicUnitAu7Operation =
  | 'durable_memory'
  | 'relation_candidate'
  | 'governed_update'
  | 'logical_retirement'

export interface AtomicUnitAu7Scope {
  readonly tenantId: string
  readonly consumerId: string
  readonly objectFamily: string
  readonly profileId: string
  readonly labelKey: string
  readonly sourceClass: string
  readonly capabilityId: string
  readonly capabilityVersion: string
}

export interface AtomicUnitAu7Decision {
  readonly schema: typeof ATOMIC_UNIT_AU7_DECISION_SCHEMA
  readonly scope: AtomicUnitAu7Scope
  readonly stage: AtomicUnitAu7Stage
  readonly enabled: boolean
  readonly decisionId: string | null
  readonly decisionRevision: string | null
  readonly evidenceHash: string | null
  readonly allowedOperations: readonly AtomicUnitAu7Operation[]
  readonly decidedBy: 'operator' | 'policy'
}

export interface AtomicUnitAu7GovernanceGate {
  resolve(scope: AtomicUnitAu7Scope): Promise<AtomicUnitAu7Decision>
}

const decisionRowSchema = z
  .object({
    id: z.string().uuid(),
    stage: z.enum(['disabled', 'shadow', 'canary', 'default']),
    enabled: z.boolean(),
    decision_revision: z.string().trim().min(1),
    evidence_hash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    allowed_operations: z.array(
      z.enum(['durable_memory', 'relation_candidate', 'governed_update', 'logical_retirement'])
    ),
    decided_by: z.enum(['operator', 'policy']),
  })
  .strict()

export class KyselyAtomicUnitAu7GovernanceGate implements AtomicUnitAu7GovernanceGate {
  constructor(private readonly db: Kysely<Database>) {}

  async resolve(input: AtomicUnitAu7Scope): Promise<AtomicUnitAu7Decision> {
    const scope = normalizeAtomicUnitAu7Scope(input)
    const result = await readAtomicGovernanceDecision(this.db, scope)
    const parsed = decisionRowSchema.safeParse(result.rows[0])
    if (!parsed.success) return disabledDecision(scope)
    return {
      schema: ATOMIC_UNIT_AU7_DECISION_SCHEMA,
      scope,
      stage: parsed.data.stage,
      enabled: parsed.data.enabled,
      decisionId: parsed.data.id,
      decisionRevision: parsed.data.decision_revision,
      evidenceHash: parsed.data.evidence_hash,
      allowedOperations: parsed.data.allowed_operations,
      decidedBy: parsed.data.decided_by,
    }
  }
}

export class DisabledAtomicUnitAu7GovernanceGate implements AtomicUnitAu7GovernanceGate {
  async resolve(scope: AtomicUnitAu7Scope): Promise<AtomicUnitAu7Decision> {
    return disabledDecision(normalizeAtomicUnitAu7Scope(scope))
  }
}

export class AtomicUnitAu7GovernanceError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'AtomicUnitAu7GovernanceError'
    this.code = code
  }
}

export async function requireAtomicUnitAu7Decision(input: {
  readonly gate: AtomicUnitAu7GovernanceGate
  readonly scope: AtomicUnitAu7Scope
  readonly operation: AtomicUnitAu7Operation
  readonly minimumStage: Exclude<AtomicUnitAu7Stage, 'disabled'>
}): Promise<AtomicUnitAu7Decision> {
  const scope = normalizeAtomicUnitAu7Scope(input.scope)
  const decision = await input.gate.resolve(scope)
  if (canonicalJson(normalizeAtomicUnitAu7Scope(decision.scope)) !== canonicalJson(scope)) {
    throw new AtomicUnitAu7GovernanceError(
      'AU7_DECISION_SCOPE_MISMATCH',
      'The AU7 decision does not match the exact capability-local scope.'
    )
  }
  if (
    decision.schema !== ATOMIC_UNIT_AU7_DECISION_SCHEMA ||
    !decision.enabled ||
    stageRank(decision.stage) < stageRank(input.minimumStage) ||
    !decision.allowedOperations.includes(input.operation) ||
    !decision.decisionId?.trim() ||
    !decision.decisionRevision?.trim() ||
    !decision.evidenceHash?.match(/^[a-f0-9]{64}$/)
  ) {
    throw new AtomicUnitAu7GovernanceError(
      'AU7_DEFAULT_OFF',
      'AU7 remains disabled for this exact tenant, consumer, family, profile, label, source, capability, and version.'
    )
  }
  return decision
}

export function normalizeAtomicUnitAu7Scope(scope: AtomicUnitAu7Scope): AtomicUnitAu7Scope {
  const normalized = Object.fromEntries(
    Object.entries(scope).map(([key, value]) => [key, value.trim()])
  ) as unknown as AtomicUnitAu7Scope
  if (Object.values(normalized).some((value) => !value)) {
    throw new AtomicUnitAu7GovernanceError(
      'AU7_SCOPE_INCOMPLETE',
      'Every AU7 capability-local scope dimension is required.'
    )
  }
  return normalized
}

function stageRank(stage: AtomicUnitAu7Stage): number {
  return ['disabled', 'shadow', 'canary', 'default'].indexOf(stage)
}

function disabledDecision(scope: AtomicUnitAu7Scope): AtomicUnitAu7Decision {
  return {
    schema: ATOMIC_UNIT_AU7_DECISION_SCHEMA,
    scope,
    stage: 'disabled',
    enabled: false,
    decisionId: null,
    decisionRevision: null,
    evidenceHash: null,
    allowedOperations: [],
    decidedBy: 'policy',
  }
}
