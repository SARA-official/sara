import { namesDevelopmentScope } from '../read-adapters/developmentQueryRoute'

/** The question itself names the development scope; no named object is needed. */
export function namesDevelopmentQuestion(question: string | undefined | null) {
  return Boolean(question?.trim()) && namesDevelopmentScope(question!)
}

/**
 * The per-turn development door opens for named objects that carry a readable
 * development unit, for the planner receiver, for explicit replay refs, and now
 * also for a question that names the development scope itself (object-first is
 * still decided by the door's classifier and the named objects it receives).
 */
export function developmentQuestionNeedsDoor(input: {
  question?: string | null
  doorObjects: readonly unknown[]
  developmentReceiver: boolean
  developmentRefs?: readonly unknown[]
}) {
  return input.doorObjects.length > 0 || input.developmentReceiver || Boolean(input.developmentRefs?.length)
    || namesDevelopmentQuestion(input.question)
}

/**
 * Manifest coverage for a development block owned by the question package.
 * `examined` includes the inactive/history entries that the manifest shows as
 * a separate "not loaded" count, so `of` names the active examined entries.
 */
export function developmentManifestCoverage(delivery: unknown, inactive: number) {
  if (!delivery || typeof delivery !== 'object') return undefined
  const value = delivery as Record<string, unknown>
  if (typeof value.shown !== 'number' || typeof value.examined !== 'number') return undefined
  const shown = Math.max(0, Math.floor(value.shown))
  const examined = Math.max(shown, Math.floor(value.examined))
  const inactiveCount = Math.max(0, Math.floor(inactive))
  return { shown, of: Math.max(shown, examined - inactiveCount),
    ...(inactiveCount > 0 ? { inactive_matching: inactiveCount } : {}) }
}
