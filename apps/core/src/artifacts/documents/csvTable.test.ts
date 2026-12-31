import { describe, expect, it } from 'vitest'
import { readCsvTable } from './csvTable'

const read = (text: string, format: 'csv' | 'tsv' = 'csv') => readCsvTable(Buffer.from(text), format)

describe('CSV delimiter', () => {
  it.each([
    ['semicolon with decimal commas', 'Artikel;Preis\r\nA;20,50\r\nB;3,10\r\n', [['Artikel', 'Preis'], ['A', '20,50'], ['B', '3,10']]],
    ['semicolon without a header', 'a;1,5\nb;2,5\n', [['a', '1,5'], ['b', '2,5']]],
    ['tab', 'name\ttotal\nACME\t1,5\n', [['name', 'total'], ['ACME', '1,5']]],
    ['comma', 'name,total\nACME,42\n', [['name', 'total'], ['ACME', '42']]],
    ['comma with semicolons in text', 'name,note\nACME,a; b\n', [['name', 'note'], ['ACME', 'a; b']]],
    ['semicolon with quoted delimiters', 'a;b\n"x;y,z";"1\n2"\n', [['a', 'b'], ['x;y,z', '1\n2']]],
    ['the Excel sep= line', 'sep=;\r\na;b\r\n1,5;2\r\n', [['a', 'b'], ['1,5', '2']]],
    ['one column', 'name\nACME\n', [['name'], ['ACME']]],
  ])('reads %s', (_name, text, rows) => {
    expect(read(text)).toEqual({ rows, limitations: [] })
  })

  it('keeps comma and says so when the file does not decide', () => {
    expect(read('a,b;c\n1,2;3\n')).toEqual({ rows: [['a', 'b;c'], ['1', '2;3']],
      limitations: ['csv_delimiter_uncertain:read_as_comma_separated'] })
  })

  it('never splits at decimal commas, even with uneven rows', () => {
    expect(read('Kontoauszug\nDatum;Betrag\n01.12.;3,50\n')).toEqual({
      rows: [['Kontoauszug'], ['Datum', 'Betrag'], ['01.12.', '3,50']],
      limitations: ['csv_delimiter_uncertain:read_as_semicolon_separated'],
    })
  })

  it('reads TSV with tabs and takes a quote inside a field literally', () => {
    expect(read('a\tb\n12" pipe\t1,5\n', 'tsv').rows).toEqual([['a', 'b'], ['12" pipe', '1,5']])
  })
})
