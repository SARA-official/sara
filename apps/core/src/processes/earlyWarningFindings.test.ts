import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readEarlyWarningFindings } from './earlyWarningFindings'

const directories: string[] = []
const rootsByFile = new Map<string, { app: string; demo: string; controlling: string }>()
const FIXTURE_TIME = new Date('2026-10-26T09:00:00Z')

async function completedDump(root: string, name: string, mtime: Date): Promise<void> {
  const directory = join(root, name)
  await mkdir(directory, { recursive: true })
  const dump = join(directory, 'postgres.dump')
  const data = Buffer.from('small test dump')
  await writeFile(dump, data)
  await utimes(dump, mtime, mtime)
  await writeFile(join(directory, 'manifest.json'), JSON.stringify({
    artifact: 'postgres.dump', bytes: data.length, sha256: 'a'.repeat(64),
  }))
}

async function testBackupRoots(directory: string) {
  const roots = {
    app: join(directory, 'app'), demo: join(directory, 'demo'), controlling: join(directory, 'controlling'),
  }
  await Promise.all(Object.values(roots).map((root) => mkdir(root, { recursive: true })))
  await completedDump(roots.app, '20261026T090000Z', FIXTURE_TIME)
  await completedDump(roots.demo, '20261026T090000Z', FIXTURE_TIME)
  const archive = join(roots.controlling, '20261026T090000123456Z')
  await mkdir(archive)
  await writeFile(join(archive, 'ledger.sqlite3'), 'small fixture ledger')
  const verify = join(archive, 'verify.ok')
  await writeFile(verify, JSON.stringify({ schema: 'sara.backup-verify.v1', ok: true }))
  await utimes(verify, FIXTURE_TIME, FIXTURE_TIME)
  return roots
}

async function statusCopy(checks: Record<string, unknown>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'sara-early-warning-'))
  directories.push(directory)
  const filePath = join(directory, 'status.json')
  rootsByFile.set(filePath, await testBackupRoots(directory))
  await writeFile(filePath, JSON.stringify({ updated_at: '2026-10-26T09:00:00Z', checks }))
  return filePath
}

async function readFindings(filePath: string, now: Date) {
  return readEarlyWarningFindings({ filePath, now, backupRoots: rootsByFile.get(filePath) })
}

function healthyChecks(): Record<string, unknown> {
  const ids = [
    'swap_used_percent',
    'disk_free_gb',
    'redis_used_percent_sara-redis',
    'redis_used_percent_sara-demo-redis-1',
    'backup_age_app_db',
    'backup_age_demo_db',
    'backup_age_controlling',
  ]
  return Object.fromEntries(ids.map((id) => [id, {
    state: 'ok', value: 10, threshold: id.startsWith('backup_age_') ? 26 : 50,
    unit: id === 'disk_free_gb' ? 'GB' : id.startsWith('backup_age_') ? 'hours' : 'percent',
    detail: '/private/raw/path', checked_at: '2026-10-26T09:00:00Z',
  }]))
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('early warning reader', () => {
  const now = new Date('2026-10-26T10:00:00Z')

  it('measures a known healthy check, reports its alert, then measures recovery', async () => {
    const filePath = await statusCopy(healthyChecks())
    const healthy = await readFindings(filePath, now)
    expect(healthy.complete).toBe(true)
    expect(healthy.findings).toEqual([])
    expect(healthy.measuredKeys).toContain('early-warning:swap')

    const alertChecks = healthyChecks()
    alertChecks.swap_used_percent = {
      state: 'alert', value: 61, threshold: 50, unit: 'percent',
      detail: '/private/raw/path', checked_at: '2026-10-26T09:05:00Z',
    }
    await writeFile(filePath, JSON.stringify({ checks: alertChecks }))
    const problem = await readFindings(filePath, now)
    expect(problem.complete).toBe(true)
    expect(problem.findings.map(({ key }) => key)).toContain('early-warning:swap')
    expect(problem.measuredKeys).toContain('early-warning:swap')

    await writeFile(filePath, JSON.stringify({ checks: healthyChecks() }))
    const recovered = await readFindings(filePath, now)
    expect(recovered.complete).toBe(true)
    expect(recovered.findings).toEqual([])
    expect(recovered.measuredKeys).toContain('early-warning:swap')
  })

  it('keeps unknown or unavailable measurements from resolving existing warning keys', async () => {
    const filePath = await statusCopy({ ...healthyChecks(), swap_used_percent: {
      state: 'mystery', value: 1, threshold: 50, unit: 'percent', checked_at: '2026-10-26T09:00:00Z',
    } })
    const unknown = await readFindings(filePath, now)
    expect(unknown.complete).toBe(false)
    expect(unknown.measuredKeys).not.toContain('early-warning:swap')
    expect(unknown.findings).toHaveLength(1)
    expect(unknown.findings[0].key).toBe('early-warning:source')

    await writeFile(filePath, '{broken')
    const malformed = await readEarlyWarningFindings({ filePath, now })
    expect(malformed.complete).toBe(false)
    expect(malformed.measuredKeys).toEqual([])

    const missing = await readEarlyWarningFindings({ filePath: `${filePath}.missing`, now })
    expect(missing.complete).toBe(false)
    expect(missing.measuredKeys).toEqual([])
  })

  it('never includes producer paths or identifiers in owner-facing text', async () => {
    const checks = healthyChecks()
    checks.disk_free_gb = {
      state: 'alert', value: 2, threshold: 100, unit: 'GB',
      detail: '/srv/sara/private-volume', checked_at: '2026-10-26T09:00:00Z',
    }
    const filePath = await statusCopy(checks)
    const result = await readFindings(filePath, now)
    const copy = result.findings.map(({ title, body }) => `${title} ${body}`).join(' ')
    expect(copy).not.toContain('/root')
    expect(copy).not.toContain('disk_free_gb')
    expect(copy).not.toContain('early-warning:disk')
  })

  it('uses fresh completed artifacts rather than stale backup status values across all three sources', async () => {
    const checks = healthyChecks()
    for (const id of ['backup_age_demo_db', 'backup_age_controlling']) {
      checks[id] = {
        state: 'alert', value: 100, threshold: 26, unit: 'hours',
        checked_at: '2026-10-24T06:00:00Z',
      }
    }
    checks.backup_age_app_db = {
      state: 'unmeasured', value: null, threshold: 26, unit: 'hours',
      checked_at: '2026-10-24T06:00:00Z',
    }
    const filePath = await statusCopy(checks)
    const result = await readFindings(filePath, now)
    expect(result.complete).toBe(true)
    expect(result.findings).toEqual([])
    expect(result.measuredKeys).toContain('early-warning:backup-app')
    expect(result.measuredKeys).toContain('early-warning:backup-demo')
    expect(result.measuredKeys).toContain('early-warning:backup-control')
  })

  it('warns for an old completed dump and ignores a newer dump without a completion manifest', async () => {
    const filePath = await statusCopy(healthyChecks())
    const roots = rootsByFile.get(filePath)!
    await rm(join(roots.demo, '20261026T090000Z'), { recursive: true })
    await completedDump(roots.demo, '20261026T070000Z', new Date('2026-10-26T07:00:00Z'))
    const inProgress = join(roots.demo, '20261027T040000Z')
    await mkdir(inProgress)
    await writeFile(join(inProgress, 'postgres.dump'), 'in progress')
    const result = await readFindings(filePath, new Date('2026-10-27T10:00:00Z'))
    expect(result.complete).toBe(true)
    expect(result.findings.map((item) => item.key)).toEqual(['early-warning:backup-demo'])
    expect(result.findings[0]?.body).toContain('27 Stunden alt')
  })

  it('does not treat an in-progress-only source as healthy and withholds keys for unavailable roots', async () => {
    const filePath = await statusCopy(healthyChecks())
    const roots = rootsByFile.get(filePath)!
    await rm(join(roots.demo, '20261026T090000Z'), { recursive: true })
    const inProgress = join(roots.demo, '20261027T040000Z')
    await mkdir(inProgress)
    await writeFile(join(inProgress, 'postgres.dump'), 'in progress')
    let result = await readFindings(filePath, now)
    expect(result.complete).toBe(true)
    expect(result.measuredKeys).toContain('early-warning:backup-demo')
    expect(result.findings.map((item) => item.key)).toEqual(['early-warning:backup-demo'])
    expect(result.findings[0]?.body).toContain('keine passende Sicherung')

    rootsByFile.set(filePath, { ...roots, app: join(roots.app, 'missing') })
    result = await readFindings(filePath, now)
    expect(result.complete).toBe(false)
    expect(result.measuredKeys).not.toContain('early-warning:backup-app')
    expect(result.findings.some((item) => item.key === 'early-warning:backup-app')).toBe(false)
    expect(result.findings.some((item) => item.key === 'early-warning:source')).toBe(true)

    rootsByFile.set(filePath, roots)
    await completedDump(roots.app, '20261027T110000Z', new Date('2026-10-27T11:00:00Z'))
    result = await readFindings(filePath, now)
    expect(result.complete).toBe(false)
    expect(result.measuredKeys).not.toContain('early-warning:backup-app')
    expect(result.findings.some((item) => item.key === 'early-warning:source')).toBe(true)
  })

  it('uses only verified legacy control data; a fresh Git bundle cannot hide old or missing verified data', async () => {
    const filePath = await statusCopy(healthyChecks())
    const roots = rootsByFile.get(filePath)!
    const archive = join(roots.controlling, '20261026T090000123456Z')
    const ledger = join(archive, 'ledger.sqlite3')
    const oldLedgerTime = new Date('2026-10-25T07:00:00Z')
    await utimes(ledger, oldLedgerTime, oldLedgerTime)
    const verify = join(archive, 'verify.ok')
    const freshVerifyTime = new Date('2026-10-26T09:55:00Z')
    await utimes(verify, freshVerifyTime, freshVerifyTime)
    let result = await readFindings(filePath, now)
    expect(result.complete).toBe(true)
    expect(result.findings).toEqual([])
    expect(result.measuredKeys).toContain('early-warning:backup-control')

    const gitBundle = join(roots.controlling, 'controlling-center-data-20261027.bundle')
    await writeFile(gitBundle, 'Git bundle containing repository history only')
    await utimes(gitBundle, freshVerifyTime, freshVerifyTime)
    await utimes(verify, oldLedgerTime, oldLedgerTime)
    result = await readFindings(filePath, now)
    expect(result.complete).toBe(true)
    expect(result.findings.map((item) => item.key)).toEqual(['early-warning:backup-control'])
    expect(result.findings[0]?.body).toContain('27 Stunden alt')
    expect(result.measuredKeys).toContain('early-warning:backup-control')

    await rm(archive, { recursive: true })
    result = await readFindings(filePath, now)
    expect(result.complete).toBe(true)
    expect(result.measuredKeys).toContain('early-warning:backup-control')
    expect(result.findings.map((item) => item.key)).toEqual(['early-warning:backup-control'])
    expect(result.findings[0]?.body).toContain('keine passende Sicherung')
  })

  it('does not warn for a fresh backup that is below threshold', async () => {
    const checks = healthyChecks()
    checks.backup_age_demo_db = {
      state: 'ok', value: 2, threshold: 26, unit: 'hours',
      checked_at: '2026-10-26T10:00:00Z',
    }
    const filePath = await statusCopy(checks)
    const result = await readFindings(filePath, now)
    expect(result.complete).toBe(true)
    expect(result.findings).toEqual([])
    expect(result.measuredKeys).toContain('early-warning:backup-demo')
  })

  it('keeps old non-backup probes unmeasured and rejects future timestamps', async () => {
    const checks = {
      ...healthyChecks(),
      swap_used_percent: {
        state: 'ok', value: 1, threshold: 50, unit: 'percent', checked_at: '2026-10-25T07:59:00Z',
      },
      disk_free_gb: {
        state: 'ok', value: 200, threshold: 100, unit: 'GB', checked_at: '2026-10-26T10:01:00Z',
      },
    }
    const filePath = await statusCopy(checks)
    const result = await readEarlyWarningFindings({ filePath, now })
    expect(result.complete).toBe(false)
    expect(result.measuredKeys).not.toContain('early-warning:swap')
    expect(result.measuredKeys).not.toContain('early-warning:disk')
    expect(result.findings.some((item) => item.key === 'early-warning:source')).toBe(true)
  })
})
