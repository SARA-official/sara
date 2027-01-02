import 'server-only'

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readStands, type ActiveRelease, type ReleaseStand } from './release-stands'
import { getCoreApiBaseUrl } from './server-core-api'

const releaseDirectory = '/var/lib/sara-release-metadata/demo-hot-web-3021'
const fullSha = /^[0-9a-f]{40}$/
const demoOrigins = new Set(['http://127.0.0.1:3011', 'http://127.0.0.1:3121', 'http://127.0.0.1:3122'])
const maxAge = 3 * 60 * 1000

export type ReleaseProblem = 'separate' | 'schema' | 'routes' | 'online' | 'web'

export type SettingsReleaseMetadata = {
  /** Only when this very Web and its Core run the active release. The handover of a slot relies on it. */
  number: string | null
  /** Whether both Demos answer a chat through the same backend of the active release. Not a word about the Web of Stable. */
  status: 'aligned' | 'drift' | 'unknown'
  performance: 'PASS' | 'FAIL' | 'NB'
  expiresAt: number | null
  /** The Demo this page belongs to. Its parts answer the chat of whoever looks at it. */
  environment: 'hot' | 'stable'
  release: ActiveRelease | null
  stands: ReleaseStand[]
  /** When the receipt behind the stands was written. Null without one. */
  observedAt: string | null
  stale: boolean
  /** What the receipt found besides the versions. */
  problems: ReleaseProblem[]
}

function utcTime(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) return NaN
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value.slice(0, 19)) ? time : NaN
}

function releaseNumber(time: number) {
  const format = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  })
  return format.format(time).replace(/[^0-9]/g, '').replace(/^(\d{8})/, '$1.')
}

// A degraded database can still report a valid build identity.
async function getDemoCommit(origin: string): Promise<string | null> {
  if (!demoOrigins.has(origin)) return null
  try {
    const response = await fetch(origin + '/health', { cache: 'no-store' })
    if (!response.ok) return null
    const health = await response.json()
    const commit = health?.build?.build_commit
    return ['ok', 'degraded'].includes(health?.status) && typeof commit === 'string' && fullSha.test(commit)
      ? commit
      : null
  } catch {
    return null
  }
}

async function getActiveDemoSlotCommit(): Promise<string | null> {
  const { BUILD_COMMIT: sha, SARA_WEB_BUILD_SLOT: slot } = process.env
  if (!sha || !fullSha.test(sha) || slot !== `demo-${sha}`) return null

  try {
    // Next starts in the Web package. This marker is written only for a complete slot build.
    const buildId = await readFile(join(process.cwd(), `.next-${slot}`, 'BUILD_ID'), 'utf8')
    return buildId.trim() ? sha : null
  } catch {
    return null
  }
}

function problemsOf({ checks, stable_web_state: web }: { checks?: Record<string, unknown>; stable_web_state?: unknown }): ReleaseProblem[] {
  const failed = (name: string) => checks?.[name] === false
  return [...(['sameCore', 'sameQueue', 'sameWorker'].some(failed) ? ['separate' as const] : []),
    ...(['schema', 'routes', 'online'] as const).filter(failed), ...(web === 'unknown' ? ['web' as const] : [])]
}

export async function getSettingsReleaseMetadata(): Promise<SettingsReleaseMetadata | undefined> {
  const host = process.env.SARA_WEB_RELEASE_HOST
  const hot = host === 'demo.hosted-sara.example'
  if (!hot && host !== 'dev.hosted-sara.example') return undefined

  const environment = hot ? 'hot' : 'stable'
  let known: SettingsReleaseMetadata = { number: null, status: 'unknown', performance: 'NB', expiresAt: null,
    environment, release: null, stands: [], observedAt: null, stale: false, problems: [] }
  try {
    const current = JSON.parse(await readFile(join(releaseDirectory, 'current.json'), 'utf8'))
    const sha = current.build_commit
    const released = utcTime(current.released_at)
    if (typeof sha !== 'string' || !fullSha.test(sha) || !Number.isFinite(released) || released > Date.now()) return known

    const [web, core] = await Promise.all([
      hot ? process.env.BUILD_COMMIT : getActiveDemoSlotCommit(),
      getDemoCommit(getCoreApiBaseUrl()),
    ])
    // A rollback can activate the same commit again. Match the activation, too.
    const number = releaseNumber(released)
    const record = await readFile(join(releaseDirectory, sha + '.status.json'), 'utf8').then(JSON.parse).catch(() => null)
    const observed = utcTime(record?.observed_at)
    const expiresAt = observed + maxAge
    const now = Date.now()
    const belongs = record?.schema === 'sara.demo.baseline.v1' && record.build_commit === sha &&
      record.released_at === current.released_at && record.number === number &&
      Number.isFinite(observed) && observed >= released && observed <= now
    // This Web and its Core are known right now, also before the first receipt of a release.
    const own = { web: web && fullSha.test(web) ? web : null, core }
    const stands = belongs ? readStands(record.stands) : []
    const receipt = stands.length > 0, fresh = belongs && expiresAt > now
    const times = { release: { commit: sha, number, releasedAt: current.released_at }, observedAt: receipt ? record.observed_at : null,
      stale: receipt && !fresh, expiresAt: fresh ? expiresAt : null, problems: receipt ? problemsOf(record) : [] }
    if (!receipt) for (const part of ['web', 'core'] as const) stands.push({ environment, part, commit: null, at: null })
    known = { ...known, ...times, stands: stands.map((stand) => {
      const live = stand.environment === environment && (stand.part === 'web' || stand.part === 'core') ? own[stand.part] : null
      return live && live !== stand.commit ? { ...stand, commit: live, at: live === sha ? current.released_at : null, older: false } : stand
    }) }
    // The handover of a slot asks whether this very Web is the active release. The page does not.
    if (own.web === sha && core === sha) known.number = number
    if ((core && core !== sha) || (hot && own.web && own.web !== sha)) return { ...known, status: 'drift' }
    if (core !== sha || (hot && own.web !== sha) || !fresh) return known

    if (record.chat_aligned !== true) return record.status === 'drift' ? { ...known, status: 'drift' } : known
    const performance = record.performance
    if (record.stable_core !== sha || !['PASS', 'FAIL', 'NB'].includes(performance)) return known
    return { ...known, status: 'aligned', performance }
  } catch {
    return known
  }
}
