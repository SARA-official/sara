import { describe, expect, it } from 'vitest'
import { ImportParseError, parseImport } from './parser'

describe('contact file import parsing', () => {
  it('keeps multiline CSV fields and reports an uneven row', () => {
    const parsed = parseImport(
      Buffer.from(
        'first_name,last_name,email,notes\r\nAda,Lovelace,ada@example.test,"line one\nline two"\r\nGrace,Hopper\r\n'
      ),
      'csv'
    )
    expect(parsed.rows).toHaveLength(2)
    expect(parsed.rows[0]?.values.notes).toBe('line one\nline two')
    expect(parsed.errors).toEqual([{ row: 4, message: 'Expected 4 fields, got 2' }])
  })

  it('unfolds vCards and retains names, channels, and original line numbers', () => {
    const parsed = parseImport(
      Buffer.from(
        'BEGIN:VCARD\r\nVERSION:3.0\r\nN:Lovelace;Ada;;;\r\nEMAIL:ada@\r\n example.test\r\nTEL:+123\r\nEND:VCARD\r\n'
      ),
      'vcard'
    )
    expect(parsed.errors).toEqual([])
    expect(parsed.rows).toEqual([
      {
        row: 1,
        values: {
          last_name: 'Lovelace',
          first_name: 'Ada',
          email: 'ada@example.test',
          phone: '+123',
        },
      },
    ])
  })

  it('rejects malformed quoting, unsupported encodings, and oversized input', () => {
    expect(() => parseImport(Buffer.from('name,email\n"Ada,ada@example.test'), 'csv')).toThrow(
      ImportParseError
    )
    expect(() => parseImport(Buffer.from([0xff, 0x00, 0xfe]), 'csv')).toThrow(
      'Unsupported encoding'
    )
    expect(() => parseImport(Buffer.alloc(5 * 1024 * 1024 + 1, 65), 'csv')).toThrow('5 MB')
  })

  it('keeps every address and number, titles, nickname, role, company unit, profile and note', () => {
    const parsed = parseImport(
      Buffer.from(
        [
          'BEGIN:VCARD',
          'VERSION:3.0',
          'N:Grafiker\\;Studio;Alex;Maria;Mag.;MSc',
          'FN:Mag. Alex Maria Grafiker;Studio MSc',
          'NICKNAME:Lexi',
          'EMAIL;TYPE=work:alex@studio.test',
          'EMAIL;TYPE=home:alex@home.test',
          'TEL;TYPE=cell:+43 660 1',
          'TEL;TYPE=work:+43 1 2',
          'ORG:Studio Grafik;Design',
          'TITLE:Art Director',
          'URL:https://www.linkedin.com/in/alex',
          'NOTE:Met at the fair\\nfollow up',
          'END:VCARD',
        ].join('\r\n')
      ),
      'vcard'
    )
    expect(parsed.errors).toEqual([])
    expect(parsed.rows[0]?.values).toEqual({
      last_name: 'Grafiker;Studio',
      first_name: 'Alex Maria',
      title_before: 'Mag.',
      title_after: 'MSc',
      display_name: 'Mag. Alex Maria Grafiker;Studio MSc',
      nickname: 'Lexi',
      email: 'alex@studio.test',
      email_2: 'alex@home.test',
      phone: '+43 660 1',
      phone_2: '+43 1 2',
      organization: 'Studio Grafik',
      department: 'Design',
      role: 'Art Director',
      linkedin_url: 'https://www.linkedin.com/in/alex',
      notes: 'Met at the fair\nfollow up',
    })
    expect(parsed.columns).toEqual([
      'title_before',
      'first_name',
      'last_name',
      'title_after',
      'display_name',
      'nickname',
      'email',
      'email_2',
      'phone',
      'phone_2',
      'organization',
      'department',
      'role',
      'linkedin_url',
      'notes',
    ])
  })
})
