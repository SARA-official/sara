export type ImportFormat = 'csv' | 'vcard'
export interface ImportRow {
  row: number
  values: Record<string, string>
}
export interface ImportParse {
  columns: string[]
  rows: ImportRow[]
  errors: Array<{ row: number; message: string }>
}

/**
 * Why a file could not be read at all, as a stable code the review turns into one sentence:
 * `file_size` (empty or over 5 MB), `encoding` (not UTF-8/UTF-16LE, or binary), `csv_syntax`
 * (quoting, with the line), `csv_headings` (missing, empty or repeated), `too_many_rows`
 * (over 10,000) and `no_vcards` (no complete card in the file).
 */
export type ImportParseReason =
  | 'file_size'
  | 'encoding'
  | 'csv_syntax'
  | 'csv_headings'
  | 'too_many_rows'
  | 'no_vcards'

export class ImportParseError extends Error {
  constructor(
    message: string,
    readonly reason: ImportParseReason = 'encoding',
    readonly line: number | null = null
  ) {
    super(message)
  }
}

/** The row limit a file may not exceed, named in the refusal so the number is not invented. */
export const IMPORT_MAX_ROWS = 10_000
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024

const MAX_BYTES = IMPORT_MAX_BYTES
const MAX_ROWS = IMPORT_MAX_ROWS

function decode(bytes: Buffer): string {
  if (!bytes.length || bytes.length > MAX_BYTES)
    throw new ImportParseError('File must be between 1 byte and 5 MB', 'file_size')
  if (bytes.includes(0) && !(bytes[0] === 0xff && bytes[1] === 0xfe))
    throw new ImportParseError('Unsupported encoding or binary file', 'encoding')
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xfe)
      return new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(2))
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '')
  } catch {
    throw new ImportParseError('Invalid UTF-8 or UTF-16LE encoding', 'encoding')
  }
}

function csv(text: string): ImportParse {
  const records: Array<{ row: number; cells: string[] }> = []
  let cells: string[] = [],
    cell = '',
    quoted = false,
    afterQuote = false,
    line = 1,
    start = 1
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"'
        i++
      } else if (c === '"') {
        quoted = false
        afterQuote = true
      } else {
        cell += c
        if (c === '\n') line++
      }
      continue
    }
    if (afterQuote && c !== ',' && c !== '\r' && c !== '\n')
      throw new ImportParseError(
        `Unexpected character after quoted field at line ${line}`,
        'csv_syntax',
        line
      )
    if (c === '"') {
      if (cell) throw new ImportParseError(`Unexpected quote at line ${line}`, 'csv_syntax', line)
      quoted = true
      afterQuote = false
    } else if (c === ',') {
      cells.push(cell)
      cell = ''
      afterQuote = false
    } else if (c === '\r' || c === '\n') {
      cells.push(cell)
      cell = ''
      afterQuote = false
      if (cells.some((value) => value.trim())) records.push({ row: start, cells })
      if (records.length > MAX_ROWS + 1)
        throw new ImportParseError('Too many rows', 'too_many_rows')
      cells = []
      if (c === '\r' && text[i + 1] === '\n') i++
      line++
      start = line
    } else cell += c
  }
  if (quoted) throw new ImportParseError(`Unclosed quoted field at line ${start}`, 'csv_syntax', start)
  if (cell || cells.length) {
    cells.push(cell)
    records.push({ row: start, cells })
  }
  const header = records.shift()?.cells.map((value) => value.trim()) ?? []
  if (!header.length || header.some((value) => !value) || new Set(header).size !== header.length)
    throw new ImportParseError('CSV needs distinct, nonempty column headings', 'csv_headings')
  const errors: ImportParse['errors'] = []
  const rows = records.map(({ row, cells }) => {
    if (cells.length !== header.length)
      errors.push({ row, message: `Expected ${header.length} fields, got ${cells.length}` })
    return { row, values: Object.fromEntries(header.map((name, i) => [name, cells[i] ?? ''])) }
  })
  return { columns: header, rows, errors }
}

function unescapeCard(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_, c: string) => (c.toLowerCase() === 'n' ? '\n' : c))
}

/** The components of a structured value (N, ORG), split on unescaped `;` and then unescaped. */
function cardComponents(raw: string): string[] {
  const parts: string[] = []
  let current = ''
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!
    if (c === '\\' && i + 1 < raw.length) {
      current += c + raw[i + 1]
      i++
    } else if (c === ';') {
      parts.push(current)
      current = ''
    } else current += c
  }
  parts.push(current)
  return parts.map((part) => unescapeCard(part).trim())
}

/** Puts a repeated value into `name`, `name_2`, `name_3`, … in file order. */
function addRepeated(values: Record<string, string>, name: string, value: string): void {
  if (!value) return
  if (!values[name]) {
    values[name] = value
    return
  }
  let index = 2
  while (values[`${name}_${index}`]) index++
  values[`${name}_${index}`] = value
}

/** Fixed vCard column order; repeated channels follow their first column. */
const VCARD_COLUMNS = [
  'title_before',
  'first_name',
  'last_name',
  'title_after',
  'display_name',
  'nickname',
  'email',
  'phone',
  'organization',
  'department',
  'role',
  'linkedin_url',
  'website',
  'notes',
]

function vcardColumns(rows: ImportRow[]): string[] {
  const present = new Set(rows.flatMap((row) => Object.keys(row.values)))
  const repeated = (base: string) =>
    [...present]
      .filter((key) => key.startsWith(`${base}_`) && /^\d+$/.test(key.slice(base.length + 1)))
      .sort((a, b) => Number(a.slice(base.length + 1)) - Number(b.slice(base.length + 1)))
  return VCARD_COLUMNS.flatMap((column) =>
    column === 'email' || column === 'phone'
      ? [...(present.has(column) ? [column] : []), ...repeated(column)]
      : present.has(column)
        ? [column]
        : []
  )
}

function vcard(text: string): ImportParse {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const unfolded: Array<{ row: number; text: string }> = []
  lines.forEach((line, i) => {
    if (/^[ \t]/.test(line) && unfolded.length) unfolded[unfolded.length - 1]!.text += line.slice(1)
    else unfolded.push({ row: i + 1, text: line })
  })
  const rows: ImportRow[] = [],
    errors: ImportParse['errors'] = []
  let current: ImportRow | null = null
  for (const line of unfolded) {
    if (line.text.toUpperCase() === 'BEGIN:VCARD') {
      if (current) errors.push({ row: line.row, message: 'Nested vCard' })
      current = { row: line.row, values: {} }
    } else if (line.text.toUpperCase() === 'END:VCARD') {
      if (!current) errors.push({ row: line.row, message: 'Unexpected END:VCARD' })
      else {
        rows.push(current)
        current = null
      }
      if (rows.length > MAX_ROWS) throw new ImportParseError('Too many rows', 'too_many_rows')
    } else if (current && line.text) {
      const colon = line.text.indexOf(':')
      if (colon < 1) {
        errors.push({ row: line.row, message: 'Malformed vCard property' })
        continue
      }
      const property = line.text.slice(0, colon).toUpperCase()
      const key = property.split(';')[0]!
      if (/ENCODING=|CHARSET=/i.test(property)) {
        errors.push({ row: line.row, message: 'Unsupported vCard property encoding' })
        continue
      }
      const raw = line.text.slice(colon + 1)
      const value = unescapeCard(raw).trim()
      // Every address and number, both titles, nickname, role, profile URL and note are kept:
      // an import that drops them loses what the user brought.
      if (key === 'N') {
        const [last = '', first = '', additional = '', prefix = '', suffix = ''] =
          cardComponents(raw)
        current.values.last_name = last
        current.values.first_name = [first, additional].filter(Boolean).join(' ')
        if (prefix) current.values.title_before = prefix
        if (suffix) current.values.title_after = suffix
      } else if (key === 'FN') current.values.display_name = value
      else if (key === 'NICKNAME') current.values.nickname = value
      else if (key === 'EMAIL') addRepeated(current.values, 'email', value)
      else if (key === 'TEL') addRepeated(current.values, 'phone', value)
      else if (key === 'ORG') {
        const [organization = '', department = ''] = cardComponents(raw)
        if (organization) current.values.organization = organization
        if (department) current.values.department = department
      } else if (key === 'TITLE' || key === 'ROLE') {
        if (value && !current.values.role) current.values.role = value
      } else if (key === 'URL') {
        if (/linkedin\.com\//i.test(value) && !current.values.linkedin_url)
          current.values.linkedin_url = value
        else if (value && !current.values.website) current.values.website = value
      } else if (key === 'NOTE') current.values.notes = value
    }
  }
  if (current) errors.push({ row: current.row, message: 'Unclosed vCard' })
  if (!rows.length) throw new ImportParseError('No complete vCard records', 'no_vcards')
  return { columns: vcardColumns(rows), rows, errors }
}

export function parseImport(bytes: Buffer, format: ImportFormat): ImportParse {
  const text = decode(bytes)
  return format === 'csv' ? csv(text) : vcard(text)
}
