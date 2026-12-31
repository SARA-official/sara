/** Renders one worksheet as text: a heading, then one line per table row with column letters. */
import { formatXlsxNumber, type XlsxCellFormats } from './xlsxCellFormats'
import { collectSpreadsheetText, positiveInteger, scalarSpreadsheetValue, toArray } from './xlsxXml'

function columnName(index: number): string {
  let name = ''
  for (let rest = index; rest > 0; rest = Math.floor((rest - 1) / 26)) {
    name = String.fromCharCode(65 + ((rest - 1) % 26)) + name
  }
  return name
}

function columnIndex(name: string): number {
  return [...name.toUpperCase()].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0)
}

export function renderXlsxWorksheet(
  parsed: any,
  sheetName: string,
  sharedStrings: string[],
  formats: XlsxCellFormats | null
): {
  name: string
  text: string
  rowStart: number | null
  rowEnd: number | null
  cellCount: number
} {
  const lines = [`# Sheet: ${sheetName}`]
  let rowStart: number | null = null
  let rowEnd: number | null = null
  let cellCount = 0
  let previousRow = 0

  for (const row of toArray<any>(parsed?.worksheet?.sheetData?.row)) {
    const firstReference = String(toArray<any>(row?.c)[0]?.['@_r'] ?? '')
    const rowNumber = positiveInteger(row?.['@_r']) ?? positiveInteger(/[0-9]+$/.exec(firstReference)?.[0])
    if (rowNumber != null) {
      rowStart = rowStart == null ? rowNumber : Math.min(rowStart, rowNumber)
      rowEnd = rowEnd == null ? rowNumber : Math.max(rowEnd, rowNumber)
    }
    // A row or cell without any reference follows its predecessor.
    previousRow = rowNumber ?? previousRow + 1
    let column = 0
    const cells = toArray<any>(row?.c).map((cell) => {
      const reference = /^([A-Za-z]+)[0-9]+$/.exec(String(cell?.['@_r'] || '').trim())
      column = reference ? columnIndex(reference[1]) : column + 1
      const type = String(cell?.['@_t'] || '')
      const rawValue = scalarSpreadsheetValue(cell?.v)
      let value = rawValue
      if (type === 's') {
        const sharedIndex = Number(rawValue)
        value =
          Number.isInteger(sharedIndex) && sharedIndex >= 0
            ? (sharedStrings[sharedIndex] ?? '')
            : ''
      } else if (type === 'inlineStr') {
        value = collectSpreadsheetText(cell?.is)
      } else if (type === 'b') {
        value = rawValue === '1' ? 'true' : rawValue === '0' ? 'false' : rawValue
      } else if (type === '' || type === 'n') {
        value = formatXlsxNumber(rawValue, cell?.['@_s'], formats)
      }
      const formula = scalarSpreadsheetValue(cell?.f)
      cellCount += 1
      return `${columnName(column)}=${JSON.stringify(value)}${formula ? ` formula=${JSON.stringify(formula)}` : ''}`
    })
    if (cells.length > 0) lines.push(`Row ${previousRow}: ${cells.join(' | ')}`)
  }

  return {
    name: sheetName,
    text: lines.join('\n'),
    rowStart,
    rowEnd,
    cellCount,
  }
}
