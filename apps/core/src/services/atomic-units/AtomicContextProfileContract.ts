import { z } from 'zod'

import { listAtomicLabelDefinitions } from './AtomicLabelRegistry'

export const ATOMIC_CONTEXT_READ_PROFILES = [
  'current',
  'recent_changes',
  'decisions',
  'open_loops',
  'relationships',
  'timeline',
  'evidence',
  'contradictions',
] as const

export const atomicContextReadProfileSchema = z.enum(ATOMIC_CONTEXT_READ_PROFILES)
export type AtomicContextReadProfile = z.infer<typeof atomicContextReadProfileSchema>

export interface AtomicContextProfileSelection {
  readonly profile: AtomicContextReadProfile
  readonly exposureStates: readonly ('active' | 'contested')[]
  readonly updatedSince?: Date
  readonly requiresEvidence: boolean
}

export interface AtomicContextProfileContract {
  readonly profile: AtomicContextReadProfile
  readonly cellId: string
  readonly consumerKey: 'tool-broker.context-read'
  readonly objectFamily: 'atomic-context-subject'
  readonly profileKey: string
  readonly labelKey: string
  readonly sourceClass: 'current-policy-visible-lineage'
  readonly rolloutCapabilityId: string
  readonly rolloutCapabilityVersion: '1.0.0'
  readonly labelKeys?: readonly string[]
  readonly selection: AtomicContextProfileSelection
  readonly resultOrder: 'head_key' | 'newest_first'
}

const decisionLabels = labelsWithUnitTypes(['decision'])
const openLoopLabels = labelsWithUnitTypes([
  'blocker',
  'commitment',
  'next_action',
  'open_question',
])
const relationshipLabels = labelsWithUnitTypes(['relationship'])
const timelineLabels = Object.freeze(
  listAtomicLabelDefinitions()
    .filter((definition) => definition.cardinality.kind === 'historical_event')
    .map((definition) => definition.key)
    .sort()
)

const base = {
  consumerKey: 'tool-broker.context-read',
  objectFamily: 'atomic-context-subject',
  sourceClass: 'current-policy-visible-lineage',
  rolloutCapabilityVersion: '1.0.0',
} as const

const contracts: Readonly<Record<AtomicContextReadProfile, AtomicContextProfileContract>> =
  deepFreeze({
    current: contract('current', {
      exposureStates: ['active', 'contested'],
      requiresEvidence: false,
    }),
    recent_changes: contract(
      'recent_changes',
      { exposureStates: ['active', 'contested'], requiresEvidence: false },
      { resultOrder: 'newest_first' }
    ),
    decisions: contract(
      'decisions',
      { exposureStates: ['active', 'contested'], requiresEvidence: false },
      { labelKeys: decisionLabels }
    ),
    open_loops: contract(
      'open_loops',
      { exposureStates: ['active', 'contested'], requiresEvidence: false },
      { labelKeys: openLoopLabels }
    ),
    relationships: contract(
      'relationships',
      { exposureStates: ['active', 'contested'], requiresEvidence: false },
      { labelKeys: relationshipLabels }
    ),
    timeline: contract(
      'timeline',
      { exposureStates: ['active', 'contested'], requiresEvidence: false },
      { labelKeys: timelineLabels, resultOrder: 'newest_first' }
    ),
    evidence: contract('evidence', {
      exposureStates: ['active', 'contested'],
      requiresEvidence: true,
    }),
    contradictions: contract('contradictions', {
      exposureStates: ['contested'],
      requiresEvidence: false,
    }),
  })

const RECENT_CHANGES_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000

export function getAtomicContextProfileContract(
  profile: AtomicContextReadProfile,
  now: Date = new Date()
): AtomicContextProfileContract {
  const registered = contracts[profile]
  if (!registered) throw new Error(`Unsupported Atomic Context profile: ${String(profile)}`)
  if (profile !== 'recent_changes') return registered
  return deepFreeze({
    ...registered,
    selection: {
      ...registered.selection,
      updatedSince: new Date(now.getTime() - RECENT_CHANGES_WINDOW_MS),
    },
  })
}

export function listAtomicContextProfileContracts(): readonly AtomicContextProfileContract[] {
  return ATOMIC_CONTEXT_READ_PROFILES.map((profile) => contracts[profile])
}

function contract(
  profile: AtomicContextReadProfile,
  selection: Omit<AtomicContextProfileSelection, 'profile'>,
  options: {
    readonly labelKeys?: readonly string[]
    readonly resultOrder?: AtomicContextProfileContract['resultOrder']
  } = {}
): AtomicContextProfileContract {
  const slug = profile.replace(/_/g, '-')
  return {
    ...base,
    profile,
    cellId: `au4.context-read.${slug}.v1`,
    profileKey: `atomic-context.${profile}.v1`,
    labelKey: `atomic-context.${profile}`,
    rolloutCapabilityId: `atomic-context.read.profile.${profile}`,
    labelKeys: options.labelKeys,
    selection: { profile, ...selection },
    resultOrder: options.resultOrder ?? 'head_key',
  }
}

function labelsWithUnitTypes(unitTypes: readonly string[]): readonly string[] {
  const allowed = new Set(unitTypes)
  return Object.freeze(
    listAtomicLabelDefinitions()
      .filter((definition) =>
        definition.allowed_unit_types.some((unitType) => allowed.has(unitType))
      )
      .map((definition) => definition.key)
      .sort()
  )
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}
