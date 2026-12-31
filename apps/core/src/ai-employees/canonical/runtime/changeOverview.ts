// "What is new" about SARA herself on one page: the release in force, one line per entry of the newest
// days and the numbers of every other day. Nothing in the window is left out without a number and a way to it.
import { changeWindowNote, type ChangeTiming } from '../../../services/read-adapters/changeWindow'
import type { NewsCount } from '../../../db/operations/developmentNews'
import { WORK_LOG_KINDS } from '../../../db/operations/developmentNews'
import { knowledgeTime } from './knowledgePresentation'

export type OverviewDay = {
  day: string
  /** Entries listed as a line on this page. */
  shown: number
  counts: { kind: string; count: number }[]
  workLog: { kind: string; count: number }[]
  replaced: number
  /** Of the replaced ones, those quoted on this page under the entry that holds. */
  quoted: number
  withdrawn: number
  /** Listed by number only, because the source check did not release them. */
  unreleased: number
}
export type ChangeOverview = {
  window: { from: string; to: string }
  timing: ChangeTiming
  changed: boolean
  /** When the visible set changes, earlier withheld counts no longer belong in the new day totals. */
  previouslyWithheld?: number
  deliveryKey?: string
  deliveryUnknown?: boolean
  /** Lost access or qualifications beyond the per-day counts, including historical links. */
  incomplete: boolean
  days: OverviewDay[]
  earlier: { count: number; from: string; to: string } | null
  release: string | null
  /** Demo-Hot runs a release that the newest release note is not about. */
  unnoted?: { commit: string; since: string }
  /** The lines go on where the page before ended. */
  resumed: boolean
  /** Further lines of the same day follow on the next page. */
  continued: boolean
}

const names: Record<string, [string, string]> = {
  rolenote: ['note', 'notes'], note: ['observation', 'observations'], decision: ['decision', 'decisions'],
  correction: ['correction', 'corrections'], research: ['research result', 'research results'],
  issue: ['reported issue', 'reported issues'], fix: ['reported fix', 'reported fixes'],
  acceptance: ['acceptance check', 'acceptance checks'], attempt: ['attempt', 'attempts'],
  regression: ['failed regression check', 'failed regression checks'], stoerung: ['disturbance', 'disturbances'],
}
export const kindName = (kind: string, count = 1) => names[kind]?.[count === 1 ? 0 : 1] ?? kind.replaceAll('_', ' ')

export function overviewDays(counts: readonly NewsCount[], shown: ReadonlyMap<string, number>, unreleased: ReadonlyMap<string, number>,
  quoted: ReadonlyMap<string, number>): OverviewDay[] {
  const days = new Map<string, OverviewDay>()
  for (const { day, kind, state, count } of counts) {
    let row = days.get(day)
    if (!row) days.set(day, row = { day, shown: shown.get(day) ?? 0, counts: [], workLog: [], replaced: 0, withdrawn: 0,
      quoted: quoted.get(day) ?? 0, unreleased: unreleased.get(day) ?? 0 })
    if (state !== 'valid') row[state] += count
    else (WORK_LOG_KINDS.includes(kind) ? row.workLog : row.counts).push({ kind, count })
  }
  return [...days.values()]
}

const total = (rows: readonly { count: number }[]) => rows.reduce((sum, row) => sum + row.count, 0)
const list = (rows: readonly { kind: string; count: number }[]) => rows.map(({ kind, count }) => count + ' ' + kindName(kind, count)).join(', ')
const weekday = new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone: 'UTC' })
/** Entries of the day that have neither a line here nor a reason. */
export const unlisted = (day: OverviewDay) => total(day.counts) - day.shown - day.unreleased

/** What a day holds beside its lines and the replaced entries under them. Lines, quotes and this rest add up to the day. */
export function dayRest(day: OverviewDay): string {
  const entries = total(day.counts), left = unlisted(day), replaced = day.replaced - day.quoted
  return [
    left > 0 ? (day.shown ? left + ' more of ' + entries + ' entries' : entries + (entries === 1 ? ' entry' : ' entries')) + ' (' + list(day.counts) + ')' : '',
    day.workLog.length ? 'work log: ' + list(day.workLog) : '',
    replaced ? replaced + ' replaced by a later entry' : '',
    day.withdrawn ? day.withdrawn + ' withdrawn' : '',
    day.unreleased ? day.unreleased + ' not released by the source check' : '',
  ].filter(Boolean).join(' · ')
}

/** Release notes before the current one that keep a line of their own. */
const NOTES_BEFORE = 5
type ReleaseNote = { ref: string; observed_at: string; successor?: string; qualification?: string }
/** The release notes before the current one, oldest first, and those of them that are only counted. A note whose successor
 * is not verified, or that carries a qualification, keeps its line whatever its age. */
export function releaseHistory<T extends ReleaseNote>(notes: readonly T[], release: string): { history: T[]; folded: T[] } {
  const history = [...notes].sort((a, b) => Date.parse(a.observed_at) - Date.parse(b.observed_at)), known = new Set([release, ...history.map(old => old.ref)])
  return { history, folded: history.slice(0, -NOTES_BEFORE).filter(old => old.successor && known.has(old.successor) && !old.qualification) }
}

/** Many days by number only: one row a day, one column a kind that occurs. */
export function dayTable(days: readonly OverviewDay[]): string {
  const kinds = [...new Set(days.flatMap(day => day.counts.map(row => row.kind)))]
    .map(kind => ({ kind, count: total(days.flatMap(day => day.counts.filter(row => row.kind === kind))) }))
    .sort((a, b) => b.count - a.count)
  const columns: [string, (day: OverviewDay) => number][] = [['entries', day => total(day.counts)],
    ...kinds.map(({ kind }): [string, (day: OverviewDay) => number] => [kindName(kind, 2), day => total(day.counts.filter(row => row.kind === kind))]),
    ['work log', day => total(day.workLog)], ['replaced or withdrawn', day => day.replaced + day.withdrawn],
    ['not released by the source check', day => day.unreleased]]
  const used = columns.filter(([, value]) => days.some(value))
  return ['| day | ' + used.map(([name]) => name).join(' | ') + ' |', '|---|' + used.map(() => '---:|').join(''),
    ...days.map(day => '| ' + day.day + ' | ' + used.map(([, value]) => value(day) || '').join(' | ') + ' |')].join('\n')
}
export const dayName = (day: string) => weekday.format(Date.parse(day)) + ', ' + day

export function earlierNote({ earlier }: Pick<ChangeOverview, 'earlier'>) {
  return earlier ? earlier.count + (earlier.count === 1 ? ' entry' : ' entries') + ' about earlier events (' +
    (earlier.from === earlier.to ? earlier.from : earlier.from + ' to ' + earlier.to) +
    ') were stored or corrected in this period. They are not news of this period. Read the days of the events to see them.' : ''
}

export function overviewScope(overview: ChangeOverview) {
  return [changeWindowNote(overview.window, overview.timing),
    overview.changed && 'The visible results changed between pages. Counts refer to this read. For a fresh overview, restart the same read without a cursor.',
    overview.deliveryUnknown && 'Earlier page delivery could not be verified. Only confirmed counts are shown. Coverage is partial.',
    overview.previouslyWithheld && 'Not released on earlier pages: ' + overview.previouslyWithheld + '.',
    overview.incomplete && 'Some evidence was withheld or qualified by source checks. Coverage is partial.',
  ].filter(Boolean).join(' ')
}

/** "Or earlier": a restart begins the count again. */
export const unnotedRelease = ({ unnoted }: Pick<ChangeOverview, 'unnoted'>) => unnoted
  ? 'Release ' + unnoted.commit.slice(0, 10) + ' has been running since ' + knowledgeTime(unnoted.since).slice(0, 16) +
    ' Vienna or earlier. A release note about it is missing, the newest note is about another release.' : ''

/** The numbers as sentences, for a reader that receives items and notes instead of the page. */
export function overviewNotes(overview: ChangeOverview): string[] {
  return [overviewScope(overview), unnotedRelease(overview), ...overview.days.map(day => ({ day: day.day, rest: dayRest(day) })).filter(day => day.rest)
    .map(day => day.day + ', not listed: ' + day.rest + '.'), earlierNote(overview)].filter(Boolean)
}
