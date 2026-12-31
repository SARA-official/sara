import { lstat, readFile, readdir } from 'node:fs/promises'
import type { UiLocale } from '@sara/contracts'
import type { PipelineFinding } from '../services/NotificationService'

const STATUS_FILE = '/root/ops/early-warning/status.json'
const COORDINATION_STATUS_FILE = '/srv/sara/.coordination/state/card-discipline/state.json'
const FINDING_CODE = 'early_warning'
const SOURCE_KEY = 'early-warning:source'
const NON_BACKUP_MAX_AGE_HOURS = 26
const BACKUP_ROOTS = Object.freeze({
  app: '/srv/sara/backups/infra/db-nightly',
  demo: '/srv/sara/backups/infra/demo-db-nightly',
  controlling: '/root/.sara-controlling/backups',
})

type CheckDefinition = {
  id: string
  key: string
  name: string
  unit: 'percent' | 'GB' | 'hours'
  direction: 'above' | 'below'
}

const CHECKS: CheckDefinition[] = [
  { id: 'swap_used_percent', key: 'early-warning:swap', name: 'Auslagerungsspeicher', unit: 'percent', direction: 'above' },
  { id: 'disk_free_gb', key: 'early-warning:disk', name: 'Freier Speicherplatz', unit: 'GB', direction: 'below' },
  { id: 'redis_used_percent_sara-redis', key: 'early-warning:redis-main', name: 'Zwischenspeicher der Anwendung', unit: 'percent', direction: 'above' },
  { id: 'redis_used_percent_sara-demo-redis-1', key: 'early-warning:redis-demo', name: 'Zwischenspeicher der Demo', unit: 'percent', direction: 'above' },
  { id: 'backup_age_app_db', key: 'early-warning:backup-app', name: 'Sicherung der Anwendung', unit: 'hours', direction: 'above' },
  { id: 'backup_age_demo_db', key: 'early-warning:backup-demo', name: 'Sicherung der Demo', unit: 'hours', direction: 'above' },
  { id: 'backup_age_controlling', key: 'early-warning:backup-control', name: 'Sicherung der Steuerungsdaten', unit: 'hours', direction: 'above' },
]

type ReadResult = {
  findings: PipelineFinding[]
  measuredKeys: string[]
  complete: boolean
}

type BackupRoots = { app: string; demo: string; controlling: string }
type BackupSourceResult = { available: true; mtimeMs: number | null } | { available: false }

function sourceFailure(): PipelineFinding {
  return {
    code: FINDING_CODE,
    key: SOURCE_KEY,
    title: 'Frühwarnungen konnten nicht vollständig geprüft werden',
    body: 'Die Messwerte der Systemüberwachung sind derzeit nicht vollständig lesbar. Bestehende Warnungen bleiben offen, bis wieder verlässliche Werte vorliegen.',
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validCheck(value: unknown, expectedUnit: CheckDefinition['unit']): value is Record<string, unknown> & {
  state: 'ok' | 'alert' | 'unmeasured'
  value: number
  threshold: number
  unit: CheckDefinition['unit']
  checked_at: string
} {
  if (!record(value)) return false
  return (value.state === 'ok' || value.state === 'alert' || value.state === 'unmeasured') &&
    typeof value.value === 'number' && Number.isFinite(value.value) &&
    typeof value.threshold === 'number' && Number.isFinite(value.threshold) &&
    value.unit === expectedUnit &&
    typeof value.checked_at === 'string' && Number.isFinite(Date.parse(value.checked_at))
}

function displayNumber(value: number): string {
  return new Intl.NumberFormat('de-AT', { maximumFractionDigits: 1 }).format(value)
}

function displayValue(value: number, unit: CheckDefinition['unit']): string {
  const formatted = new Intl.NumberFormat('de-AT', { maximumFractionDigits: 1 }).format(value)
  if (unit === 'percent') return `${formatted} Prozent`
  if (unit === 'GB') return `${formatted} Gigabyte`
  return `${formatted} Stunden`
}

function warning(
  definition: CheckDefinition,
  value: number,
  threshold: number,
  missingBackup = false,
): PipelineFinding {
  let body: string
  let title = `${definition.name}: Handlungsbedarf`
  if (definition.id === 'disk_free_gb') {
    // This is the host disk of the server, never the workspace/DAM storage of a tenant. The text
    // says so explicitly because a bare "99 Gigabyte" was read as "99 percent of my storage".
    title = 'Server-Festplatte: wenig freier Platz'
    body = `Auf der Server-Festplatte sind noch ${displayNumber(value)} GB frei (Ziel: mindestens ${displayNumber(threshold)} GB). Das betrifft nicht deinen Speicher im Workspace.`
  } else if (definition.id.startsWith('backup_age_')) {
    body = missingBackup
      ? `Für die ${definition.name} wurde keine passende Sicherung gefunden.`
      : `Die ${definition.name} ist ${displayValue(value, definition.unit)} alt; zulässig sind höchstens ${displayValue(threshold, definition.unit)}.`
  } else if (definition.direction === 'above') {
    body = `${definition.name}: ${displayValue(value, definition.unit)}; die zulässige Grenze liegt bei ${displayValue(threshold, definition.unit)}.`
  } else {
    body = `${definition.name}: noch ${displayValue(value, definition.unit)} verfügbar; mindestens ${displayValue(threshold, definition.unit)} werden benötigt.`
  }
  return {
    code: FINDING_CODE,
    key: definition.key,
    title,
    body,
  }
}

function isMissing(error: unknown): boolean {
  return record(error) && error.code === 'ENOENT'
}

async function regularNonemptyFile(path: string): Promise<{ mtimeMs: number; size: number } | null> {
  try {
    const file = await lstat(path)
    return file.isFile() && file.size > 0 ? { mtimeMs: file.mtimeMs, size: file.size } : null
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

async function readCompletedDatabaseBackup(root: string): Promise<BackupSourceResult> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return { available: false }
  }
  const candidates: number[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d{8}T\d{6}Z$/.test(entry.name)) continue
    const directory = `${root}/${entry.name}`
    let manifestText: string
    try {
      manifestText = await readFile(`${directory}/manifest.json`, 'utf8')
    } catch (error) {
      if (isMissing(error)) continue
      return { available: false }
    }
    let manifest: unknown
    try {
      manifest = JSON.parse(manifestText) as unknown
    } catch {
      continue
    }
    if (!record(manifest) || manifest.artifact !== 'postgres.dump' ||
        typeof manifest.bytes !== 'number' || !Number.isSafeInteger(manifest.bytes) || manifest.bytes <= 0 ||
        typeof manifest.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
      continue
    }
    let dump
    try {
      dump = await regularNonemptyFile(`${directory}/postgres.dump`)
    } catch {
      return { available: false }
    }
    if (!dump || dump.size !== manifest.bytes) continue
    candidates.push(dump.mtimeMs)
  }
  if (!candidates.length) return { available: true, mtimeMs: null }
  return { available: true, mtimeMs: Math.max(...candidates) }
}

async function readControllingBackup(root: string): Promise<BackupSourceResult> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return { available: false }
  }
  const candidates: number[] = []
  for (const entry of entries) {
    const path = `${root}/${entry.name}`
    if (!entry.isDirectory() || !/^\d{8}T\d{12}Z$/.test(entry.name)) continue
    let verificationFile
    try {
      verificationFile = await regularNonemptyFile(`${path}/verify.ok`)
    } catch {
      return { available: false }
    }
    if (!verificationFile) continue
    let verificationText: string
    try {
      verificationText = await readFile(`${path}/verify.ok`, 'utf8')
    } catch (error) {
      if (isMissing(error)) continue
      return { available: false }
    }
    let verification: unknown
    try {
      verification = JSON.parse(verificationText) as unknown
    } catch {
      continue
    }
    if (!record(verification) || verification.schema !== 'sara.backup-verify.v1' || verification.ok !== true) continue
    let ledger
    try {
      ledger = await regularNonemptyFile(`${path}/ledger.sqlite3`)
    } catch {
      return { available: false }
    }
    if (ledger) candidates.push(verificationFile.mtimeMs)
  }
  if (!candidates.length) return { available: true, mtimeMs: null }
  return { available: true, mtimeMs: Math.max(...candidates) }
}

async function backupMtime(
  id: CheckDefinition['id'],
  roots: BackupRoots,
): Promise<BackupSourceResult> {
  if (id === 'backup_age_app_db') return readCompletedDatabaseBackup(roots.app)
  if (id === 'backup_age_demo_db') return readCompletedDatabaseBackup(roots.demo)
  return readControllingBackup(roots.controlling)
}

function validBackupThreshold(value: unknown): value is Record<string, unknown> & {
  threshold: number
  unit: 'hours'
} {
  return record(value) && typeof value.threshold === 'number' && Number.isFinite(value.threshold) &&
    value.unit === 'hours'
}

async function readHostEarlyWarningFindings(
  options: { filePath?: string; now?: Date; backupRoots?: BackupRoots } = {}
): Promise<ReadResult> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(options.filePath ?? STATUS_FILE, 'utf8')) as unknown
  } catch {
    return { findings: [sourceFailure()], measuredKeys: [], complete: false }
  }

  if (!record(parsed) || !record(parsed.checks)) {
    return { findings: [sourceFailure()], measuredKeys: [], complete: false }
  }

  const findings: PipelineFinding[] = []
  const measuredKeys: string[] = []
  let complete = true
  const nowMs = (options.now ?? new Date()).getTime()
  if (!Number.isFinite(nowMs)) return { findings: [sourceFailure()], measuredKeys: [], complete: false }
  const backupRoots = options.backupRoots ?? BACKUP_ROOTS
  for (const definition of CHECKS) {
    const check = parsed.checks[definition.id]
    if (definition.id.startsWith('backup_age_')) {
      if (!validBackupThreshold(check)) {
        complete = false
        continue
      }
      let actual: BackupSourceResult
      try {
        actual = await backupMtime(definition.id, backupRoots)
      } catch {
        actual = { available: false }
      }
      if (!actual.available || (actual.mtimeMs !== null && actual.mtimeMs > nowMs)) {
        complete = false
        continue
      }
      measuredKeys.push(definition.key)
      if (actual.mtimeMs === null) {
        findings.push(warning(definition, 0, check.threshold, true))
        continue
      }
      const actualAgeHours = (nowMs - actual.mtimeMs) / 3_600_000
      if (actualAgeHours > check.threshold)
        findings.push(warning(definition, actualAgeHours, check.threshold))
      continue
    }
    if (!validCheck(check, definition.unit) || check.state === 'unmeasured') {
      complete = false
      continue
    }
    const checkedAtMs = Date.parse(check.checked_at)
    // A future timestamp or an old non-backup probe cannot prove either a fresh state or recovery.
    if (checkedAtMs > nowMs) {
      complete = false
      continue
    }
    const ageHours = (nowMs - checkedAtMs) / 3_600_000
    if (ageHours > NON_BACKUP_MAX_AGE_HOURS) {
      complete = false
      continue
    }
    measuredKeys.push(definition.key)
    if (check.state === 'alert') {
      findings.push(warning(definition, check.value, check.threshold))
    }
  }

  if (!complete) findings.push(sourceFailure())
  else measuredKeys.push(SOURCE_KEY)
  return { findings, measuredKeys, complete }
}

const coordinationFindingLabels = new Map<string, readonly [string, string]>([
  ['held', ['Gehaltener Schritt', 'Held step']],
  ['stock', ['Keine baubereite Arbeit für untätige Lanes', 'Idle lanes without build-ready work']],
  ['draft', ['Unveröffentlichter Entwurf', 'Unpublished draft']],
  ['question', ['Unbeantwortete Rückfrage', 'Unanswered request']],
  ['ready', ['READY wartet auf Integration', 'READY awaiting integration']],
  ['integration', ['Integration wartet', 'Integration waiting']],
  ['stabil', ['Demo-Stabil weicht von Demo-Hot ab', 'Demo-Stabil differs from Demo-Hot']],
  ['wake-off', ['Nicht zugestellte Notiz', 'Undelivered note']],
  ['wake-test', ['TEST-Weckruf unbestätigt', 'Unconfirmed TEST wake']],
])
const coordinationKey = /^coordination-state-age:z\d+$/
const coordinationTime = (locale: 'de-AT' | 'en-GB', timeZone = 'Europe/Vienna') => new Intl.DateTimeFormat(locale, {
  dateStyle: 'medium', timeStyle: 'short', timeZone,
})
const coordinationTimeDe = coordinationTime('de-AT')
const coordinationTimeEn = coordinationTime('en-GB')
const summaryLabels = {
  de: { title: 'Sammelmeldung für Betriebsvorfälle', since: 'Seit', references: 'Zusagen' },
  en: { title: 'Coordination incident summary', since: 'Since', references: 'Commitments' },
}
const wallClockFormat = { de: coordinationTime('de-AT', 'UTC'), en: coordinationTime('en-GB', 'UTC') }
const englishMonths = Array.from({ length: 12 }, (_, month) =>
  wallClockFormat.en.formatToParts(Date.UTC(2000, month, 1)).find(part => part.type === 'month')?.value,
)

function coordinationSummaryCopy(locale: UiLocale, time: string, references: string[], test: boolean) {
  const label = summaryLabels[locale]
  return {
    title: `${test ? 'TEST ' : ''}${label.title} · ${references.length}`,
    body: `${label.since} ${time} Vienna. ${label.references} ${references.join(', ')}.`,
  }
}

function parseSummaryWallClock(text: string, locale: UiLocale): number | null {
  const parts = locale === 'de'
    ? /^(\d{2})\.(\d{2})\.(\d{4}), (\d{2}):(\d{2})$/.exec(text)
    : /^(\d{1,2}) ([^ ,]+) (\d{4}), (\d{2}):(\d{2})$/.exec(text)
  if (!parts) return null
  const [, day, month, year, hour, minute] = parts
  const monthIndex = locale === 'de' ? Number(month) - 1 : englishMonths.indexOf(month)
  if (monthIndex < 0 || monthIndex > 11) return null
  // The format stores Vienna wall-clock fields. Keep them as fields when changing display locale.
  const wallClock = Date.UTC(Number(year), monthIndex, Number(day), Number(hour), Number(minute))
  return wallClockFormat[locale].format(wallClock) === text ? wallClock : null
}

export function localizeStoredCoordinationSummary(title: string, body: string | null, locale: UiLocale) {
  const fields = /^(Seit|Since) (.+) Vienna\. (Zusagen|Commitments) (Z\d+(?:, Z\d+)*)\.$/.exec(body ?? '')
  if (!fields) return null
  const [, since, time, referenceLabel, referenceList] = fields
  const storedLocale = since === 'Seit' ? 'de' : 'en'
  const label = summaryLabels[storedLocale]
  if (referenceLabel !== label.references) return null
  const references = referenceList.split(', ')
  if (new Set(references).size !== references.length) return null
  const test = title.startsWith('TEST ')
  const titlePrefix = (test ? 'TEST ' : '') + label.title
  if (title !== titlePrefix && title !== `${titlePrefix} · ${references.length}`) return null
  const wallClock = parseSummaryWallClock(time, storedLocale)
  if (wallClock === null) return null
  return coordinationSummaryCopy(locale, wallClockFormat[locale].format(wallClock), references, test)
}

function coordinationFinding(row: unknown, observedAt: number): PipelineFinding | null {
  if (!record(row) || typeof row.key !== 'string' || !coordinationKey.test(row.key)
    || typeof row.kind !== 'string' || typeof row.started_at !== 'string' || typeof row.test !== 'boolean') return null
  const startedAt = Date.parse(row.started_at)
  if (!Number.isFinite(startedAt) || startedAt > observedAt) return null
  if (row.kind === 'summary') {
    if (!Array.isArray(row.commitments) || row.commitments.length === 0) return null
    const members = row.commitments.filter((id): id is string => typeof id === 'string' && /^Z\d+$/.test(id))
    if (members.length !== row.commitments.length) return null
    return {
      code: 'coordination_state_age',
      key: row.key,
      severity: 'warning',
      ...coordinationSummaryCopy('de', coordinationTimeDe.format(startedAt), members, row.test),
      translations: { en: coordinationSummaryCopy('en', coordinationTimeEn.format(startedAt), members, row.test) },
    }
  }
  const label = coordinationFindingLabels.get(row.kind)
  if (!label) return null
  const card = typeof row.card === 'string' && /^\d+\.\d+$/.test(row.card) ? row.card : ''
  const step = typeof row.step === 'string' && /^S\d+$/.test(row.step) ? row.step : ''
  const subject = [card, step].filter(Boolean).join(' ')
  const commitment = row.key.split(':')[1].toUpperCase()
  const prefix = row.test ? 'TEST ' : ''
  return {
    code: 'coordination_state_age',
    key: row.key,
    title: prefix + [label[0], subject].filter(Boolean).join(' · '),
    body: `Seit ${coordinationTimeDe.format(startedAt)} Vienna. Zusage ${commitment}.`,
    severity: 'warning',
    translations: {
      en: {
        title: prefix + [label[1], subject].filter(Boolean).join(' · '),
        body: `Since ${coordinationTimeEn.format(startedAt)} Vienna. Commitment ${commitment}.`,
      },
    },
  }
}

async function readCoordinationFindings(now: Date): Promise<ReadResult> {
  const unmeasured = { findings: [], measuredKeys: [], complete: false }
  let state: unknown
  try {
    state = JSON.parse(await readFile(COORDINATION_STATUS_FILE, 'utf8')) as unknown
  } catch {
    return unmeasured
  }
  if (!record(state) || !record(state.self_check) || !record(state.self_check.bell)) return unmeasured
  const { findings: rows, measuredKeys: keys, observed_at } = state.self_check.bell
  const observedAt = typeof observed_at === 'string' ? Date.parse(observed_at) : NaN
  if (!Number.isFinite(observedAt) || observedAt > now.getTime() || !Array.isArray(rows) || !Array.isArray(keys)) {
    return unmeasured
  }
  const measuredKeys = keys.filter((key): key is string => typeof key === 'string' && coordinationKey.test(key))
  const reportedKeys = new Set(measuredKeys)
  const findings = new Map<string, PipelineFinding>()
  const duplicates = new Set<string>()
  let complete = measuredKeys.length === keys.length
  for (const row of rows) {
    const item = coordinationFinding(row, observedAt)
    if (!item || !reportedKeys.has(item.key)) {
      complete = false
      continue
    }
    if (findings.has(item.key) || duplicates.has(item.key)) {
      complete = false
      findings.delete(item.key)
      duplicates.add(item.key)
    } else {
      findings.set(item.key, item)
    }
  }
  // Keep the entire previous coordination set when a snapshot cannot both add and retire keys.
  if (!complete || findings.size > 3) return unmeasured
  return { findings: [...findings.values()], measuredKeys, complete: true }
}

/** Read both host producers into the existing Owner-only pipeline writer. */
export async function readEarlyWarningFindings(
  options: { filePath?: string; now?: Date; backupRoots?: BackupRoots; includeCoordination?: boolean } = {},
): Promise<ReadResult> {
  if (!options.includeCoordination) return readHostEarlyWarningFindings(options)
  const [host, coordination] = await Promise.all([
    readHostEarlyWarningFindings(options),
    readCoordinationFindings(options.now ?? new Date()),
  ])
  return {
    findings: [...host.findings, ...coordination.findings],
    measuredKeys: [...host.measuredKeys, ...coordination.measuredKeys],
    complete: host.complete && coordination.complete,
  }
}
