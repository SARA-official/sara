import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getSettingsReleaseMetadata } from './release-metadata.server'

const { readFile, origin } = vi.hoisted(() => ({ readFile: vi.fn(), origin: vi.fn() }))
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, default: { ...fs, readFile }, readFile }
})
vi.mock('./server-core-api', () => ({ getCoreApiBaseUrl: origin }))

const sha = 'a'.repeat(40)
const other = 'b'.repeat(40)
const current = { build_commit: sha, released_at: '2026-12-29T13:22:53.000Z' }
const record = {
  ...current,
  schema: 'sara.demo.baseline.v1',
  number: '20261229.142253',
  observed_at: '2026-12-29T13:23:00.000Z',
  status: 'aligned',
  performance: 'PASS',
  stable_web: sha,
  stable_core: sha,
  chat_aligned: true,
  stable_web_state: 'same',
  checks: { sameCore: true, sameQueue: true, sameWorker: true, routes: true, schema: true, online: true, webOnline: true },
  stands: [
    { environment: 'hot', part: 'web', commit: sha, at: current.released_at, older: false },
    { environment: 'both', part: 'background', commit: other, at: '2026-12-28T23:50:48.000Z', older: true },
  ],
}

function files(status: object, build = 'complete') {
  readFile.mockImplementation(async (path: string) => {
    if (path.endsWith('/current.json')) return JSON.stringify(current)
    if (path.endsWith('/' + sha + '.status.json')) return JSON.stringify(status)
    if (path.endsWith('/.next-demo-' + sha + '/BUILD_ID')) return build
    throw new Error('Missing file')
  })
}

function live(commit: string) {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, json: async () => ({ status: 'ok', build: { build_commit: commit } }),
  })))
}

describe('Demo version in Settings', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-29T13:24:00.000Z'))
    vi.stubEnv('SARA_WEB_RELEASE_HOST', 'demo.hosted-sara.example')
    vi.stubEnv('BUILD_COMMIT', sha)
    origin.mockReturnValue('http://127.0.0.1:3121')
    files(record)
    live(sha)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it.each(['PASS', 'NB', 'FAIL'])('only exposes the Vienna version and public status for %s', async performance => {
    files({ ...record, performance })
    expect(await getSettingsReleaseMetadata()).toEqual({
      number: record.number, status: 'aligned', performance, expiresAt: Date.parse(record.observed_at) + 180000,
      environment: 'hot', release: { commit: sha, number: record.number, releasedAt: current.released_at }, stands: record.stands,
      observedAt: record.observed_at, stale: false, problems: [],
    })
  })

  it.each([
    { schema: 'other' }, { build_commit: other }, { released_at: '2026-12-29T13:22:52.000Z' },
    { number: '20261229.132253' }, { observed_at: '2026-12-29T13:21:00Z' },
    { observed_at: '2026-12-29T13:24:01Z' }, { observed_at: 'invalid' },
    { chat_aligned: false, status: 'unknown' }, { stable_core: null }, { performance: 'OK' },
  ])('does not confirm inconsistent evidence %j', async patch => {
    files({ ...record, ...patch })
    expect(await getSettingsReleaseMetadata()).toMatchObject({ status: 'unknown', performance: 'NB' })
  })

  it('expires the observation even when the activation is still current', async () => {
    vi.advanceTimersByTime(120000)
    expect(await getSettingsReleaseMetadata()).toMatchObject({ status: 'unknown', performance: 'NB' })
  })

  it('keeps the last stands of an old receipt with its time', async () => {
    vi.advanceTimersByTime(120000)
    expect(await getSettingsReleaseMetadata()).toMatchObject({ stale: true, observedAt: record.observed_at, stands: record.stands })
  })

  it('names its own Web and Core before the first receipt, and what they run when it differs', async () => {
    files({ schema: 'other' })
    expect(await getSettingsReleaseMetadata()).toMatchObject({ observedAt: null, release: { number: record.number },
      stands: [{ environment: 'hot', part: 'web', commit: sha }, { environment: 'hot', part: 'core', commit: sha }] })
    files(record)
    vi.stubEnv('BUILD_COMMIT', other)
    expect(await getSettingsReleaseMetadata()).toMatchObject({ number: null, stands: [{ part: 'web', commit: other, at: null }, { part: 'background' }] })
  })

  it('shows drift even if the performance result says PASS', async () => {
    files({ ...record, chat_aligned: false, status: 'drift', stable_core: other })
    expect(await getSettingsReleaseMetadata()).toMatchObject({ status: 'drift', performance: 'NB' })
  })

  it('judges the chat by the backend and takes another Web of Stable, or an older background worker, for what it is', async () => {
    vi.stubEnv('SARA_WEB_RELEASE_HOST', 'dev.hosted-sara.example')
    vi.stubEnv('BUILD_COMMIT', other)
    vi.stubEnv('SARA_WEB_BUILD_SLOT', 'demo-' + other)
    readFile.mockImplementation(async (path: string) => path.endsWith('/BUILD_ID') ? 'complete' : path.endsWith('/current.json') ? JSON.stringify(current)
      : JSON.stringify({ ...record, status: 'drift', stable_web: other, stable_web_state: 'different' }))
    expect(await getSettingsReleaseMetadata()).toMatchObject({ number: null, status: 'aligned', performance: 'PASS', problems: [], release: { number: record.number } })
  })

  it('names what is wrong besides the versions', async () => {
    files({ ...record, chat_aligned: false, status: 'drift', stable_web_state: 'unknown', checks: { ...record.checks, sameQueue: false, sameWorker: false, online: false } })
    expect(await getSettingsReleaseMetadata()).toMatchObject({ status: 'drift', problems: ['separate', 'online', 'web'] })
  })

  it('checks both local builds independently of the status file', async () => {
    live(other)
    expect(await getSettingsReleaseMetadata()).toMatchObject({ status: 'drift', number: null })
    live(sha)
    vi.stubEnv('BUILD_COMMIT', other)
    expect(await getSettingsReleaseMetadata()).toMatchObject({ status: 'drift', number: null })
  })

  it('requires the complete active slot on Stable', async () => {
    vi.stubEnv('SARA_WEB_RELEASE_HOST', 'dev.hosted-sara.example')
    vi.stubEnv('SARA_WEB_BUILD_SLOT', 'demo-' + sha)
    origin.mockReturnValue('http://127.0.0.1:3122')
    files(record, '')
    expect(await getSettingsReleaseMetadata()).toMatchObject({ number: null })
    files(record)
    expect(await getSettingsReleaseMetadata()).toMatchObject({ number: record.number, status: 'aligned' })
  })

  it('does not read release files or health outside Demo', async () => {
    vi.stubEnv('SARA_WEB_RELEASE_HOST', 'app.hosted-sara.example')
    expect(await getSettingsReleaseMetadata()).toBeUndefined()
    expect(readFile).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })
})
