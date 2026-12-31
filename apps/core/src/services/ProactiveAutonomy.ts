import { CANONICAL_ACTION_CLASSES, type CanonicalActionClass } from '../ai-employees/canonical/tools/metadata'
import type { Kysely } from 'kysely'
import { z } from 'zod'
import type { Database } from '../config/database'
import { currentOperationEffect } from './uconnector/recordUtils'
import type { UconnectorResourceOperation } from './uconnector/types'

export type ProactiveAutonomyValue = 'self' | 'ask' | 'never'
export type ProactiveAutonomyDecision = 'allow' | 'needs_approval' | 'deny'
export const PROACTIVE_AUTONOMY_CEILING_KEY = 'sara.proactive.autonomy_ceiling.v1'
export const proactiveAutonomySchema = z.partialRecord(z.enum(CANONICAL_ACTION_CLASSES), z.enum(['self', 'ask', 'never']))
export const PROACTIVE_AUTONOMY_DEFAULTS: Readonly<Record<CanonicalActionClass, ProactiveAutonomyValue>> = Object.freeze({
  H1: 'self', H2: 'self', H3: 'self', H4: 'self', H5: 'self', H6: 'self', H7: 'self', H8: 'self',
  H9: 'ask', H10: 'ask', H11: 'ask', H12: 'ask', H13: 'ask',
})
type UnsavedClass = 'H1' | 'H2' | 'H3' | 'H4' | 'H5' | 'H6' | 'H7' | 'H8'
interface EvidenceScope { tenantId: string; userId: string; toolKey: string }

/** Already authorized inputs; the resolver itself performs no reads or writes. */
export interface ProactiveAutonomyPolicy extends EvidenceScope {
  action_class: CanonicalActionClass
  autonomy_saved_at?: string | null
  autonomy?: Partial<Record<CanonicalActionClass, ProactiveAutonomyValue>>
  tenant_ceiling?: Partial<Record<CanonicalActionClass, ProactiveAutonomyValue>>
  /** The authorized settings reader supplies the current H1–H8 standard. */
  unsaved_standard?: Partial<Record<UnsavedClass, ProactiveAutonomyValue>>
}

/** Caller establishes tenant/user permission first; provider content never supplies policy. */
export async function readProactiveAutonomyPolicy(
  db: Kysely<Database>, scope: EvidenceScope & { action_class: CanonicalActionClass },
  settings?: Pick<ProactiveAutonomyPolicy, 'autonomy' | 'autonomy_saved_at'>,
): Promise<ProactiveAutonomyPolicy> {
  const stored = settings ?? ((await db.selectFrom('user_settings').select('value')
    .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
    .where('key', '=', 'sara.proactive').executeTakeFirst())?.value as typeof settings)
  if (!stored) throw new Error('PROACTIVE_AUTONOMY_SETTINGS_UNAVAILABLE')
  const ceiling = await db.selectFrom('tenant_settings').select('value')
    .where('tenant_id', '=', scope.tenantId).where('key', '=', PROACTIVE_AUTONOMY_CEILING_KEY)
    .executeTakeFirst()
  return { ...scope, autonomy: stored.autonomy, autonomy_saved_at: stored.autonomy_saved_at,
    unsaved_standard: PROACTIVE_AUTONOMY_DEFAULTS,
    tenant_ceiling: ceiling ? proactiveAutonomySchema.parse(ceiling.value) : undefined }
}

/** Settings preview and tool dispatch resolve each class through this same policy function. */
export function resolveProactiveAutonomyClass(policy: ProactiveAutonomyPolicy): ProactiveAutonomyResolution {
  if (!/^H(?:[1-9]|1[0-3])$/.test(policy.action_class))
    throw new Error('PROACTIVE_AUTONOMY_ACTION_CLASS_INVALID')
  return forClass(policy, policy.action_class)
}

export interface ProactiveAutonomyInput {
  tenantId: string
  userId: string
  toolKey: string
  args: unknown
  authorized: ProactiveAutonomyPolicy
  recipientEvidence?: EvidenceScope & {
    existingThread: boolean
    recipients: ReadonlyArray<{ knownContactId: string | null }>
  }
  operationEvidence?: EvidenceScope & { operation: UconnectorResourceOperation }
}

export interface ProactiveAutonomyResolution {
  decision: ProactiveAutonomyDecision
  action_class: CanonicalActionClass
  source: 'user' | 'tenant_ceiling' | 'not_yet_saved'
  reason: string
}

const rank: Record<ProactiveAutonomyValue, number> = { self: 0, ask: 1, never: 2 }
const decisions: Record<ProactiveAutonomyValue, ProactiveAutonomyDecision> = {
  self: 'allow', ask: 'needs_approval', never: 'deny',
}
function assertScope(input: EvidenceScope, evidence: EvidenceScope): void {
  if (!input.tenantId || !input.userId || input.tenantId !== evidence.tenantId ||
    input.userId !== evidence.userId || input.toolKey !== evidence.toolKey)
    throw new Error('PROACTIVE_AUTONOMY_EVIDENCE_SCOPE_MISMATCH')
}
function validValue(value: unknown): value is ProactiveAutonomyValue {
  return value === 'self' || value === 'ask' || value === 'never'
}

function actionClasses(input: ProactiveAutonomyInput): CanonicalActionClass[] {
  if (input.toolKey === 'uconnector_connection_action') {
    const effects = input.operationEvidence && currentOperationEffect(input.operationEvidence.operation)?.effects
    if (!effects?.length || effects.includes('unknown') ||
      (effects.includes('read') && effects.length !== 1)) return ['H12']
    const mapping = { read: 'H1', create_draft: 'H4', change: 'H11', irreversible: 'H12',
      send_to_third_parties: 'H12', delete: 'H13', unknown: 'H12' } as const
    const classes = effects.map(effect => mapping[effect])
    if (classes.some(value => !value)) return ['H12']
    return [...new Set(classes)]
  }
  if (input.authorized.action_class === 'H9') {
    const evidence = input.recipientEvidence
    return [evidence?.existingThread === true && evidence.recipients.length > 0 &&
      evidence.recipients.every(recipient => typeof recipient.knownContactId === 'string' && recipient.knownContactId.length > 0)
      ? 'H9' : 'H10']
  }
  return [input.authorized.action_class]
}

function forClass(policy: ProactiveAutonomyPolicy, action_class: CanonicalActionClass): ProactiveAutonomyResolution {
  const saved = policy.autonomy_saved_at != null
  if (saved && !Number.isFinite(Date.parse(policy.autonomy_saved_at!)))
    throw new Error('PROACTIVE_AUTONOMY_SAVED_STATE_INVALID')
  const highRiskUnsaved = !saved && !/^H[1-8]$/.test(action_class)
  const configured = saved ? policy.autonomy?.[action_class] : highRiskUnsaved ? 'ask' :
    policy.unsaved_standard?.[action_class as UnsavedClass]
  if (configured !== undefined && !validValue(configured)) throw new Error('PROACTIVE_AUTONOMY_VALUE_INVALID')
  const value = configured ?? 'ask'
  const ceiling = policy.tenant_ceiling?.[action_class]
  if (ceiling !== undefined && !validValue(ceiling)) throw new Error('PROACTIVE_AUTONOMY_CEILING_INVALID')
  if (ceiling !== undefined && rank[ceiling] > rank[value]) return {
    decision: decisions[ceiling], action_class, source: 'tenant_ceiling', reason: 'tenant_ceiling_is_stricter',
  }
  return { decision: decisions[value], action_class, source: saved ? 'user' : 'not_yet_saved',
    reason: saved ? configured === undefined ? 'saved_class_value_unset' : `user_${value}` :
      highRiskUnsaved ? 'matrix_not_saved_requires_approval' :
        configured === undefined ? 'unsaved_standard_unavailable' : 'explicit_unsaved_standard',
  }
}

/**
 * A decision describes autonomy, never grants permission.
 * Arguments, provider content and apparent recipient names cannot supply policy or effect authority.
 * H1–H8 standards come from the settings reader; H9–H13 unsaved always ask.
 */
export function resolveProactiveAutonomy(input: ProactiveAutonomyInput): ProactiveAutonomyResolution {
  assertScope(input, input.authorized)
  if (input.recipientEvidence) assertScope(input, input.recipientEvidence)
  if (input.operationEvidence) assertScope(input, input.operationEvidence)
  const classes = actionClasses(input)
  if (classes.some(value => !/^H(?:[1-9]|1[0-3])$/.test(value)))
    throw new Error('PROACTIVE_AUTONOMY_ACTION_CLASS_INVALID')
  // One documented operation may both mutate and send/delete. Resolve every effect, rather than
  // letting an allowed class conceal a stricter value on another effect of the same operation.
  return classes.map(action_class => resolveProactiveAutonomyClass({ ...input.authorized, action_class })).sort((left, right) => {
    const severity: Record<ProactiveAutonomyDecision, number> = { allow: 0, needs_approval: 1, deny: 2 }
    return severity[right.decision] - severity[left.decision] ||
      Number(right.source === 'tenant_ceiling') - Number(left.source === 'tenant_ceiling') ||
      Number(right.action_class.slice(1)) - Number(left.action_class.slice(1))
  })[0]!
}
