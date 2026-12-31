// The running parts of both Demos and what of them does not belong to the active release. The receipt is written by
// scripts/demo-runtime/stable/status.mjs. Nothing here reads a file or knows a process.
export type ReleaseStand = {
  environment: 'hot' | 'stable' | 'both'
  part: 'web' | 'core' | 'chat' | 'background' | 'proactive' | 'database'
  /** Null when the part does not run or could not be read. The database has a version instead. */
  commit?: string | null
  version?: string | null
  /** When this release went live, or the worker was started with it. */
  at: string | null
  /** Its code was written before that of the active release. */
  older?: boolean
}
export type ActiveRelease = { commit: string; number: string; releasedAt: string }

const environments = ['hot', 'stable', 'both'], parts = ['web', 'core', 'chat', 'background', 'proactive', 'database']
const text = (value: unknown, shape: RegExp) => (typeof value === 'string' && shape.test(value) ? value : null)

/** Only the fields that are shown, each in its known form. */
export function readStands(value: unknown): ReleaseStand[] {
  return (Array.isArray(value) ? value : []).flatMap((row) => {
    if (!environments.includes(row?.environment) || !parts.includes(row?.part)) return []
    const at = typeof row.at === 'string' && Number.isFinite(Date.parse(row.at)) ? row.at : null
    const { environment, part } = row as ReleaseStand
    return [part === 'database' ? { environment, part, version: text(row.version, /^\d{1,20}$/), at }
      : { environment, part, commit: text(row.commit, /^[0-9a-f]{40}$/), at, older: row.older === true }]
  })
}

export type Deviation = { commit: string; older: boolean; stands: ReleaseStand[] }

/** The Web of Stable may be a build of its own. Everything else belongs to the one backend of both Demos. */
export const isOwnBuild = ({ environment, part }: ReleaseStand) => environment === 'stable' && part === 'web'

/** What of the backend and of Hot does not run the active release, one entry for every other commit, and what does not run. */
export function compareStands(stands: readonly ReleaseStand[], release: ActiveRelease): { deviating: Deviation[]; missing: ReleaseStand[] } {
  const deviating = new Map<string, Deviation>()
  for (const stand of stands) {
    if (!stand.commit || stand.commit === release.commit || isOwnBuild(stand)) continue
    const known = deviating.get(stand.commit) ?? { commit: stand.commit, older: false, stands: [] }
    known.older ||= stand.older === true
    known.stands.push(stand)
    deviating.set(stand.commit, known)
  }
  return { deviating: [...deviating.values()], missing: stands.filter(({ commit, version }) => !commit && !version) }
}
