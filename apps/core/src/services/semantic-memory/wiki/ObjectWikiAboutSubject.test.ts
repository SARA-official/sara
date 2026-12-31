import { describe, expect, it } from 'vitest'
import { readWikiAboutSubject, wikiUnitAttribution, withoutWikiAboutSubject } from './ObjectWikiAboutSubject'

describe('1.74 link attribution', () => {
  const parked = { schema_id: 'statement.v1', schema_version: 1, fields: {
    concept: 'Family', subject_unresolved: { kind: 'contact', name: 'Synthetic person', candidate_count: 2 },
  } }
  const subject = (object_ref_id: string) => ({ object_ref_id, addresses: new Set<string>() })
  it('treats an about link as exact subject attribution and leaves the stored qualifier unchanged', () => {
    const before = JSON.stringify(parked)
    const unit = { label_key: 'chat.source_fact', about_subject: readWikiAboutSubject(parked, ['contact-a']) }
    expect(wikiUnitAttribution(unit, subject('contact-a'))).toBe('subject')
    expect(wikiUnitAttribution(unit, subject('contact-b'))).toBe('other')
    expect(withoutWikiAboutSubject(parked, ['contact-a'])).toEqual({
      schema_id:'statement.v1',schema_version:1,fields:{concept:'Family'},
    })
    expect(withoutWikiAboutSubject(parked)).toEqual(parked)
    expect(JSON.stringify(parked)).toBe(before)
  })
  it('attributes one unit to both linked objects, without guessing from the name', () => {
    const unit = { label_key: 'chat.source_fact', about_subject: readWikiAboutSubject(parked, ['contact-a', 'user-a', 'contact-a']) }
    expect(unit.about_subject?.object_ref_ids).toEqual(['contact-a', 'user-a'])
    expect(wikiUnitAttribution(unit, subject('contact-a'))).toBe('subject')
    expect(wikiUnitAttribution(unit, subject('user-a'))).toBe('subject')
    expect(wikiUnitAttribution(unit, subject('unlinked'))).toBe('other')
  })
  it('keeps a parked unit without a link unattributed', () => {
    expect(readWikiAboutSubject(parked)).toBeNull()
  })
})


describe('1.28 link mail attribution', () => {
  const nora = '50000000-0000-4000-8000-000000000001'
  const otherContact = '50000000-0000-4000-8000-000000000002'
  const identity = { object_ref_id: nora, addresses: new Set(['nora@example.invalid']) }

  it('1.28 link attributes a mail unit linked to Nora and not one linked only to another contact', () => {
    const unit = (refs: readonly string[]) => ({
      label_key: 'person.attribute',
      about_subject: readWikiAboutSubject({ schema_id: 'empty.v1', schema_version: 1 }, refs),
    })
    expect(wikiUnitAttribution(unit([nora]), identity)).toBe('subject')
    expect(wikiUnitAttribution(unit([otherContact]), identity)).toBe('other')
  })

  it('1.28 link keeps a bare participant name unresolved without an address or contact reference', () => {
    const unit = {
      label_key: 'person.attribute',
      about_subject: readWikiAboutSubject({
        schema_id: 'person_subject.v1', schema_version: 1,
        fields: { binding: 'participant', subject_name: 'Nora Sonntag' },
      }),
    }
    expect(wikiUnitAttribution(unit, identity)).toBe('unresolved')
  })

  it('1.28 link does not turn a statement about a third party into a statement about its mail author', () => {
    const qualifiers = {
      schema_id: 'person_subject.v1', schema_version: 1,
      fields: { binding: 'participant', subject_object_ref_id: otherContact,
        subject_name: 'Another participant' },
    }
    const about_subject = readWikiAboutSubject(qualifiers, [nora])
    expect(wikiUnitAttribution({ label_key: 'person.attribute', about_subject }, identity)).toBe('other')
  })
})
