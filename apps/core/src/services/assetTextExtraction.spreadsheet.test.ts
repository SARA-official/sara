import { describe, expect, it } from 'vitest'
import { extractTextFromBytes, validateAssetTextUploadBytes, type ExtractionCommandRunner } from './assetTextExtraction'

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

function workbook(entries: Record<string, string>): ExtractionCommandRunner {
  return async (_command, args) => {
    const stdout = args.includes('-l')
      ? Object.entries(entries).map(([name, xml]) => `  ${Buffer.byteLength(xml)}  2026-07-16 10:00   ${name}`).join('\n')
      : entries[args.at(-1)!]
    return { ok: true, stdout, stderr: '', exitCode: 0, signal: null, errorMessage: null }
  }
}

async function xlsx(cells: string, options: { styles?: string; date1904?: boolean; sheets?: string[] } = {}) {
  const sheets = options.sheets ?? [cells]
  const entries: Record<string, string> = {
    'xl/workbook.xml': `<workbook xmlns:r="relationships">${options.date1904 ? '<workbookPr date1904="1"/>' : ''}<sheets>${sheets.map((_, i) => `<sheet name="S${i + 1}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`,
  }
  sheets.forEach((rows, i) => { entries[`xl/worksheets/sheet${i + 1}.xml`] = `<worksheet><sheetData>${rows}</sheetData></worksheet>` })
  if (options.styles) entries['xl/styles.xml'] = options.styles
  return extractTextFromBytes({ bytes: Buffer.from('x'), mime: XLSX, filename: 'a.xlsx', jobType: 'text_extract', commandRunner: workbook(entries) })
}

// style index: 0 general, 1 date(14), 2 percent(10), 3 datetime(22), 4 time(20), 5 TT.MM.JJJJ,
// 6 elapsed(46), 7 number with literal text, 8 custom percent
const STYLES = '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd\\.mm\\.yyyy;@"/>' +
  '<numFmt numFmtId="165" formatCode="#,##0.00 &quot;Stunden&quot;;[Red]-#,##0.00"/><numFmt numFmtId="166" formatCode="0.0%"/></numFmts>' +
  '<cellXfs>' + [0, 14, 10, 22, 20, 164, 46, 165, 166].map((id) => `<xf numFmtId="${id}"/>`).join('') + '</cellXfs></styleSheet>'

const row = (values: Array<[string, number]>) =>
  `<row r="1">${values.map(([v, s], i) => `<c r="${String.fromCharCode(65 + i)}1" s="${s}"><v>${v}</v></c>`).join('')}</row>`

describe('XLSX cell formats', () => {
  it('writes dates, times and percentages readably and keeps other numbers exact', async () => {
    const result = await xlsx(row([['46387', 1], ['0.15', 2], ['46387.604166666664', 3], ['0.5', 4], ['46387', 5],
      ['1.5625', 6], ['1234.5678901234', 7], ['0.14999999999999999', 8], ['46387', 0]]), { styles: STYLES })
    expect(result.text).toBe('# Sheet: S1\nRow 1: A="2026-12-31" | B="15 %" | C="2026-12-31 14:30" | D="12:00" | ' +
      'E="2026-12-31" | F="37:30" | G="1234.5678901234" | H="15 %" | I="46387"')
  })

  it('never hides a part of the value the format would not show', async () => {
    const result = await xlsx(row([['46387.75', 1], ['46387.25', 4], ['60', 1], ['-1', 1]]), { styles: STYLES })
    expect(result.text).toContain('A="2026-12-31 18:00" | B="2026-12-31 06:00" | C="60" | D="-1"')
  })

  it('honours the 1904 date system', async () => {
    const result = await xlsx(row([['44925', 1], ['0', 1]]), { styles: STYLES, date1904: true })
    expect(result.text).toContain('A="2026-12-31" | B="1904-01-01"')
  })

  it('keeps the stored numbers when the workbook has no styles', async () => {
    const result = await xlsx(row([['46387', 1], ['0.15', 2]]))
    expect(result.text).toContain('A="46387" | B="0.15"')
  })
})

describe('XLSX files of other producers', () => {
  it('reads the content when the styles are defective, and says so', async () => {
    const result = await xlsx(row([['46387', 1]]), { styles: '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd' })
    expect(result.text).toBe('# Sheet: S1\nRow 1: A="46387"')
    expect(result.warnings).toContain('xlsx_styles_unreadable')
  })

  it('takes the row number from the cells when the row has none', async () => {
    const result = await xlsx('<row><c r="A5"><v>5</v></c></row><row><c r="B9"><v>9</v></c></row><row><c><v>10</v></c></row>')
    expect(result.text).toBe('# Sheet: S1\nRow 5: A="5"\nRow 9: B="9"\nRow 10: A="10"')
    expect(result.segments).toEqual([expect.objectContaining({ rowStart: 5, rowEnd: 9 })])
  })

  it.each([
    ['Standard', '1234.5', '1234.5'], ['[mm]:ss', '1.1', '1584 min'], ['[ss]', '1.1', '95040 s'],
    ['0 &quot;Tage&quot;', '14', '14'], ['0\\d', '14', '14'], ['0&quot;%&quot;', '19', '19'], ['0.00E+00', '1234', '1234'],
    ['#,##0.00 [$€-407]', '46387', '46387 €'], ['#,##0.00\\ &quot;€&quot;', '1499.5', '1499.5 €'], ['[$CHF-807] #,##0', '12', '12 CHF'], ['0 &quot;EUR&quot;', '7', '7 EUR'], ['0 &quot;STK&quot;', '7', '7'], ['000\\-00\\-0000', '123456789', '123456789'], ['0.0,,&quot;M&quot;', '5000000', '5000000'],
    ['[$-F800]dddd\\,\\ mmmm\\ dd\\,\\ yyyy', '46387', '2026-12-31'], ['yyyy\\-mm\\-dd\\Thh:mm:ss.000', '46387.5', '2026-12-31 12:00'],
    ['[$-F400]h:mm:ss\\ AM/PM', '0.75', '18:00'], ['0.00%;[Red]\\-0.00%', '-0.195', '-19.5 %'],
  ])('format %s shows %s as %s', async (code, stored, shown) => {
    const styles = `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="${code}"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>`
    expect((await xlsx(row([[stored, 1]]), { styles })).text).toBe(`# Sheet: S1\nRow 1: A="${shown}"`)
  })
})

describe('XLSX row lines', () => {
  it('writes one line per table row, with column letters across gaps, sheets and formulas', async () => {
    const result = await xlsx('', { sheets: [
      '<row r="2"><c r="A2" t="inlineStr"><is><t>a | b\nc</t></is></c><c r="C2"><f>1+1</f><v>2</v></c><c r="AA2"/></row><row r="5"/>',
      '<row r="7"><c r="B7"><v>1</v></c></row>',
    ] })
    expect(result.text).toBe('# Sheet: S1\nRow 2: A="a | b\\nc" | C="2" formula="1+1" | AA=""\n\n# Sheet: S2\nRow 7: B="1"')
    expect(result.segments).toEqual([
      expect.objectContaining({ sheetName: 'S1', rowStart: 2, rowEnd: 5 }),
      expect.objectContaining({ sheetName: 'S2', rowStart: 7, rowEnd: 7 }),
    ])
  })
})

describe('text that is not UTF-8', () => {
  const content = 'Artikel;Preis;Ort\r\nGröße „B“;20,50 €;Mödling\r\n'
  const win1252 = Buffer.from(content.replace('„', '\x84').replace('“', '\x93').replace('€', '\x80'), 'latin1')
  const utf16le = Buffer.from('﻿' + content, 'utf16le')
  const read = (bytes: Buffer, filename: string, mime: string) =>
    extractTextFromBytes({ bytes, filename, mime, jobType: 'text_extract' })

  it.each([
    ['windows-1252', win1252], ['utf-16le', utf16le], ['utf-16be', Buffer.from(utf16le).swap16()],
  ] as const)('reads %s CSV, TSV and TXT and names the encoding', async (encoding, bytes) => {
    for (const [filename, mime] of [['a.csv', 'text/csv'], ['a.tsv', 'text/tab-separated-values'], ['a.txt', 'text/plain']]) {
      const result = await read(bytes, filename, mime)
      expect(result.text).toBe(content)
      expect(result.warnings).toContain(`text_encoding:${encoding}`)
      expect(result.metadata.text_encoding).toBe(encoding)
      expect(validateAssetTextUploadBytes({ bytes, filename, mime }).valid).toBe(true)
    }
  })

  it('leaves valid UTF-8 without any encoding note', async () => {
    const result = await read(Buffer.from(content), 'a.csv', 'text/csv')
    expect(result.text).toBe(content)
    expect(result.warnings.filter((warning) => warning.startsWith('text_encoding'))).toEqual([])
    expect(result.metadata).not.toHaveProperty('text_encoding')
  })

  it.each([
    ['NUL bytes', Buffer.from([0xe4, 0x41, 0x00, 0x42])],
    ['control bytes', Buffer.from([0xe4, 0x41, 0x01, 0x42])],
    ['undefined Windows-1252 bytes', Buffer.from([0x41, 0x81, 0x42])],
    ['UTF-16 of binary content', Buffer.from([0xff, 0xfe, 1, 0, 2, 0, 3, 0])],
  ])('still rejects %s', async (_name, bytes) => {
    expect((await read(bytes, 'a.txt', 'text/plain')).status).toBe('failed')
  })
})
