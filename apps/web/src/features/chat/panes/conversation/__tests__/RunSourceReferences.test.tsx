import { readFileSync } from 'node:fs'
import path from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatRunDetails } from '@/lib/api/chat-run-details'
import { RunSourceReferences } from '../RunSourceReferences'
import { RunDetails } from '../WorkTimeline'

const id = '00000000-0000-4000-8000-000000000123'
const mail = `email_message:${id}`, file = `asset:${id}`, person = `person:${id}`
const base: ChatRunDetails['sources']['reads'][number] = { broker_run_id: 'broker', capability_id: 'workspace.read', status: 'completed',
  provider: null, resource: null, operation: null, history: 'recorded', source_refs: [mail] }

it.each([
  ['meaning_and_words', false, 'chatSearchMeaningAndWords'],
  ['words', false, 'chatSearchWords'],
  ['words', true, 'chatSearchWordsTimeout'],
  ['unknown', false, 'chatSearchUnknown'],
] as const)('shows the recorded chat search method in German (%s, timeout=%s)', (method, timedOut, key) => {
  const messages = JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/de/chat.json'), 'utf8'))
  const details = { model: { actual_models: [], configured_model_id: null }, tokens: { prompt: null, completion: null },
    run: {}, settings: {}, calls: [], tools: { executed: [], offered: [], withheld: [] },
    sources: { history: 'recorded', reads: [{ ...base, source_refs: [],
      chat_search: { method, semantic_timed_out: timedOut } }] },
    knowledge: { history: 'recorded', reads: [] } } as unknown as ChatRunDetails
  render(<NextIntlClientProvider locale="de" messages={{ chat: messages }}><RunDetails details={details} /></NextIntlClientProvider>)
  expect(screen.getByText(messages.runDetails[key])).toBeVisible()
  expect(document.body.textContent).not.toContain(method)
})

it('shows measured web ranges and snippets without claiming a requested section was read', () => {
  const messages = JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/de/chat.json'), 'utf8'))
  const details = { model: { actual_models: [], configured_model_id: null }, tokens: { prompt: null, completion: null },
    run: {}, settings: {}, calls: [], tools: { executed: [], offered: [], withheld: [] }, sources: { history: 'recorded', reads: [] },
    knowledge: { history: 'recorded', reads: [] }, web_read_history: { reads: [
      { history: 'recorded', mode: 'search', returned_count: 5, url: null, title: null, ranges: [] },
      { history: 'recorded', mode: 'page_read', title: 'RFC 9110', url: 'https://www.rfc-editor.org/rfc/rfc9110.html',
        ranges: [{ start: 1, end: 12000, total: 447588 }] },
      { history: 'recorded', mode: 'page_read', title: 'Unknown range', ranges: [] },
      { history: 'recorded', mode: 'unknown', status: 'failed', title: null, ranges: [] },
      { history: 'access_withheld', mode: 'unknown', title: null, ranges: [] },
    ] } } as unknown as ChatRunDetails
  render(<NextIntlClientProvider locale="de" messages={{ chat: messages }}><RunDetails details={details} /></NextIntlClientProvider>)
  expect(screen.getByText('Geliefert: Zeichen 1–12.000 von 447.588.')).toBeVisible()
  expect(screen.getByText(/Websuche: 5 Treffer-Ausschnitte/)).toBeVisible()
  expect(screen.getByText(messages.runDetails.webReadRangeUnknown)).toBeVisible()
  expect(screen.getByText(messages.runDetails.webReadFailed)).toBeVisible()
  expect(screen.getByText(messages.runDetails.accessWithheld)).toBeVisible()
  expect(document.body.textContent).not.toContain('15.5.5')
})
function show(source: Partial<typeof base> = {}, locale = 'de') {
  const messages = JSON.parse(readFileSync(path.resolve(process.cwd(), `messages/${locale}/chat.json`), 'utf8'))
  return render(<NextIntlClientProvider locale={locale} messages={{ chat: messages }}><RunSourceReferences source={{ ...base, ...source }} /></NextIntlClientProvider>)
}
afterEach(cleanup)
describe('owner source read disclosure', () => {
  it('shows counts by kind, deduplicates and opens the readable exact-ref list with one click', () => {
    show({ source_refs: [mail, mail, file, person], display_sources: [
      { ref: mail, kind: 'email_message', title: 'Rückfrage (Ada, 24.10.2026)' },
      { ref: file, kind: 'asset', title: 'Vertrag.pdf' }, { ref: person, kind: 'person', title: 'Ada Beispiel' },
      { ref: 'asset:unbound', kind: 'asset', title: 'Must not enter the list' },
    ] })
    const summary = screen.getByText('1 Mail-Verweis · 1 Dokument-Verweis · 1 Personen-Verweis')
    const fold = summary.closest('details')!
    expect(fold).not.toHaveAttribute('open')
    expect(screen.getByText('Vertrag.pdf')).not.toBeVisible()
    fireEvent.click(summary)
    expect(fold).toHaveAttribute('open')
    expect(screen.getByText('Vertrag.pdf')).toBeVisible()
    expect(screen.getByText('Rückfrage (Ada, 24.10.2026)')).toBeVisible()
    expect(screen.getByText('Ada Beispiel')).toBeVisible()
    expect(document.body.textContent).not.toContain(id)
    expect(screen.queryByText('Must not enter the list')).not.toBeInTheDocument()
  })
  it('renders German plurals and English count labels from their catalogues', () => {
    const refs = Array.from({ length: 82 }, (_, i) => `email_message:ref-${i}`)
    const view = show({ source_refs: refs })
    expect(screen.getByText('82 Mail-Verweise')).toBeVisible()
    view.unmount()
    show({ source_refs: refs }, 'en')
    expect(screen.getByText('82 mail references')).toBeVisible()
  })
  it('defends against an old raw display title and absent new-server metadata', () => {
    show({ source_refs: [file, person], display_sources: [{ ref: file, kind: 'asset', title: file }] })
    fireEvent.click(screen.getByText('1 Dokument-Verweis · 1 Personen-Verweis'))
    expect(screen.getByText('Dokument')).toBeVisible()
    expect(screen.getByText('Person')).toBeVisible()
    expect(document.body.textContent).not.toContain(id)
  })
  it.each([
    { history: 'unknown', locale: 'de', label: 'Unbekannt' },
    { history: 'access_withheld', locale: 'de', label: 'Zugriff eingeschränkt' },
    { history: 'unknown', locale: 'en', label: 'Unknown' },
    { history: 'access_withheld', locale: 'en', label: 'Access restricted' },
  ])('does not invent zero or disclose labels for $history in $locale', ({ history, locale, label }) => {
    show({ history, source_refs: history === 'unknown' ? null : [mail], display_sources: [{ ref: mail, kind: 'email_message', title: 'Private title' }] }, locale)
    expect(screen.queryByText(/Mail-Verweis/)).not.toBeInTheDocument()
    expect(screen.queryByText('Private title')).not.toBeInTheDocument()
    expect(screen.getByText(label)).toBeVisible()
  })
  it('distinguishes a recorded empty list from unknown history', () => {
    show({ source_refs: [] })
    expect(screen.getByText('Keine Quellenverweise aufgezeichnet.')).toBeVisible()
    expect(screen.queryByText('Unbekannt')).not.toBeInTheDocument()
  })
})


it('keeps raw refs out of the actual owner RunDetails even after opening its source list', () => {
  const messages = JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/de/chat.json'), 'utf8'))
  const details = { model: { actual_models: [], configured_model_id: null }, tokens: { prompt: null, completion: null },
    run: {}, settings: {}, calls: [], tools: { executed: [], offered: [], withheld: [] },
    sources: { history: 'recorded', reads: [{ ...base, display_sources: [{ ref: mail, kind: 'email_message', title: 'Gespeicherter Betreff' }] }] },
    knowledge: { history: 'recorded', reads: [] } } as unknown as ChatRunDetails
  render(<NextIntlClientProvider locale="de" messages={{ chat: messages }}><RunDetails details={details} /></NextIntlClientProvider>)
  expect(screen.getByText('workspace.read: completed; Verlauf: Aufgezeichnet')).toBeVisible()
  fireEvent.click(screen.getByText('1 Mail-Verweis'))
  expect(screen.getByText('Gespeicherter Betreff')).toBeVisible()
  expect(document.body.textContent).not.toContain(mail)
})


it('shows explicit current unavailability instead of an unexplained neutral name', () => {
  show({ display_sources: [{ ref: mail, kind: 'email_message', title: 'Mail', availability: 'unavailable' }] })
  fireEvent.click(screen.getByText('1 Mail-Verweis'))
  expect(screen.getByText('Mail: nicht verfügbar oder kein Zugriff')).toBeVisible()
  expect(document.body.textContent).not.toContain(mail)
})


it('explains a freshly confirmed lack of title metadata without pretending access was denied', () => {
  show({ display_sources: [{ ref: mail, kind: 'email_message', title: 'Mail', availability: 'untitled' }] })
  fireEvent.click(screen.getByText('1 Mail-Verweis'))
  expect(screen.getByText('Mail: keine Titelmetadaten gespeichert')).toBeVisible()
  expect(screen.queryByText(/kein Zugriff/)).not.toBeInTheDocument()
})
it('localizes unavailable chrome while preserving source-literal titles', () => {
  show({ source_refs: [person], display_sources: [{ ref: person, kind: 'person', title: 'Person', availability: 'unavailable' }] }, 'en')
  fireEvent.click(screen.getByText('1 person reference'))
  expect(screen.getByText('Person: unavailable or access restricted')).toBeVisible()
})


it('adds one coverage safety line only in Details without changing the delivered answer', () => {
  const messages = JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/de/chat.json'), 'utf8'))
  const details = { read_coverage_warning: true, model: { actual_models: [], configured_model_id: null }, tokens: { prompt: null, completion: null },
    run: {}, settings: {}, calls: [], tools: { executed: [], offered: [], withheld: [] }, sources: { history: 'recorded', reads: [] },
    knowledge: { history: 'recorded', reads: [] } } as unknown as ChatRunDetails
  render(<NextIntlClientProvider locale="de" messages={{ chat: messages }}><p data-testid="delivered">Original answer stays verbatim.</p><RunDetails details={details} /></NextIntlClientProvider>)
  expect(screen.getByTestId('delivered')).toHaveTextContent('Original answer stays verbatim.')
  expect(screen.getByText(messages.runDetails.unprovenAbsence)).toBeVisible()
  expect(document.querySelector('[data-sara-run-details]')?.textContent).toContain('Fehlen nicht belegt')
})
