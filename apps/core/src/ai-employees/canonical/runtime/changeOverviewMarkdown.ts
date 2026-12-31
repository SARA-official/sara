import type { KnowledgeQuote } from './knowledgeQuotes'
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { type ChangeOverview, dayName, dayRest, dayTable, earlierNote, kindName, overviewScope, releaseHistory, unlisted, unnotedRelease } from './changeOverview'
import { knowledgeSourceRefs, knowledgeTime } from './knowledgePresentation'
import { LINE_BREAK, searchContent, visibleTitle } from './searchContent'

type Row = Record<string, unknown>
type Replaced = { ref: string; observed_at: string; value?: string; successor?: string; qualification?: string }
const minute = (value: string) => knowledgeTime(value).slice(0, 16)

/** "Atomic unit 1 to Atomic unit 28" where the handles count up without a gap, otherwise each one. */
function signRange(signs: string[]): string {
  const parts = signs.map(sign => /^(.*\D)(\d+)$/.exec(sign))
  return signs.length > 2 && parts.every((part, at) => part && part[1] === parts[0]![1] && Number(part[2]) === Number(parts[0]![2]) + at)
    ? signs[0] + ' to ' + signs.at(-1) : signs.join(', ')
}

export function changeOverviewMarkdown(page: Row, cite?: CitationHeading, quote?: KnowledgeQuote): string | undefined {
  const { read_adapter_meta: meta, records } = page
  if (!object(meta) || !object(meta.change_overview) || !Array.isArray(records)) return
  const overview = meta.change_overview as unknown as ChangeOverview
  const refs = knowledgeSourceRefs(page)
  const rows = (records as Row[]).map((row, index) => ({ row, number: cite?.(String(row.title), refs?.[index]) ?? '' }))
  const text = (value: unknown) => searchContent(String(value))
  const qualification = (old: Replaced) => old.qualification ? ' · ' + text(old.qualification).replaceAll('_', ' ') : ''
  const older = (row: Row) => (Array.isArray(row.replaced) ? row.replaced as Replaced[] : []).map(old =>
    '  - historical, replaced by this entry: ' + (cite?.handle?.(old.ref) ?? 'an entry') + ', noted ' + minute(old.observed_at) + qualification(old) + ' · ' + text(old.value))
  // The note of a release names it by its short number, as the line about a running release does.
  const releaseText = (value: unknown) => visibleTitle(String(value))
  // A newer version of an older entry makes its subject no news of today. When it was first noted leads.
  const noted = (row: Row) => {
    const own = minute(String(row.observed_at))
    const first = (Array.isArray(row.replaced) ? row.replaced as Replaced[] : []).map(old => minute(old.observed_at)).sort()[0]
    return first && first.slice(0, 10) < own.slice(0, 10) ? 'first noted ' + first + ', this version ' + own.slice(11) : 'noted ' + own.slice(11)
  }
  const line = ({ row, number }: typeof rows[number]) => [
    '- ' + number + noted(row) + ' · ' + kindName(String(row.kind)) +
      (row.author === 'owner' ? ' attributed to the owner' : '') + (row.expired ? ', outside its stated validity' : '') +
      (row.qualification ? ', ' + text(row.qualification).replaceAll('_', ' ') : '') + ' · ' + text(row.value),
    ...older(row),
  ].join('\n')
  const release = rows.find(({ row }) => row.ref === overview.release)
  // Rendered in reading order, because handles count up as they are printed.
  let running: string | undefined
  if (release) {
    const heading = '### ' + release.number + 'Release note dated ' + knowledgeTime(String(release.row.observed_at), true) +
      (release.row.expired ? ', outside its stated validity' : overview.unnoted ? ', not about the running release' : ', current release note in the visible chain')
    const body = releaseText(release.row.value).split(LINE_BREAK).map(part => '> ' + part).join('\n')
    quote?.(release.row, release.number, heading, body)
    const { history, folded } = releaseHistory(Array.isArray(release.row.replaced) ? release.row.replaced as Replaced[] : [], String(release.row.ref))
    const times = new Map(history.map(old => [old.ref, old.observed_at]))
    times.set(String(release.row.ref), String(release.row.observed_at))
    const handles = new Map(history.map(old => [old.ref, cite?.handle?.(old.ref)]))
    handles.set(String(release.row.ref), release.number.trim())
    const signs = folded.map(old => handles.get(old.ref)).filter(sign => sign !== undefined)
    const chronology = history.filter(old => !folded.includes(old)).map(old => {
      const next = old.successor && times.get(old.successor)
      const label = old.successor === release.row.ref ? 'historical, replaced by this entry' : 'historical release note'
      const target = old.successor && handles.get(old.successor)
      return '- ' + label + ': ' + (handles.get(old.ref) ?? 'an entry') + ', noted ' + knowledgeTime(old.observed_at, true) +
        ' · direct successor ' + (next ? 'noted ' + knowledgeTime(next, true) + (target ? ' (' + target + ')' : '') : 'unverified') +
        qualification(old) + (old.value ? ' · ' + releaseText(old.value) : '')
    })
    const before = folded.length > 0 && '- ' + folded.length + (folded.length === 1 ? ' earlier release note' : ' earlier release notes') + ', noted ' + minute(folded[0]!.observed_at) +
      ' to ' + minute(folded.at(-1)!.observed_at) + ', not listed.' + (signs.length ? ' Oldest first: ' + signRange(signs) + '. Each opens by its handle.' : '')
    running = [heading, body, ...before ? [before] : [], ...chronology].join('\n')
  }
  const lines = new Map<string, string[]>()
  for (const entry of rows) if (entry !== release) {
    const day = knowledgeTime(String(entry.row.observed_at)).slice(0, 10)
    lines.set(day, [...lines.get(day) ?? [], line(entry)])
  }
  const listed = overview.days.filter(day => day.shown)
  const counted = overview.days.filter(day => !day.shown)
  const back = listed.at(-1)
  const remainder = counted.length ? ', older days are counted.' : '.'
  const day = back?.day ?? counted.at(-1)?.day
  const scope = () => {
    if (overview.resumed || overview.continued) {
      if (!rows.length) return 'No entries released on this page.'
      return day ? (overview.resumed ? 'Goes on with the lines of ' : 'Lists the first lines of ') + day + '.' : ''
    }
    if (overview.days.some(item => item.unreleased || item.withdrawn)) return 'Withheld and withdrawn entries are counted below.'
    if (!overview.timing?.cut || overview.timing.pending) return 'Only entries visible at read time can be listed.'
    if (overview.incomplete) return 'The counts below refer to the available entries.'
    if (!back) return 'No entry listed for this period.'
    return (unlisted(back) === 0 ? 'Every entry back to ' + back.day + ' is a line' : 'The newest entries of ' + back.day + ' are lines') + remainder
  }
  // How to read the page is said once a turn.
  const once = (note: string) => {
    if (cite?.stated?.has(note)) return ''
    cite?.stated?.add(note)
    return note
  }
  return [
    '## What is new in development, ' + minute(overview.window.from) + ' to ' + minute(overview.window.to) + ' Vienna',
    overviewScope(overview), scope(),
    once('A numbered line can be cited for exactly what it says. An ellipsis marks missing text. For missing details or a required original check, use domain knowledge, read_mode detail and its number as record_ref, for example record_ref "[7]". ' +
      'An entry that was replaced stands under the one that replaced it and opens by its handle, for example record_ref "Atomic unit 1".'),
    once('Times say when an entry was noted. With an earlier first noted it is a newer version of an old entry: its subject is from that day, and it is news only where this version says something new. What an entry describes can be earlier, and its measurements hold for that moment and release only. ' +
      'A decision was valid when it was made. A reported issue is not proof of an open defect, a reported fix not proof that it is live.'),
    // Without one the page says nothing: that none was found does not mean that none is in force.
    unnotedRelease(overview), running,
    release && once('Successor links describe notes. Check the dated releases within each note for intervening versions before identifying an immediate predecessor. A note alone does not verify deployment.'),
    release && !release.row.expired && !overview.unnoted && once('The entry above is current within the visible chain of release notes, even when it is short. Replaced entries under it are history, not current evidence.'),
    ...listed.map(day => ['### ' + dayName(day.day), ...lines.get(day.day) ?? [], dayRest(day) && 'Not listed: ' + dayRest(day) + '.']
      .filter(Boolean).join('\n')),
    counted.length > 0 && (listed.length && !overview.incomplete ? '### Older days, by number' : '### Days, by number') + '\n' + dayTable(counted),
    overview.continued ? 'More lines' + (day ? ' of ' + day : '') + ' with page next.' : '',
    listed.length + counted.length > 0 && once('To list one day, use the same read with only that day as date_range. ' +
      'read_mode changes with that day also lists its work log (attempts, failed regression checks, disturbances).'),
    earlierNote(overview),
  ].filter(Boolean).join('\n\n')
}
