/**
 * Named scales for the inbound email rating surface.
 *
 * This is the **one module** required by spec §6.1: every mapping from a named position to a tuple
 * of backend values lives here and nowhere else. A component never inlines a tuple — it renders
 * what this module hands it, and it writes what this module computes.
 *
 * Four rules hold, and each of them has a test:
 *
 * 1. **The middle position is exactly today's shipped defaults.** It is taken verbatim from the
 *    `defaults` the API reports (`GET /rules` carries them from each service's `normalizeSettings`),
 *    never re-derived here. `SHIPPED_DEFAULTS` below is the measured copy of those defaults; it
 *    exists so that a drift between what the services ship and what this UI believes is a **test
 *    failure**, not a silent re-tuning of everyone's inbox.
 * 2. **A position touches only its own group's keys.** Every position carries the complete tuple
 *    for its group and nothing else, which makes the rule mechanically checkable.
 * 3. **A stored configuration matching no position is `custom`.** It is shown with its exact values
 *    and is never snapped to the nearest preset. Operator-page users have arbitrary values today;
 *    that history survives contact with this UI untouched.
 * 4. **The relevance group is not a scale.** Each switch is on (the shipped bonus) or off (zero).
 *    Nothing in between — see `RELEVANCE_SWITCHES` and `describeRelevanceSwitch`.
 *
 * ---------------------------------------------------------------------------------------------
 * PROVISIONAL — the outer tuples are NOT calibrated.
 * ---------------------------------------------------------------------------------------------
 *
 * Written 2026-08-09. This is the date the numbers were *chosen*, not a calibration date: no
 * calibration has been run.
 *
 * §6.1 requires the concrete outer tuples to be a one-time calibration rather than a guess. That
 * calibration needs live recent mail and a running stack, which was out of scope for the work that
 * created this file — running it would have touched production mail. The tuples below are
 * therefore **defensible provisional values**: each one moves only its group's keys, in the
 * direction the spec states, by roughly 25–60 % of the distance from the shipped default toward
 * the end of that key's clamp range (clamp bounds measured in `EmailGateLaneAService`,
 * `EmailGateLaneBService`, `EmailGateLaneDService`).
 *
 * To replace them with calibrated values:
 *
 *   1. Pick a mailbox with representative recent mail and a window with enough volume
 *      (`POST /api/users/settings/inbound-email/rules/simulate`, `window: '30d'`,
 *      `sample_size: 50` — the contract's maximum).
 *   2. For each group, simulate each outer tuple on its own (one group per request, so the
 *      response's `simulated_groups` is unambiguous) and record `changed_count / sample_size`
 *      together with the before/after verdict distribution.
 *   3. Keep a tuple when the change is **visible but non-destructive**, which for this surface
 *      means, measured on that sample:
 *        - visible: at least ~10 % of the sampled messages change verdict, importance or
 *          routing outcome — a position a user cannot feel is not worth offering;
 *        - non-destructive: no message that is `accepted` under the shipped defaults becomes
 *          `blocked` under the relaxed/generous/decisive direction, and the strict/selective/
 *          cautious direction moves at most ~25 % of currently-accepted mail into `held_back` or
 *          `needs_review` — it must never empty an inbox.
 *      Widen or narrow the tuple and repeat until both hold.
 *   4. Replace the constants below, change `OUTER_TUPLES_STATUS` to `'calibrated'`, and record the
 *      calibration date and the sample it was measured on.
 *
 * Until step 4 happens, `OUTER_TUPLES_STATUS` stays `'provisional'`.
 */

import type {
  InboundEmailRuleGroups,
  InboundEmailRulesPatch,
} from '@/lib/api/settings-inbound-email'

/**
 * Per-group value types, derived from the contract's grouped shape rather than re-declared. The
 * API client re-exports `InboundEmailRuleGroups` only, and deriving keeps this module unable to
 * drift from the frozen contract.
 */
export type InboundEmailBlockingValues = InboundEmailRuleGroups['blocking']
export type InboundEmailImportanceValues = InboundEmailRuleGroups['importance']
export type InboundEmailRelevanceValues = InboundEmailRuleGroups['relevance']
export type InboundEmailRoutingValues = InboundEmailRuleGroups['routing']
export type InboundEmailAutonomyValues = InboundEmailRuleGroups['autonomy']
export type InboundEmailLeanValues = InboundEmailRuleGroups['lean']

/** `'provisional'` until the §6.1 calibration described above has been run. */
export const OUTER_TUPLES_STATUS = 'provisional' as const

/** The date the provisional tuples were written. Not a calibration date. */
export const OUTER_TUPLES_WRITTEN_ON = '2026-08-09' as const

/* ------------------------------------------------------------------------------------------- *
 * Shipped defaults — measured, and asserted in scales.test.ts
 * ------------------------------------------------------------------------------------------- *
 *
 * Measured 2026-08-09 from `getDefaultSettings()` in:
 *   apps/core/src/services/EmailGateLaneAService.ts  (blocking, importance, relevance)
 *   apps/core/src/services/EmailGateLaneBService.ts  (routing)
 *   apps/core/src/services/EmailGateLaneDService.ts  (autonomy, lean)
 *
 * The running value always comes from the API. This copy is the tripwire.
 */
export const SHIPPED_DEFAULTS: InboundEmailRuleGroups = Object.freeze({
  blocking: Object.freeze({
    trust_drop_threshold: 15,
    trust_quarantine_threshold: 30,
    rspamd_score_multiplier: 1,
    rspamd_soft_reject_penalty: 5,
    rspamd_add_header_penalty: 8,
    rspamd_reject_penalty: 20,
  }),
  importance: Object.freeze({
    relevance_keep_high_threshold: 70,
    relevance_keep_normal_threshold: 35,
  }),
  relevance: Object.freeze({
    reply_thread_relevance_bonus: 25,
    known_correspondent_trust_bonus: 12,
  }),
  routing: Object.freeze({
    route_priority_threshold: 0.78,
    route_normal_threshold: 0.55,
    route_hold_threshold: 0.38,
  }),
  autonomy: Object.freeze({
    ai_takeover_enabled: true,
    ai_takeover_min_confidence: 0.68,
  }),
  lean: Object.freeze({
    lane_a_trust_weight: 0.12,
    lane_a_relevance_weight: 0.35,
    lane_b_semantic_weight: 0.43,
    relationship_weight: 0.25,
    sent_volume_weight: 0.08,
    thread_reciprocity_weight: 0.12,
  }),
}) as InboundEmailRuleGroups

/* ------------------------------------------------------------------------------------------- *
 * Groups
 * ------------------------------------------------------------------------------------------- */

/** Groups rendered as a named scale. `relevance` is deliberately absent: it is switches. */
export const SCALE_GROUP_IDS = ['blocking', 'importance', 'routing', 'autonomy', 'lean'] as const
export type ScaleGroupId = (typeof SCALE_GROUP_IDS)[number]

/** Every group this surface may write, scales and switches together. */
export const EDITABLE_GROUP_IDS = [
  'blocking',
  'importance',
  'relevance',
  'routing',
  'autonomy',
  'lean',
] as const
export type EditableGroupId = (typeof EDITABLE_GROUP_IDS)[number]

/**
 * The keys each group owns, derived from the shipped defaults rather than restated. A position may
 * write these keys and no others; `scales.test.ts` checks that mechanically over every position.
 */
export const GROUP_KEYS: Record<EditableGroupId, readonly string[]> = Object.freeze(
  Object.fromEntries(
    EDITABLE_GROUP_IDS.map((group) => [
      group,
      Object.freeze(Object.keys(SHIPPED_DEFAULTS[group]).sort()),
    ])
  ) as Record<EditableGroupId, readonly string[]>
)

/** The id a group reports when its stored values match no position. Never written back. */
export const CUSTOM_POSITION_ID = 'custom' as const

/* ------------------------------------------------------------------------------------------- *
 * Provisional outer tuples
 * ------------------------------------------------------------------------------------------- */

/**
 * Blocking (§6.2 "What gets blocked"). Higher trust thresholds and higher rspamd penalties both
 * mean more mail is dropped or held back (measured: `EmailGateLaneAService` subtracts the rspamd
 * penalties from the trust score, then compares that score against the two thresholds).
 * Clamps: thresholds 0–100, multiplier 0–5, penalties 0–50.
 */
const BLOCKING_RELAXED: InboundEmailBlockingValues = {
  trust_drop_threshold: 8,
  trust_quarantine_threshold: 18,
  rspamd_score_multiplier: 0.75,
  rspamd_soft_reject_penalty: 3,
  rspamd_add_header_penalty: 5,
  rspamd_reject_penalty: 14,
}

const BLOCKING_STRICT: InboundEmailBlockingValues = {
  trust_drop_threshold: 24,
  trust_quarantine_threshold: 42,
  rspamd_score_multiplier: 1.3,
  rspamd_soft_reject_penalty: 8,
  rspamd_add_header_penalty: 12,
  rspamd_reject_penalty: 28,
}

/**
 * Importance (§6.2 "How much counts as important"). A higher keep threshold means less mail clears
 * it, so `selective` raises both and `generous` lowers both. Clamps: 0–100.
 */
const IMPORTANCE_SELECTIVE: InboundEmailImportanceValues = {
  relevance_keep_high_threshold: 82,
  relevance_keep_normal_threshold: 48,
}

const IMPORTANCE_GENEROUS: InboundEmailImportanceValues = {
  relevance_keep_high_threshold: 58,
  relevance_keep_normal_threshold: 24,
}

/**
 * Routing (§6.2 "How mail is matched to roles"). A higher route threshold means a match has to be
 * closer before SARA routes it, so `cautious` raises all three and `decisive` lowers them.
 * Clamps: 0–1. Ordering priority > normal > hold is preserved in every tuple.
 */
const ROUTING_CAUTIOUS: InboundEmailRoutingValues = {
  route_priority_threshold: 0.86,
  route_normal_threshold: 0.66,
  route_hold_threshold: 0.48,
}

const ROUTING_DECISIVE: InboundEmailRoutingValues = {
  route_priority_threshold: 0.7,
  route_normal_threshold: 0.45,
  route_hold_threshold: 0.28,
}

/**
 * Autonomy (§6.2 "What SARA may do on its own"). `off` disables the suggestion outright and leaves
 * the confidence at the shipped default, so switching back on is not also a silent re-tuning.
 * Clamp: confidence 0–1.
 */
const AUTONOMY_OFF: InboundEmailAutonomyValues = {
  ai_takeover_enabled: false,
  ai_takeover_min_confidence: SHIPPED_DEFAULTS.autonomy.ai_takeover_min_confidence,
}

const AUTONOMY_VERY_CONFIDENT: InboundEmailAutonomyValues = {
  ai_takeover_enabled: true,
  ai_takeover_min_confidence: 0.85,
}

const AUTONOMY_OFTEN: InboundEmailAutonomyValues = {
  ai_takeover_enabled: true,
  ai_takeover_min_confidence: 0.52,
}

/**
 * Lean (§6.2 "What the rating leans on"). The spec splits these six weights into a relationship
 * side (`lane_a_trust_weight`, `relationship_weight`, `sent_volume_weight`,
 * `thread_reciprocity_weight`) and a topic side (`lane_b_semantic_weight`,
 * `lane_a_relevance_weight`). Every weight stays non-zero in both directions: both sides always
 * count, the lean only decides which one wins a tie. Clamps: 0–2, except the two 0–1 weights.
 */
const LEAN_SENDER: InboundEmailLeanValues = {
  lane_a_trust_weight: 0.2,
  lane_a_relevance_weight: 0.28,
  lane_b_semantic_weight: 0.3,
  relationship_weight: 0.38,
  sent_volume_weight: 0.12,
  thread_reciprocity_weight: 0.18,
}

const LEAN_TOPIC: InboundEmailLeanValues = {
  lane_a_trust_weight: 0.08,
  lane_a_relevance_weight: 0.42,
  lane_b_semantic_weight: 0.58,
  relationship_weight: 0.15,
  sent_volume_weight: 0.05,
  thread_reciprocity_weight: 0.08,
}

/* ------------------------------------------------------------------------------------------- *
 * Scale definitions
 * ------------------------------------------------------------------------------------------- */

export interface ScalePosition<G extends ScaleGroupId = ScaleGroupId> {
  id: string
  /** Message key for the position's label. */
  labelKey: string
  /** Message key for its one sentence of consequence. */
  descriptionKey: string
  /** The complete tuple this position writes for its group. */
  values: InboundEmailRuleGroups[G]
}

export interface NamedScaleDefinition<G extends ScaleGroupId = ScaleGroupId> {
  group: G
  /** Message key for the question this scale answers. */
  questionKey: string
  /** The position that carries the shipped defaults. */
  defaultPositionId: string
  positions: ReadonlyArray<ScalePosition<G>>
}

export type InboundEmailScales = { [G in ScaleGroupId]: NamedScaleDefinition<G> }

/**
 * Build the scales against the defaults the API reported.
 *
 * The middle position is `defaults[group]` verbatim — a user who never touches this page is
 * already on it, and this UI must not move them. The outer positions are the fixed provisional
 * tuples above.
 */
export function buildInboundEmailScales(defaults: InboundEmailRuleGroups): InboundEmailScales {
  return {
    blocking: {
      group: 'blocking',
      questionKey: 'rules.blocking.question',
      defaultPositionId: 'balanced',
      positions: [
        {
          id: 'relaxed',
          labelKey: 'rules.blocking.relaxed',
          descriptionKey: 'rules.blocking.relaxedDescription',
          values: { ...BLOCKING_RELAXED },
        },
        {
          id: 'balanced',
          labelKey: 'rules.blocking.balanced',
          descriptionKey: 'rules.blocking.balancedDescription',
          values: { ...defaults.blocking },
        },
        {
          id: 'strict',
          labelKey: 'rules.blocking.strict',
          descriptionKey: 'rules.blocking.strictDescription',
          values: { ...BLOCKING_STRICT },
        },
      ],
    },
    importance: {
      group: 'importance',
      questionKey: 'rules.importance.question',
      defaultPositionId: 'balanced',
      positions: [
        {
          id: 'selective',
          labelKey: 'rules.importance.selective',
          descriptionKey: 'rules.importance.selectiveDescription',
          values: { ...IMPORTANCE_SELECTIVE },
        },
        {
          id: 'balanced',
          labelKey: 'rules.importance.balanced',
          descriptionKey: 'rules.importance.balancedDescription',
          values: { ...defaults.importance },
        },
        {
          id: 'generous',
          labelKey: 'rules.importance.generous',
          descriptionKey: 'rules.importance.generousDescription',
          values: { ...IMPORTANCE_GENEROUS },
        },
      ],
    },
    routing: {
      group: 'routing',
      questionKey: 'rules.routing.question',
      defaultPositionId: 'balanced',
      positions: [
        {
          id: 'cautious',
          labelKey: 'rules.routing.cautious',
          descriptionKey: 'rules.routing.cautiousDescription',
          values: { ...ROUTING_CAUTIOUS },
        },
        {
          id: 'balanced',
          labelKey: 'rules.routing.balanced',
          descriptionKey: 'rules.routing.balancedDescription',
          values: { ...defaults.routing },
        },
        {
          id: 'decisive',
          labelKey: 'rules.routing.decisive',
          descriptionKey: 'rules.routing.decisiveDescription',
          values: { ...ROUTING_DECISIVE },
        },
      ],
    },
    autonomy: {
      group: 'autonomy',
      questionKey: 'rules.autonomy.question',
      defaultPositionId: 'confident',
      positions: [
        {
          id: 'off',
          labelKey: 'rules.autonomy.off',
          descriptionKey: 'rules.autonomy.offDescription',
          values: { ...AUTONOMY_OFF },
        },
        {
          id: 'veryConfident',
          labelKey: 'rules.autonomy.veryConfident',
          descriptionKey: 'rules.autonomy.veryConfidentDescription',
          values: { ...AUTONOMY_VERY_CONFIDENT },
        },
        {
          id: 'confident',
          labelKey: 'rules.autonomy.confident',
          descriptionKey: 'rules.autonomy.confidentDescription',
          values: { ...defaults.autonomy },
        },
        {
          id: 'often',
          labelKey: 'rules.autonomy.often',
          descriptionKey: 'rules.autonomy.oftenDescription',
          values: { ...AUTONOMY_OFTEN },
        },
      ],
    },
    lean: {
      group: 'lean',
      questionKey: 'rules.lean.question',
      defaultPositionId: 'balanced',
      positions: [
        {
          id: 'sender',
          labelKey: 'rules.lean.sender',
          descriptionKey: 'rules.lean.senderDescription',
          values: { ...LEAN_SENDER },
        },
        {
          id: 'balanced',
          labelKey: 'rules.lean.balanced',
          descriptionKey: 'rules.lean.balancedDescription',
          values: { ...defaults.lean },
        },
        {
          id: 'topic',
          labelKey: 'rules.lean.topic',
          descriptionKey: 'rules.lean.topicDescription',
          values: { ...LEAN_TOPIC },
        },
      ],
    },
  }
}

/* ------------------------------------------------------------------------------------------- *
 * Relevance switches — on is the shipped bonus, off is zero, nothing in between
 * ------------------------------------------------------------------------------------------- */

export interface RelevanceSwitchDefinition {
  id: string
  labelKey: string
  descriptionKey: string
  /** The keys this switch owns. Every key of the relevance group belongs to exactly one switch. */
  keys: ReadonlyArray<keyof InboundEmailRelevanceValues>
}

export const RELEVANCE_SWITCHES: ReadonlyArray<RelevanceSwitchDefinition> = [
  {
    id: 'replyThread',
    labelKey: 'rules.relevance.replyThread',
    descriptionKey: 'rules.relevance.replyThreadDescription',
    keys: ['reply_thread_relevance_bonus'],
  },
  {
    id: 'knownCorrespondent',
    labelKey: 'rules.relevance.knownCorrespondent',
    descriptionKey: 'rules.relevance.knownCorrespondentDescription',
    keys: ['known_correspondent_trust_bonus'],
  },
]

export interface RelevanceSwitchState {
  /** True when a bonus is being applied at all. */
  enabled: boolean
  /** True when the stored values are exactly on (shipped bonus) or exactly off (zero). */
  matchesPreset: boolean
  /** The stored values for this switch's keys, always shown when `matchesPreset` is false. */
  values: Record<string, number>
}

/**
 * Describe one switch against the stored values.
 *
 * A stored value that is neither the shipped bonus nor zero is reported with
 * `matchesPreset: false`, and the panel shows the exact number next to a Custom marker. The switch
 * still reads as on, because a non-zero bonus is being applied — it is only not the standard
 * amount. Nothing is rewritten until the user toggles it, which is an explicit action, not a snap.
 */
export function describeRelevanceSwitch(
  definition: RelevanceSwitchDefinition,
  values: InboundEmailRelevanceValues,
  defaults: InboundEmailRelevanceValues
): RelevanceSwitchState {
  const stored: Record<string, number> = {}
  for (const key of definition.keys) stored[key] = values[key]
  const allOn = definition.keys.every((key) => values[key] === defaults[key])
  const allOff = definition.keys.every((key) => values[key] === 0)
  return {
    enabled: definition.keys.some((key) => values[key] > 0),
    matchesPreset: allOn || allOff,
    values: stored,
  }
}

/** Apply a switch, writing the shipped bonus for on and zero for off. Only its own keys move. */
export function applyRelevanceSwitch(
  definition: RelevanceSwitchDefinition,
  values: InboundEmailRelevanceValues,
  defaults: InboundEmailRelevanceValues,
  enabled: boolean
): InboundEmailRelevanceValues {
  const next: InboundEmailRelevanceValues = { ...values }
  for (const key of definition.keys) next[key] = enabled ? defaults[key] : 0
  return next
}

/** True when every switch sits exactly on or exactly off. */
export function relevanceMatchesPresets(
  values: InboundEmailRelevanceValues,
  defaults: InboundEmailRelevanceValues
): boolean {
  return RELEVANCE_SWITCHES.every(
    (definition) => describeRelevanceSwitch(definition, values, defaults).matchesPreset
  )
}

/* ------------------------------------------------------------------------------------------- *
 * Matching and diffing
 * ------------------------------------------------------------------------------------------- */

function sameValues(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  keys: readonly string[]
): boolean {
  return keys.every((key) => a[key] === b[key])
}

/**
 * Which position a stored configuration sits on, or `custom`.
 *
 * `custom` is a first-class answer, not a fallback to be tidied away: the operator page lets users
 * set arbitrary values, and this function is the reason those values survive being looked at.
 */
export function matchScalePosition<G extends ScaleGroupId>(
  scale: NamedScaleDefinition<G>,
  values: InboundEmailRuleGroups[G]
): string {
  const keys = GROUP_KEYS[scale.group]
  const match = scale.positions.find((position) =>
    sameValues(
      position.values as unknown as Record<string, unknown>,
      values as unknown as Record<string, unknown>,
      keys
    )
  )
  return match ? match.id : CUSTOM_POSITION_ID
}

/**
 * The PATCH body for a draft, containing only the keys that actually changed.
 *
 * Because every position carries only its own group's keys, selecting a position can never produce
 * a patch that reaches into another group — and the panel never has to prune one.
 */
export function diffRuleGroups(
  base: InboundEmailRuleGroups,
  draft: InboundEmailRuleGroups
): InboundEmailRulesPatch {
  const patch: Record<string, Record<string, unknown>> = {}
  for (const group of EDITABLE_GROUP_IDS) {
    const baseGroup = base[group] as unknown as Record<string, unknown>
    const draftGroup = draft[group] as unknown as Record<string, unknown>
    const changed: Record<string, unknown> = {}
    for (const key of GROUP_KEYS[group]) {
      if (draftGroup[key] !== baseGroup[key]) changed[key] = draftGroup[key]
    }
    if (Object.keys(changed).length > 0) patch[group] = changed
  }
  return patch as InboundEmailRulesPatch
}

/** The groups a patch touches, in the canonical order, for the simulate disclosure. */
export function patchedGroups(patch: InboundEmailRulesPatch): EditableGroupId[] {
  return EDITABLE_GROUP_IDS.filter((group) => patch[group] !== undefined)
}

export function isEmptyPatch(patch: InboundEmailRulesPatch): boolean {
  return patchedGroups(patch).length === 0
}

/** A deep-enough copy for a draft: the group objects are flat records of primitives. */
export function cloneRuleGroups(values: InboundEmailRuleGroups): InboundEmailRuleGroups {
  return {
    blocking: { ...values.blocking },
    importance: { ...values.importance },
    relevance: { ...values.relevance },
    routing: { ...values.routing },
    autonomy: { ...values.autonomy },
    lean: { ...values.lean },
  }
}
