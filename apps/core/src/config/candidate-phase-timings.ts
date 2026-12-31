import { AsyncLocalStorage } from 'node:async_hooks'

/** Stored alongside the existing pass timestamps; no query text, parameters or object IDs. */
export type CandidatePhaseTimes = Record<string, string | number>
type Measurement = { times: CandidatePhaseTimes; sequence: number; overhead: number; open: boolean }
type Scope = { measurement: Measurement; phase: string } | { nextStatement?: () => void }
const current = new AsyncLocalStorage<Scope>()

/** Reviewed readers open this scope. Detached work cannot amend a closed measurement. */
export async function withCandidatePhaseTimings<T>(times: CandidatePhaseTimes, work: () => Promise<T>): Promise<T> {
  const measurement: Measurement = { times, sequence: 0, overhead: 0, open: true }
  try {
    return await current.run({ measurement, phase: 'candidates' }, work)
  } finally {
    measurement.open = false
    times.candidates_marker_recording_ms = measurement.overhead
  }
}

/** Release clearing is detached pool hygiene, outside the awaited candidate query. */
export function withoutCandidatePhaseTimings<T>(work: () => T): T {
  return current.exit(work)
}

/** Observe one physical statement after a writer boundary, using the existing pg hook. */
export async function withNextDatabaseStatement<T>(
  work: (observe: (onStarted: () => void) => void) => Promise<T>,
): Promise<T> {
  const scope: { nextStatement?: () => void } = {}
  try {
    return await current.run(scope, () => work(onStarted => { scope.nextStatement = onStarted }))
  } finally {
    scope.nextStatement = undefined
  }
}

/** Capture at invocation, since a pg callback may settle in a different async context. */
export function beginCandidatePhase(kind: string): ((failed?: boolean) => void) | null {
  const scope = current.getStore()
  if (!scope) return null
  if (!('measurement' in scope)) {
    if (kind === 'sql' && scope.nextStatement) {
      const onStarted = scope.nextStatement
      scope.nextStatement = undefined
      onStarted()
    }
    return null
  }
  if (!scope.measurement.open) return null
  const { measurement } = scope
  const started = performance.now()
  const key = `${scope.phase}_${kind}_${++measurement.sequence}`
  measurement.times[`${key}_started_at`] = new Date().toISOString()
  measurement.overhead += performance.now() - started
  let settled = false
  return (failed = false) => {
    if (settled || !measurement.open) return
    const finished = performance.now()
    settled = true
    measurement.times[`${key}_finished_at`] = new Date().toISOString()
    measurement.times[`${key}_duration_ms`] = Math.max(0, finished - started)
    if (failed) measurement.times[`${key}_failed`] = 1
    measurement.overhead += performance.now() - finished
  }
}

/** Named, possibly nested reader spans. SQL and acquire spans inherit the innermost reader name. */
export function timeCandidatePhase<T>(phase: string, work: () => Promise<T>): Promise<T> {
  const scope = current.getStore()
  if (!scope || !('measurement' in scope) || !scope.measurement.open) return work()
  const finish = beginCandidatePhase(phase)!
  return current.run({ measurement: scope.measurement, phase: `candidates_${phase}` }, async () => {
    try {
      return await work()
    } catch (error) {
      finish(true)
      throw error
    } finally {
      finish()
    }
  })
}
