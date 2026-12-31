import { classifyIntentRisk } from '../coreengine/policy/intentRisk'
import type { CoreIntent } from '../coreengine/intents/schemas'

/**
 * Deterministic derivation of the two `situation_json` fields that P13 hardcoded.
 *
 * Spec O1 describes `situation_json` as a "deterministic snapshot: object type/refs, risk,
 * reversibility, channel" and O2.2 forbids inferring anything at capture time. Both functions here
 * are pure, synchronous, and read only what the approval record already carries; neither adds a
 * query or a model call to any foreground path.
 *
 * The rule both follow: an honest `null` (or an empty array) beats a plausible constant. A constant
 * is not a snapshot, and a corpus of identical values is a discriminator WS4b cannot key on.
 */

export interface DecisionSituationRisk {
  /**
   * The product's own intent risk taxonomy, or `null` when the record carries no intent key to
   * classify. Never a constant.
   */
  risk: 'read' | 'mutation' | 'destructive' | null
  /**
   * `false` only where the taxonomy actually says so; `null` everywhere else. The approval record
   * has no reversibility column, and `mutation` genuinely does not tell us whether the action can
   * be undone — so `null` is the truthful value, not `true`.
   */
  reversibility: boolean | null
}

/**
 * `classifyIntentRisk` is two `Set` lookups with a `mutation` default
 * (`coreengine/policy/intentRisk.ts:43-51`), so an unrecognised key is well-defined rather than
 * undefined behaviour — but a `mutation` verdict for an *absent* key would be exactly the fabricated
 * constant this replaces. Hence the empty-key guard before the call.
 */
export function resolveDecisionSituationRisk(intentKey: string): DecisionSituationRisk {
  const normalized = intentKey.trim()
  if (!normalized) {
    return { risk: null, reversibility: null }
  }
  const risk = classifyIntentRisk(normalized as CoreIntent['intent'])
  return {
    risk,
    reversibility: risk === 'destructive' ? false : null,
  }
}

/**
 * Payload keys that name a business object, mapped to the object type used in a ref string.
 *
 * Deliberately an allowlist rather than a generic `*_id` scan. The live `action_log` payloads carry
 * plenty of `_id`-suffixed keys that are plumbing rather than business objects
 * (`agent_session_run_id`, `chat_turn_id`, `result_id`), and a generic scan would put them in the
 * corpus permanently. Extending this map is cheap; un-poisoning a corpus is not.
 *
 * `hat_id` is excluded on purpose: it is already a first-class column on `action_log` and is
 * emitted separately into the lifecycle metadata, so it is context rather than the object the
 * decision was about.
 */
const OBJECT_REF_KEYS: Readonly<Record<string, string>> = Object.freeze({
  automation_id: 'automation',
  board_id: 'board',
  capability_id: 'capability',
  capability_version_id: 'capability_version',
  company_id: 'company',
  contact_id: 'contact',
  goal_id: 'goal',
  initiative_deliverable_id: 'initiative_deliverable',
  initiative_goal_id: 'initiative_goal',
  initiative_id: 'initiative',
  metric_id: 'metric',
  metric_registry_id: 'metric_registry',
  parent_task_id: 'task',
  project_id: 'project',
  proposal_id: 'proposal',
  strategy_theme_id: 'strategy_theme',
  subtask_id: 'subtask',
  tag_id: 'tag',
  tag_ids: 'tag',
  task_id: 'task',
  task_ids: 'task',
  thread_id: 'thread',
  work_item_id: 'work_item',
})

const MAX_OBJECT_REFS = 32

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function pushRef(refs: string[], objectType: string, objectId: unknown): void {
  if (typeof objectId !== 'string') return
  const id = objectId.trim()
  if (!id) return
  const ref = `${objectType}:${id}`
  if (!refs.includes(ref)) refs.push(ref)
}

/**
 * Extract the business objects an approval decision was about from the action's `intent_json`.
 *
 * Returns `[]` when nothing can be extracted. That is the intended outcome, not a failure: an empty
 * array says "this decision named no business object", which is true and inspectable, whereas
 * repeating the approval record's own id says something false about every row.
 */
export function extractDecisionObjectRefs(intentJson: unknown): string[] {
  const payload = asRecord(asRecord(intentJson).payload)
  const refs: string[] = []

  for (const [key, objectType] of Object.entries(OBJECT_REF_KEYS)) {
    const value = payload[key]
    if (Array.isArray(value)) {
      for (const entry of value) pushRef(refs, objectType, entry)
    } else {
      pushRef(refs, objectType, value)
    }
  }

  // `capability.side_effect.preview` — the only intent that can currently reach an approval —
  // carries its targets as untyped records (`intents/schemas.ts:1208`). Where an element names its
  // own type, that naming is better than anything this module could guess.
  const targetRefs = payload.target_refs
  if (Array.isArray(targetRefs)) {
    for (const entry of targetRefs) {
      const target = asRecord(entry)
      const objectType = target.entity_type ?? target.object_type
      const objectId = target.entity_id ?? target.object_id
      if (typeof objectType === 'string' && objectType.trim()) {
        pushRef(refs, objectType.trim(), objectId)
      }
    }
  }

  return refs.slice(0, MAX_OBJECT_REFS)
}
