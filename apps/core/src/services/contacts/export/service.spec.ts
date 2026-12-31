import { describe, expect, it } from 'vitest'
import { csvCell, csvLine, CSV_COLUMNS, exportRecord, vcard, vcardText } from './service'

describe('W04-A1 export encoding', () => {
  it('W04-A1-T04 neutralizes formula prefixes after control whitespace and quotes CSV fields', () => {
    expect(csvCell('=1+1')).toBe('"\'=1+1"')
    expect(csvCell('\t@SUM(1)')).toBe('"\'\t@SUM(1)"')
    expect(csvCell('Ada "Lovelace"')).toBe('"Ada ""Lovelace"""')
    expect(csvCell('normal')).toBe('"normal"')
  })

  it('keeps a vCard value on one logical content line', () => {
    expect(vcardText('Ada\r\nROLE:ADMIN;X,Y\\Z')).toBe('Ada\\nROLE:ADMIN\\;X\\,Y\\\\Z')
  })
})

const row = {
  id: '00000000-0000-4000-8000-000000000001',
  title_before: 'Dr.',
  first_name: 'Ada',
  last_name: 'Lovelace',
  title_after: null,
  nickname: 'Ada',
  preferred_language: 'en',
  formality: 'unknown',
  linkedin_url: 'https://www.linkedin.com/in/ada',
  contacts: {
    email: 'ada@example.test',
    emails: [{ value: 'ada@work.test', label: 'work' }, 'ada@example.test'],
    phone: '+43 1 234',
    mobile: '+43 660 1',
    role: 'Legacy role',
  },
  tags: { interests: ['maths', 'engines'], source: ['import'] },
  company_name: 'Analytical Engines',
  role_title: 'Countess',
  label_names: ['VIP'],
  notes: '  Met at the fair  ',
  postal_addresses: ['Bakerstreet 1, 1010 Vienna'],
}

describe('complete contact export', () => {
  it('carries every address, number, company, labels and tags; unknown is empty, not guessed', () => {
    const record = exportRecord(row)
    expect(record.emails).toEqual(['ada@example.test', 'ada@work.test'])
    expect(record.phones).toEqual(['+43 1 234', '+43 660 1'])
    expect(record.company).toBe('Analytical Engines')
    expect(record.role).toBe('Countess')
    expect(record.labels).toEqual(['VIP'])
    expect(record.tags).toEqual(['maths', 'engines', 'import'])
    expect(record.websites).toEqual([])
    expect(record.addresses).toEqual(['Bakerstreet 1, 1010 Vienna'])
    expect(record.notes).toBe('Met at the fair')
    expect(record.language).toBe('en')
    expect(record.formality).toBeNull()
    expect(exportRecord({ ...row, role_title: null }).role).toBe('Legacy role')
  })

  it('writes one CSV column per field, multiple values joined, formulas neutralised', () => {
    const line = csvLine(exportRecord({ ...row, nickname: '=HYPERLINK()' }))
    const cells = line.trimEnd().split('","')
    expect(cells).toHaveLength(CSV_COLUMNS.length)
    expect(line).toContain('"ada@example.test; ada@work.test"')
    expect(line).toContain(`"'=HYPERLINK()"`)
  })

  it('writes a vCard with every address and number, company, title and categories', () => {
    const card = vcard(exportRecord(row))
    expect(card).toContain('N:Lovelace;Ada;;Dr.;')
    expect(card).toContain('FN:Dr. Ada Lovelace')
    expect(card.match(/^EMAIL:/gm)).toHaveLength(2)
    expect(card.match(/^TEL:/gm)).toHaveLength(2)
    expect(card).toContain('ORG:Analytical Engines')
    expect(card).toContain('TITLE:Countess')
    expect(card).toContain('CATEGORIES:VIP,maths,engines,import')
    expect(card).toContain('ADR:;;Bakerstreet 1\\, 1010 Vienna;;;;')
    expect(card).toContain('NOTE:Met at the fair')
  })
})
