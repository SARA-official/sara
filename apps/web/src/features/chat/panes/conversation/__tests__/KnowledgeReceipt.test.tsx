import { readFileSync } from 'node:fs'
import path from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, expect, it } from 'vitest'
import type { ChatRunDetails, KnowledgeReceiptEntry } from '@/lib/api/chat-run-details'
import { KnowledgeReceiptDetails, knowledgeReceiptEntries, savedKnowledgeReceiptCounts } from '../KnowledgeReceipt'

const messages = JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/de/chat.json'), 'utf8'))
const source = { source_message_id: 'message', thread_id: 'thread', source_quote: 'Original test statement' }
const entry = (action: KnowledgeReceiptEntry['action'], unit_id: string | null): KnowledgeReceiptEntry =>
  ({ unit_id, action, activated: action === 'stored' || action === 'confirmed', kind: 'constraint', value: { text: 'Persisted test rule' }, source })
afterEach(cleanup)

it.each(['de', 'en'])('shows record object type and pipeline origins in %s', locale => {
  const catalogue = JSON.parse(readFileSync(path.resolve(process.cwd(), `messages/${locale}/chat.json`), 'utf8'))
  const record = { ...entry('confirmed', 'record'),
    provenance: { source: 'record', object_type: 'task', form: 'summarized', origin: 'chat' },
  } satisfies KnowledgeReceiptEntry
  const { container } = render(<NextIntlClientProvider locale={locale} messages={{ chat: catalogue }}>
    <KnowledgeReceiptDetails entries={[record,
      { ...entry('confirmed', 'mail'), provenance: { source: 'mail', form: 'summarized', origin: 'mail_pipeline' } },
      { ...entry('confirmed', 'document'), provenance: { source: 'document', form: 'summarized', origin: 'document_pipeline' } },
    ]} />
  </NextIntlClientProvider>)
  expect(screen.getByText(locale === 'de' ? /Datensatz · Aufgabe/ : /Record · Task/)).toBeVisible()
  expect(screen.getByText(`${catalogue.knowledgeReceipt.origin}: ${catalogue.knowledgeReceipt.originLabels.mail_pipeline}`)).toBeVisible()
  expect(screen.getByText(`${catalogue.knowledgeReceipt.origin}: ${catalogue.knowledgeReceipt.originLabels.document_pipeline}`)).toBeVisible()
  expect(container.textContent).not.toMatch(/object_type|mail_pipeline|document_pipeline/)
})

it.each(['de', 'en'])('uses a readable %s reason instead of a raw diagnostic', locale => {
  const catalogue = JSON.parse(readFileSync(path.resolve(process.cwd(), `messages/${locale}/chat.json`), 'utf8'))
  const diagnostic = 'CHAT_EXPLICIT_STATEMENT_QUOTE_STATEMENT_FROM_SOURCE_MESSAGE_REQUIRED'
  render(<NextIntlClientProvider locale={locale} messages={{ chat: catalogue }}>
    <KnowledgeReceiptDetails entries={[{ ...entry('rejected', null), value: null, error_code: 'POLICY_DENIED', message: diagnostic }]} />
  </NextIntlClientProvider>)
  expect(screen.getByText(catalogue.knowledgeReceipt.reason.sourceStatementRequired)).toBeVisible()
  expect(screen.queryByText(diagnostic)).toBeNull()
})

it.each(['de', 'en'])('says in %s that the provider for notes is not connected', locale => {
  const catalogue = JSON.parse(readFileSync(path.resolve(process.cwd(), `messages/${locale}/chat.json`), 'utf8'))
  const code = 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING'
  render(<NextIntlClientProvider locale={locale} messages={{ chat: catalogue }}>
    <KnowledgeReceiptDetails entries={[{ ...entry('unconfirmed', null), error_code: code }]} failure={code} />
  </NextIntlClientProvider>)
  expect(catalogue.knowledgeReceipt.passReasons[code]).toBe(catalogue.knowledgeReceipt.reason.providerNotConnected)
  expect(screen.getAllByText(text => text.includes(catalogue.knowledgeReceipt.reason.providerNotConnected))).toHaveLength(2)
})

it('withholds an unknown compact diagnostic and preserves a recorded human explanation', () => {
  render(<NextIntlClientProvider locale="de" messages={{ chat: messages }}>
    <KnowledgeReceiptDetails entries={[
      { ...entry('rejected', null), value: null, error_code: 'UNKNOWN_ERROR', message: 'UNKNOWN_MACHINE_CODE' },
      { ...entry('rejected', null), value: null, error_code: 'OTHER_ERROR', message: 'The quoted statement could not be found.' },
      { ...entry('rejected', null), value: null, error_code: 'OTHER_ERROR', message: 'Forbidden' },
    ]} />
  </NextIntlClientProvider>)
  expect(screen.getByText(messages.knowledgeReceipt.reason.unavailable)).toBeVisible()
  expect(screen.queryByText('UNKNOWN_MACHINE_CODE')).toBeNull()
  expect(screen.getByText('The quoted statement could not be found.')).toBeVisible()
  expect(screen.getByText('Forbidden')).toBeVisible()
})

it('counts unique persisted outcomes rather than retries or answer prose', () => {
  const stored = { ...entry('stored', 'stored'), said_by: 'owner' as const }
  const updated = { ...entry('updated', 'replacement'), said_by: 'sara' as const, activated: true }
  const other = { ...entry('stored', 'other'), said_by: 'source' as const }
  const details = { tools: { executed: [{ entries: [stored, updated, other] },
    { entries: [stored, entry('withdrawn', 'withdrawn'), entry('rejected', null)] }] } } as ChatRunDetails
  const entries = knowledgeReceiptEntries(details)
  expect(savedKnowledgeReceiptCounts(entries)).toEqual({ count: 3, owner: 1, sara: 1, other: 1, unknown: 0 })
  expect(entries).toHaveLength(5)
})

it.each(['de', 'en'])('shows in-turn wording, kind, source and validity once in %s', locale => {
  const catalogue = JSON.parse(readFileSync(path.resolve(process.cwd(), `messages/${locale}/chat.json`), 'utf8'))
  const saved = { ...entry('stored', 'saved-unit'), kind: 'observation', wording: 'TEST precise wording',
    saved_at: '2026-12-01T10:01:00.000Z', valid_from: '2026-12-01T10:00:00.000Z', valid_until: null, said_by: 'sara',
  } satisfies KnowledgeReceiptEntry
  const entries = knowledgeReceiptEntries({ tools: { executed: [{ entries: [saved] }] }, memory_pass: {
    status: 'completed', entries: [{ ...saved, action: 'confirmed' }],
  } } as ChatRunDetails)
  render(<NextIntlClientProvider locale={locale} messages={{ chat: catalogue }}>
    <KnowledgeReceiptDetails entries={entries} />
  </NextIntlClientProvider>)
  expect(entries).toHaveLength(1)
  expect(screen.getByText(saved.wording)).toBeVisible()
  expect(screen.getByText(catalogue.knowledgeReceipt.kind.fact)).toBeVisible()
  expect(screen.getByText(`${catalogue.knowledgeReceipt.source}: ${catalogue.knowledgeReceipt.sourceLabels.sara}`)).toBeVisible()
  expect(screen.getByText(locale === 'de' ? /Gilt ab .*11:00.*bis auf Widerruf/ : /Valid from .*11:00.*until withdrawn/)).toBeVisible()
  expect(screen.getByText(locale === 'de' ? /Gespeichert am .*11:01/ : /Saved at .*11:01/)).toBeVisible()
})

it('names the withdrawn value and explains an unverified write without claiming rollback', () => {
  render(<NextIntlClientProvider locale="de" messages={{ chat: messages }}>
    <KnowledgeReceiptDetails entries={[entry('withdrawn', 'withdrawn'),
      { ...entry('rejected', null), value: null, error_code: 'KNOWLEDGE_WRITE_OUTCOME_UNVERIFIED' }]} />
  </NextIntlClientProvider>)
  expect(screen.getByText('Persisted test rule')).toBeVisible()
  expect(screen.getAllByText('Original test statement').length).toBeGreaterThan(0)
  expect(screen.getByText(messages.knowledgeReceipt.reason.unverified)).toBeVisible()
})

it('finds no effective writes in a rejected-only receipt', () => {
  expect(savedKnowledgeReceiptCounts([entry('rejected', null)])).toEqual({ count: 0, owner: 0, sara: 0, other: 0, unknown: 0 })
})

it('never calls an inactive or unconfirmed outcome remembered', () => {
  const entries: KnowledgeReceiptEntry[] = [
    { ...entry('stored', 'history'), activated: false, message: 'Stored as inactive history.' },
    { ...entry('unconfirmed', null), error_code: 'KNOWLEDGE_WRITE_OUTCOME_UNVERIFIED' },
  ]
  render(<NextIntlClientProvider locale="de" messages={{ chat: messages }}>
    <KnowledgeReceiptDetails entries={entries} />
  </NextIntlClientProvider>)
  expect(savedKnowledgeReceiptCounts(entries).count).toBe(0)
  expect(screen.getByText('Nicht bestätigt')).toBeVisible()
  expect(screen.queryByText('Gemerkt')).toBeNull()
  expect(screen.queryByText('Stored as inactive history.')).toBeNull()
})

it('shows confirmed source, form and pending assignment in German without identifiers', () => {
  const item = { ...entry('confirmed', '11111111-1111-4111-8111-111111111111'),
    kind: 'working_method', value: { type: 'string', value: 'Bei Rechnungsfragen zuerst Moco lesen.' },
    provenance: { source: 'sara', form: 'inferred', origin: 'chat' },
    subject_unresolved: { kind: 'company', name: 'Zoriva GmbH', candidate_count: 0 },
  } satisfies KnowledgeReceiptEntry
  const { container } = render(<NextIntlClientProvider locale="de" messages={{ chat: messages }}>
    <KnowledgeReceiptDetails entries={[item]} />
  </NextIntlClientProvider>)
  expect(screen.getByText(messages.knowledgeReceipt.action.confirmed)).toBeVisible()
  expect(screen.getByText('Arbeitsmethode')).toBeVisible()
  expect(screen.getByText('Quelle: SARA')).toBeVisible()
  expect(screen.getByText('Form: gefolgert')).toBeVisible()
  expect(screen.getByText('Zuordnung offen: Zoriva GmbH')).toBeVisible()
  expect(container.textContent).not.toMatch(/11111111|source_fact|user_turn|schema_id/)
})


it('combines pass and fallback receipts with main actions by unit and action', () => {
  const details = { tools: { executed: [{ entries: [entry('withdrawn', 'old')] }] }, memory_pass: {
    status: 'completed', entries: [{ ...entry('stored', 'new'), scope: 'thread', derivation: 'sara_research' },
      { ...entry('stored', 'new'), scope: 'thread', derivation: 'automatic_extraction' }],
  } } as ChatRunDetails
  const entries = knowledgeReceiptEntries(details)
  expect(entries).toHaveLength(2)
  render(<NextIntlClientProvider locale="de" messages={{ chat: messages }}>
    <KnowledgeReceiptDetails entries={entries} />
  </NextIntlClientProvider>)
  expect(savedKnowledgeReceiptCounts(entries).count).toBe(1)
  expect(screen.getByText('Reichweite: nur dieser Chat')).toBeVisible()
  expect(screen.getByText(`${messages.knowledgeReceipt.origin}: von SARA recherchiert`)).toBeVisible()
})

it('shows the failed-pass explanation in details', () => {
  render(<NextIntlClientProvider locale="de" messages={{ chat: messages }}>
    <KnowledgeReceiptDetails entries={[]} failure="TIMEOUT" />
  </NextIntlClientProvider>)
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.getByText('Nachlauf: nichts gespeichert – Zeitlimit erreicht')).toBeVisible()
})

it.each(['de', 'en'])('keeps the saved count and reports a partial failure truthfully in %s', locale => {
  const catalogue = JSON.parse(readFileSync(path.resolve(process.cwd(), `messages/${locale}/chat.json`), 'utf8'))
  const entries = [{ ...entry('stored', 'saved'), derivation: 'memory_pass' }]
  const { container } = render(<NextIntlClientProvider locale={locale} messages={{ chat: catalogue }}>
    <KnowledgeReceiptDetails entries={entries} failure="INTERNAL" />
  </NextIntlClientProvider>)
  expect(savedKnowledgeReceiptCounts(entries).count).toBe(1)
  expect(container.textContent).not.toContain(locale === 'de' ? 'nichts gespeichert' : 'nothing saved')
  expect(screen.getByText(catalogue.knowledgeReceipt.passFailedWithSavedEntries.replace('{reason}', catalogue.knowledgeReceipt.passReasons.INTERNAL))).toBeVisible()
})


it.each(['de', 'en'])('counts a verified no-effect confirmation once and preserves its partial-failure receipt in %s', locale => {
  const catalogue = JSON.parse(readFileSync(path.resolve(process.cwd(), `messages/${locale}/chat.json`), 'utf8'))
  // Public run-details contract: unchanged/executed_no_effect with native activation proof
  // arrives as confirmed/activated=true, never as a newly stored unit.
  const confirmed = { ...entry('confirmed', 'existing-unit'), kind: 'fact' }
  const entries = knowledgeReceiptEntries({ tools: { executed: [] }, memory_pass: {
    status: 'failed', entries: [confirmed, { ...confirmed }],
  } } as unknown as ChatRunDetails)
  const { container } = render(<NextIntlClientProvider locale={locale} messages={{ chat: catalogue }}>
    <KnowledgeReceiptDetails entries={entries} failure="INTERNAL" />
  </NextIntlClientProvider>)
  expect(entries).toHaveLength(1)
  expect(screen.getByText(catalogue.knowledgeReceipt.action.confirmed)).toBeVisible()
  expect(container.textContent).not.toContain(locale === 'de' ? 'nichts gespeichert' : 'nothing saved')
  expect(screen.getByText(catalogue.knowledgeReceipt.passFailedWithSavedEntries.replace('{reason}', catalogue.knowledgeReceipt.passReasons.INTERNAL))).toBeVisible()
})
