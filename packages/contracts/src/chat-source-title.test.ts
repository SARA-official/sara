import { describe, expect, it } from 'vitest'
import { isRawSourceTitle, readableSourceTitle, workspaceRecordSourceTitle, withReadableChatSourceTitle, workspaceSourceReferenceTitles } from './chat-source-title'

const id = '00000000-0000-4000-8000-000000000123'

describe('readable Chat source titles', () => {
  it.each([
    ['asset', { original_filename: 'Rahmenvertrag.pdf' }, 'Rahmenvertrag.pdf'],
    ['asset_version', { filename: 'Plan.png' }, 'Plan.png'],
    ['person', { display_name: 'Ada Beispiel' }, 'Ada Beispiel'],
    ['contact', { first_name: 'Ada', last_name: 'Beispiel' }, 'Ada Beispiel'],
    ['email_message', { subject: 'Rückfrage' }, 'Rückfrage'],
    ['email_thread', { subject: 'Projektverlauf' }, 'Projektverlauf'],
    ['task', { title: 'Angebot prüfen' }, 'Angebot prüfen'],
    ['note', { title: 'Besprechung' }, 'Besprechung'],
    ['company', { name: 'Beispielfirma' }, 'Beispielfirma'],
    ['calendar_event', { title: 'Abstimmung' }, 'Abstimmung'],
  ])('uses native authorized metadata for %s instead of its reference', (kind, fields, expected) => {
    expect(workspaceRecordSourceTitle({ ref: `${kind}:${id}`, ...fields })).toBe(expected)
  })

  it('prefers a filename/display name over a raw or generic title', () => {
    expect(workspaceRecordSourceTitle({ ref: `asset:${id}`, title: `asset:${id}`, original_filename: 'Vertrag.pdf' })).toBe('Vertrag.pdf')
    expect(workspaceRecordSourceTitle({ ref: `person:${id}`, title: 'CEO', display_name: 'Ada Beispiel' })).toBe('Ada Beispiel')
  })

  it('adds the provided mail sender and date, not an invented current time', () => {
    expect(workspaceRecordSourceTitle({ ref: `email_message:${id}`, subject: 'Rückfrage',
      sender: { name: 'Ada Beispiel', email: 'ada@example.test' }, timestamp: '2026-10-23T23:30:00Z',
    })).toBe('Rückfrage (Ada Beispiel, 24.10.2026)')
    expect(workspaceRecordSourceTitle({ ref: `email_message:${id}`, subject: 'Rückfrage', timestamp: '2026-10-23T23:30:00Z' }, 'de', 'UTC')).toBe('Rückfrage (23.10.2026)')
    expect(workspaceRecordSourceTitle({ ref: `email_message:${id}`, subject: 'Rückfrage', sent_at: 'invalid' })).toBe('Rückfrage')
  })

  it('uses only fragment context belonging to the same reference', () => {
    const ref = `asset:${id}`
    expect(workspaceRecordSourceTitle({ ref, source_context: { records: [
      { ref: 'asset:another', original_filename: 'Falscher Nachbar.pdf' },
      { ref, original_filename: 'Zugehörige Quelle.pdf' },
    ] } })).toBe('Zugehörige Quelle.pdf')
    expect(workspaceRecordSourceTitle({ ref, source_context: { records: [
      { ref: 'asset:another', original_filename: 'Falscher Nachbar.pdf' },
    ] } })).toBe('Dokument')
  })

  it.each(['asset', 'person', 'email_message', 'email_thread', 'task', 'note', 'future_kind'])(
    'never falls back to a raw %s reference, even inside a title', kind => {
      for (const value of [`${kind}:${id}`, `Quelle (${kind}:${id})`, id]) {
        expect(isRawSourceTitle(value)).toBe(true)
        expect(isRawSourceTitle(readableSourceTitle(value, kind))).toBe(false)
      }
    }
  )

  it('keeps source-literal names in their original language', () => {
    expect(readableSourceTitle('Mietvertrag — Wien', 'asset', 'en')).toBe('Mietvertrag — Wien')
    expect(readableSourceTitle('', 'asset', 'en')).toBe('Document')
    expect(readableSourceTitle('Quarterly contract 2026.pdf', 'asset')).toBe('Quarterly contract 2026.pdf')
  })

  it('projects old citations without changing stored data, evidence, order or run pointers', () => {
    const source = Object.freeze({ title: `asset:${id}`, entity_id: `asset:${id}`, kind: 'asset', evidence_ids: [`asset:${id}`] })
    const marker = Object.freeze({ kind: 'run_attachment', run_id: id })
    const rows = [source, marker].map(withReadableChatSourceTitle)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({ ...source, title: 'Dokument' })
    expect(rows[1]).toBe(marker)
    expect(source.title).toBe(`asset:${id}`)
  })
})


describe('saved read source title projection', () => {
  it('projects only admitted refs, deduplicates and never returns private record bodies', () => {
    const ref = `asset:${id}`
    const rows = workspaceSourceReferenceTitles({ provenance: { source_refs: [ref, ref, `person:${id}`] }, records: [
      { ref, original_filename: 'Vertrag.pdf', content: 'PRIVATE BODY' },
      { ref: `person:${id}`, display_name: 'Ada Beispiel', private_note: 'PRIVATE NOTE' },
      { ref: 'person:unbound', display_name: 'Unbound name' },
    ] })
    expect(rows).toEqual([{ ref, kind: 'asset', title: 'Vertrag.pdf' }, { ref: `person:${id}`, kind: 'person', title: 'Ada Beispiel' }])
    expect(JSON.stringify(rows)).not.toMatch(/PRIVATE|Unbound/)
  })
  it('keeps absent history distinct from a recorded ref whose title is unavailable', () => {
    expect(workspaceSourceReferenceTitles({ records: [{ ref: `asset:${id}`, original_filename: 'Not authorized.pdf' }] })).toEqual([])
    expect(workspaceSourceReferenceTitles({ provenance: { source_refs: [`email_message:${id}`] } }))
      .toEqual([{ ref: `email_message:${id}`, kind: 'email_message', title: 'Mail' }])
  })
})


it('uses saved parent context only when that exact parent ref is in the read provenance', () => {
  const asset = `asset:${id}`, mail = `email_message:${id}`
  const records = [{ ref: asset, original_filename: 'Anlage.pdf', source_context: { records: [
    { ref: mail, subject: 'Zugehörige Mail' }, { ref: 'email_message:unbound', subject: 'Not admitted' },
  ] } }]
  expect(workspaceSourceReferenceTitles({ provenance: { source_refs: [asset, mail] }, records }).map(s => s.title))
    .toEqual(['Anlage.pdf', 'Zugehörige Mail'])
  expect(workspaceSourceReferenceTitles({ provenance: { source_refs: [asset] }, records })).toHaveLength(1)
})


it('resolves provenance-bound parent_mails headers without borrowing a neighbouring mail', () => {
  const asset = `asset:${id}`, mail = `email_message:${id}`
  const result = { provenance: { source_refs: [asset, mail] }, records: [{ ref: asset, original_filename: 'Anlage.pdf', parent_mails: [
    { ref: mail, subject: 'Anlage zum Vertrag', from_name: 'Ada', received_at: '2026-10-24T07:00:00Z' },
    { ref: 'email_message:unbound', subject: 'Unbound private mail' },
  ] }] }
  expect(workspaceSourceReferenceTitles(result).map(s => s.title)).toEqual(['Anlage.pdf', 'Anlage zum Vertrag (Ada, 24.10.2026)'])
})
it('uses actual mail headers even when the message has no subject', () => {
  expect(workspaceRecordSourceTitle({ ref: `email_message:${id}`, from_name: 'Ada', timestamp: '2026-10-24T07:00:00Z' }))
    .toBe('Mail (Ada, 24.10.2026)')
})
it('formats native chat thread, role and date through the same title policy without copying content', () => {
  expect(workspaceRecordSourceTitle({ ref: `chat_message:${id}`, thread_title: 'Notarvertrag', role: 'user', created_at: '2026-10-23T23:30:00Z', content: 'PRIVATE BODY' }))
    .toBe('Notarvertrag (Du, 24.10.2026)')
})
