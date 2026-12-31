/** CSV and TSV text to rows: encoding, delimiter and fields. */
import { decodeNonUtf8 } from '../../services/textEncoding'

const names: Record<string, string> = { ',': 'comma', ';': 'semicolon', '\t': 'tab' }

function decode(bytes: Buffer): { text: string; limitations: string[] } {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), limitations: [] }
  } catch (error) {
    const other = decodeNonUtf8(bytes)
    if (!other) throw error
    return { text: other.text, limitations: [`text_encoding:${other.encoding}`] }
  }
}

// RFC 4180: quotes and line breaks belong to fields, not to physical lines.
function parse(text: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = [], field = '', quoted = false, closed = false, started = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]; started = true
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++ } else { quoted = false; closed = true } }
      else field += c
    } else if (c === delimiter) { row.push(field); field = ''; closed = false }
    else if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field); rows.push(row); row = []; field = ''; closed = false; started = false
    } else if (c === '"' && !field && !closed) quoted = true
    // Tab separated text does not quote, so a quote inside a field (12" pipe) is just a character.
    else { if (closed || (c === '"' && delimiter !== '\t')) throw new Error('CSV_INVALID_QUOTE'); field += c }
  }
  if (quoted) throw new Error('CSV_UNCLOSED_QUOTE')
  if (started || row.length) { row.push(field); rows.push(row) }
  return rows
}

/** True when every non-blank row splits into the same number (at least two) of fields. */
function splitsEvenly(text: string, delimiter: string): boolean {
  try {
    const rows = parse(text, delimiter).filter((row) => row.length > 1 || row[0] !== '')
    return rows.length > 0 && rows[0].length > 1 && rows.every((row) => row.length === rows[0].length)
  } catch {
    return false
  }
}

function detectDelimiter(text: string): { delimiter: string; certain: boolean } {
  const unquoted = text.replace(/"(?:[^"]|"")*"/g, '""')
  const others = [';', '\t'].filter((delimiter) => unquoted.includes(delimiter))
  if (others.length === 0) return { delimiter: ',', certain: true }
  const commas = unquoted.includes(',')
  const decimalCommas = commas && !/,(?!\d)|(?<!\d),/.test(unquoted)
  const even = others.filter((delimiter) => splitsEvenly(text, delimiter))
  const evenComma = commas && splitsEvenly(text, ',')
  if (even.length === 1 && (!evenComma || decimalCommas)) return { delimiter: even[0], certain: true }
  if (even.length === 0 && evenComma && !decimalCommas) return { delimiter: ',', certain: true }
  // Undecided: comma as before, but a comma that only ever stands between digits never separates.
  return { delimiter: decimalCommas && others.length === 1 ? others[0] : ',', certain: false }
}

export function readCsvTable(bytes: Buffer, format: 'csv' | 'tsv'): { rows: string[][]; limitations: string[] } {
  const decoded = decode(bytes)
  let text = decoded.text.replace(/^\uFEFF/, '')
  // Excel's explicit hint line is an instruction, not a table row.
  const hint = /^"?sep=([^\r\n"])"?(\r\n|\r|\n|$)/i.exec(text)
  if (hint) text = text.slice(hint[0].length)
  const { delimiter, certain } = hint ? { delimiter: hint[1], certain: true }
    : format === 'tsv' ? { delimiter: '\t', certain: true } : detectDelimiter(text)
  return {
    rows: parse(text, delimiter),
    limitations: certain ? decoded.limitations
      : [...decoded.limitations, `csv_delimiter_uncertain:read_as_${names[delimiter]}_separated`],
  }
}
