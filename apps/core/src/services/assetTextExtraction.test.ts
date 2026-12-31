import { describe, expect, it } from 'vitest'
import {
  AssetTextExtractionResult,
  buildOverlappingAssetTextSegments,
  buildAssetTextExtractionJobRequests,
  ExtractionCommandRunner,
  extractTextFromBytes,
  MAX_SAFE_TEXT_EXTRACTION_INPUT_BYTES,
  resolveAssetTextExtractionSupport,
  resolveMailImageModelCutoff,
  shouldPromoteTextAttempt,
  shouldRunOcrForCurrentText,
  validateAssetTextUploadBytes,
} from './assetTextExtraction'

function commandResult(stdout: string) {
  return {
    ok: true,
    stdout,
    stderr: '',
    exitCode: 0,
    signal: null,
    errorMessage: null,
  }
}

describe('asset text extraction', () => {
  it.each([
    { name: 'old mail with a fresh job', mail: true, parents: ['2026-03-14T10:00:00Z'],
      reason: 'before_processing_cutoff', calls: 0 },
    { name: 'mail with missing parent time', mail: true, parents: [null],
      reason: 'source_timestamp_unavailable', calls: 0 },
    { name: 'mail with no visible parent', mail: true, parents: [],
      reason: 'source_timestamp_unavailable', calls: 0 },
    { name: 'shared asset with an old parent', mail: true,
      parents: ['2026-10-31T10:00:00Z', '2026-03-14T10:00:00Z'],
      reason: 'before_processing_cutoff', calls: 0 },
    { name: 'current mail', mail: true, parents: ['2026-10-31T10:00:00Z'],
      reason: undefined, calls: 1 },
    { name: 'non-mail upload', mail: false, parents: [], reason: undefined, calls: 1 },
  ])('fences model OCR by original provenance: $name', async ({ mail, parents, reason, calls }) => {
    const cutoff = resolveMailImageModelCutoff({ isMailAttachment: mail, parentTimes: parents,
      cutoff: '2026-09-29T08:20:00Z' })
    expect(cutoff?.reason).toBe(reason)
    let modelCalls = 0
    const localText = 'Local invoice text retained without a model call'
    const runner: ExtractionCommandRunner = async (command, args) => {
      if (command === 'convert') return commandResult('')
      if (command === 'tesseract' && args[0] === '--list-langs') return commandResult('deu\neng')
      if (command === 'tesseract') return commandResult(
        'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n' +
        `5\t1\t1\t1\t1\t1\t0\t0\t100\t20\t99\t${localText}\n`)
      throw new Error(`Unexpected command: ${command}`)
    }
    const result = await extractTextFromBytes({ bytes: Buffer.from('image fixture'), mime: 'image/png',
      filename: 'fixture.png', jobType: 'ocr',
      payload: { created_at: '2026-10-31T21:00:00Z' }, imageModelCutoff: cutoff,
      commandRunner: runner, readImagePage: async () => {
        modelCalls += 1
        return { text: 'Dual image reading unchanged', metadata: {} }
      } })
    expect(modelCalls).toBe(calls)
    if (reason) {
      expect(result.text).toBe(localText)
      expect(result.metadata.image_model_skip_reason).toBe(reason)
      expect(result.metadata.coverage_status).toBe('partial')
      expect(result.metadata.dual_reading_completed).toBe(false)
    } else {
      expect(result.metadata.coverage_status).toBe('complete')
    }
  })

  it('covers the final character with deterministic overlapping fallback segments', () => {
    const text = '0123456789ABCDEFGHIJ'
    const segments = buildOverlappingAssetTextSegments(text, {
      source: 'txt',
      segmentSize: 8,
      overlap: 3,
    })

    expect(segments.map((segment) => [segment.charStart, segment.charEnd])).toEqual([
      [0, 8],
      [5, 13],
      [10, 18],
      [15, 20],
    ])
    expect(segments.at(-1)?.charEnd).toBe(text.length)
    expect(segments.at(-1)?.text.at(-1)).toBe(text.at(-1))
  })

  it('keeps text crossing a nominal boundary intact in an overlap window', () => {
    const crossBoundary = 'BOUNDARY'
    const text = `${'x'.repeat(7)}${crossBoundary}${'y'.repeat(8)}`
    const segments = buildOverlappingAssetTextSegments(text, {
      source: 'txt',
      segmentSize: 12,
      overlap: 8,
    })

    expect(segments.some((segment) => segment.text.includes(crossBoundary))).toBe(true)
    expect(
      segments.every((segment) => segment.text === text.slice(segment.charStart, segment.charEnd))
    ).toBe(true)
  })

  it('extracts readable native PDF text through Poppler command output', async () => {
    const runner: ExtractionCommandRunner = async (command) => {
      if (command === 'pdfinfo') return commandResult('Pages: 1\n')
      if (command === 'pdftotext') {
        return commandResult('Rechnung Z218ZJ7WEM\nGesamtbetrag 58.80 EUR\n'.repeat(4))
      }
      throw new Error(`Unexpected command: ${command}`)
    }

    const result = await extractTextFromBytes({
      bytes: Buffer.from('%PDF-test'),
      mime: 'application/pdf',
      jobType: 'text_extract',
      payload: { source: 'pdf_native' },
      commandRunner: runner,
    })

    expect(result.source).toBe('pdf_native')
    expect(result.status).toBe('completed')
    expect(result.qualityState).toBe('usable')
    expect(result.pageCount).toBe(1)
    expect(result.normalizedText).toContain('Z218ZJ7WEM')
    expect(result.normalizedText).toContain('58.80')
    expect(result.normalizedCharCount).toBeGreaterThan(0)
  })

  it('does not guess text from unsupported legacy binary Word files', async () => {
    const result = await extractTextFromBytes({
      bytes: Buffer.from('legacy-word-test'),
      mime: 'application/msword',
      filename: 'legacy.doc',
      jobType: 'text_extract',
      payload: { source: 'docx' },
    })

    expect(result.source).toBe('unknown')
    expect(result.status).toBe('failed')
    expect(result.qualityState).toBe('failed')
    expect(result.normalizedText).toBe('')
    expect(result.metadata).toMatchObject({
      failure_code: 'UNSUPPORTED_FORMAT',
      coverage_status: 'failed',
    })
  })

  it('extracts docx text from document XML command output', async () => {
    const runner: ExtractionCommandRunner = async (command, args) => {
      expect(command).toBe('unzip')
      if (args.includes('-Z1')) {
        return commandResult('word/document.xml\nword/header1.xml\n')
      }
      if (args.includes('word/header1.xml')) {
        return commandResult('<w:hdr><w:p><w:r><w:t>Confidential header</w:t></w:r></w:p></w:hdr>')
      }
      return commandResult(
        '<w:document><w:body><w:p><w:r><w:t>Consulting agreement</w:t></w:r></w:p><w:p><w:r><w:t>Auftragsbestätigung</w:t></w:r></w:p></w:body></w:document>'
      )
    }

    const result = await extractTextFromBytes({
      bytes: Buffer.from('docx-test'),
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      filename: 'agreement.docx',
      jobType: 'text_extract',
      payload: { source: 'docx' },
      commandRunner: runner,
    })

    expect(result.source).toBe('docx')
    expect(result.status).toBe('completed')
    expect(result.normalizedText).toContain('Consulting agreement')
    expect(result.normalizedText).toContain('Auftragsbestätigung')
    expect(result.normalizedText).toContain('Confidential header')
    expect(result.metadata).toMatchObject({
      coverage_status: 'partial',
      extracted_entries: 2,
    })
  })

  it('keeps a Word table in rows, also with empty cells, two paragraphs in a cell and a table inside one', async () => {
    const p = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`, cell = (inside: string) => `<w:tc><w:tcPr/>${inside}</w:tc>`
    const row = (...cells: string[]) => `<w:tr><w:trPr/>${cells.map(cell).join('')}</w:tr>`
    const result = await extractTextFromBytes({ bytes: Buffer.from('docx-test'), mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      filename: 'table.docx', jobType: 'text_extract', commandRunner: async (_command, args) => commandResult(args.includes('-Z1') ? 'word/document.xml\ndocProps/core.xml\n'
        : args.includes('docProps/core.xml') ? '<cp:x><dc:creator>Un-named</dc:creator></cp:x>'
          : `<w:body>${p('Vorher')}<w:tbl>${row(p('Termin'), p('Ort'), p('Betrag'))}${row(p('18. April 2027'), '<w:p/>', p('90 €') + p('brutto'))}${row(p('Rest'), `<w:tbl>${row(p('a'), p('b'))}${row(p('c'), p('d'))}</w:tbl><w:p/>`, p('0 €'))}</w:tbl>${p('Nachher')}</w:body>`) })
    expect(result.text.split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean)).toEqual(['Vorher', 'Termin | Ort | Betrag', '18. April 2027 | | 90 € / brutto',
      'Rest | a | b / c | d | 0 €', 'Nachher', 'File properties, not part of the text: Un-named'])
  })

  it('extracts XLSX sheets with exact values, formulas, and source provenance', async () => {
    const runner: ExtractionCommandRunner = async (command, args) => {
      expect(command).toBe('unzip')
      if (args.includes('-l')) {
        return commandResult(`
Archive: workbook.xlsx
  Length      Date    Time    Name
---------  ---------- -----   ----
      320  2026-07-16 10:00   xl/workbook.xml
      280  2026-07-16 10:00   xl/_rels/workbook.xml.rels
      240  2026-07-16 10:00   xl/sharedStrings.xml
      640  2026-07-16 10:00   xl/worksheets/sheet1.xml
---------                     -------
     1480                     4 files
`)
      }
      const entry = args.at(-1)
      if (entry === 'xl/workbook.xml') {
        return commandResult(
          '<workbook xmlns:r="relationships"><sheets><sheet name="Invoices" sheetId="1" r:id="rId1"/></sheets></workbook>'
        )
      }
      if (entry === 'xl/_rels/workbook.xml.rels') {
        return commandResult(
          '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'
        )
      }
      if (entry === 'xl/sharedStrings.xml') {
        return commandResult('<sst><si><t>Customer</t></si><si><t>ACME GmbH</t></si></sst>')
      }
      if (entry === 'xl/worksheets/sheet1.xml') {
        return commandResult(
          '<worksheet><sheetData>' +
            '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>42</v></c></row>' +
            '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><f>SUM(B1,8)</f><v>50</v></c></row>' +
            '</sheetData></worksheet>'
        )
      }
      throw new Error(`Unexpected unzip request: ${args.join(' ')}`)
    }

    const result = await extractTextFromBytes({
      bytes: Buffer.from('xlsx-test'),
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: 'invoices.xlsx',
      jobType: 'text_extract',
      commandRunner: runner,
    })

    expect(result).toMatchObject({
      source: 'xlsx',
      status: 'completed',
      qualityState: 'usable',
      metadata: {
        worksheet_count: 1,
        extracted_worksheets: 1,
        cell_count: 4,
        coverage_status: 'complete_for_request',
      },
    })
    expect(result.text).toContain('# Sheet: Invoices')
    expect(result.text).toContain('Row 2: A="ACME GmbH" |')
    expect(result.text).toContain('| B="50" formula="SUM(B1,8)"')
    expect(result.segments).toEqual([
      expect.objectContaining({
        kind: 'worksheet',
        sheetName: 'Invoices',
        rowStart: 1,
        rowEnd: 2,
        charStart: 0,
        charEnd: result.text.length,
      }),
    ])
  })

  it('resolves absolute and package-root XLSX worksheet relationships safely', async () => {
    const runner: ExtractionCommandRunner = async (command, args) => {
      expect(command).toBe('unzip')
      if (args.includes('-l')) {
        return commandResult(`
Archive: workbook.xlsx
  Length      Date    Time    Name
---------  ---------- -----   ----
      400  2026-07-16 10:00   xl/workbook.xml
      360  2026-07-16 10:00   xl/_rels/workbook.xml.rels
      240  2026-07-16 10:00   xl/worksheets/sheet1.xml
      240  2026-07-16 10:00   xl/worksheets/sheet2.xml
---------                     -------
     1240                     4 files
`)
      }
      const entry = args.at(-1)
      if (entry === 'xl/workbook.xml') {
        return commandResult(
          '<workbook xmlns:r="relationships"><sheets>' +
            '<sheet name="Absolute" sheetId="1" r:id="rId1"/>' +
            '<sheet name="Package" sheetId="2" r:id="rId2"/>' +
            '<sheet name="Unsafe" sheetId="3" r:id="rId3"/>' +
            '</sheets></workbook>'
        )
      }
      if (entry === 'xl/_rels/workbook.xml.rels') {
        return commandResult(
          '<Relationships>' +
            '<Relationship Id="rId1" Target="/xl/worksheets/sheet1.xml"/>' +
            '<Relationship Id="rId2" Target="xl/worksheets/sheet2.xml"/>' +
            '<Relationship Id="rId3" Target="../../outside.xml"/>' +
            '</Relationships>'
        )
      }
      if (entry === 'xl/worksheets/sheet1.xml') {
        return commandResult(
          '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>First</t></is></c></row></sheetData></worksheet>'
        )
      }
      if (entry === 'xl/worksheets/sheet2.xml') {
        return commandResult(
          '<worksheet><sheetData><row r="2"><c r="B2" t="inlineStr"><is><t>Second</t></is></c></row></sheetData></worksheet>'
        )
      }
      throw new Error(`Unexpected unzip request: ${args.join(' ')}`)
    }

    const result = await extractTextFromBytes({
      bytes: Buffer.from('xlsx-test'),
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: 'multi-sheet.xlsx',
      jobType: 'text_extract',
      payload: { source: 'xlsx' },
      commandRunner: runner,
    })

    expect(result.status).toBe('completed')
    expect(result.text).toContain('# Sheet: Absolute')
    expect(result.text).toContain('Row 1: A="First"')
    expect(result.text).toContain('# Sheet: Package')
    expect(result.text).toContain('Row 2: B="Second"')
    expect(result.text).not.toContain('Unsafe')
    expect(result.metadata).toMatchObject({
      worksheet_count: 2,
      extracted_worksheets: 2,
      coverage_status: 'complete_for_request',
    })
  })

  it.each([
    ['notes.txt', 'text/plain', 'Plain customer notes', 'txt'],
    ['readme.md', 'text/markdown', '# Project\nMilestone complete', 'markdown'],
    ['records.json', 'application/json', '{"invoice":42}', 'json'],
    ['records.jsonl', 'application/jsonl', '{"id":1}\n{"id":2}', 'jsonl'],
    ['records.csv', 'text/csv', 'name,total\nACME,42', 'csv'],
    ['records.tsv', 'text/tab-separated-values', 'name\ttotal\nACME\t42', 'tsv'],
    ['records.xml', 'application/xml', '<root><name>ACME</name></root>', 'xml'],
    ['records.yaml', 'application/yaml', 'name: ACME\ntotal: 42', 'yaml'],
    ['service.log', 'application/octet-stream', 'INFO request completed', 'log'],
    ['page.html', 'text/html', '<p>Visible</p><script>hidden()</script>', 'html'],
    ['message.eml', 'message/rfc822', 'From: sender@example.test\n\nProject request', 'eml'],
    ['event.ics', 'text/calendar', 'BEGIN:VCALENDAR\nSUMMARY:Project review\nEND:VCALENDAR', 'ics'],
    ['custom.data', 'text/x-custom-records', 'Custom text payload', 'txt'],
  ])('extracts bounded safe text from %s', async (filename, mime, content, format) => {
    const result = await extractTextFromBytes({
      bytes: Buffer.from(content),
      mime,
      filename,
      jobType: 'text_extract',
    })

    expect(result.status).toBe('completed')
    expect(result.normalizedCharCount).toBeGreaterThan(0)
    expect(result.metadata).toMatchObject({
      format,
      coverage_status: expect.stringMatching(/^(complete_for_request|partial)$/),
    })
    if (format === 'html') expect(result.normalizedText).not.toContain('hidden()')
  })

  it('preserves exact CSV structure separately from normalized search text', async () => {
    const exact = 'name,description,total\r\n"ACME GmbH","Line 1\nLine 2",42.00\r\n'
    const result = await extractTextFromBytes({
      bytes: Buffer.from(exact),
      mime: 'text/csv',
      filename: 'opportunities.csv',
      jobType: 'text_extract',
    })

    expect(result.status).toBe('completed')
    expect(result.text).toBe(exact)
    expect(result.charCount).toBe(exact.length)
    expect(result.normalizedText).toBe('name,description,total "ACME GmbH","Line 1 Line 2",42.00')
    expect(result.metadata).toMatchObject({
      coverage_status: 'complete_for_request',
      output_truncated: false,
      input_char_count: exact.length,
    })
  })

  it('returns normalized failures for malformed, binary, and oversized text', async () => {
    const malformed = await extractTextFromBytes({
      bytes: Buffer.from('{invalid'),
      mime: 'application/json',
      filename: 'broken.json',
      jobType: 'text_extract',
    })
    expect(malformed.status).toBe('failed')
    expect(malformed.metadata).toMatchObject({
      failure_code: 'MALFORMED_TEXT_DOCUMENT',
      coverage_status: 'failed',
    })

    const binary = await extractTextFromBytes({
      bytes: Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]),
      mime: 'text/plain',
      filename: 'binary.txt',
      jobType: 'text_extract',
    })
    expect(binary.status).toBe('failed')
    expect(binary.metadata.failure_code).toBe('BINARY_CONTENT')

    const oversized = await extractTextFromBytes({
      bytes: Buffer.alloc(MAX_SAFE_TEXT_EXTRACTION_INPUT_BYTES + 1, 65),
      mime: 'text/plain',
      filename: 'oversized.txt',
      jobType: 'text_extract',
    })
    expect(oversized.status).toBe('failed')
    expect(oversized.metadata).toMatchObject({
      failure_code: 'INPUT_TOO_LARGE',
      coverage_status: 'failed',
      max_input_bytes: MAX_SAFE_TEXT_EXTRACTION_INPUT_BYTES,
    })
  })

  it('resolves supported formats from safe MIME types and filename fallbacks', () => {
    expect(
      resolveAssetTextExtractionSupport({
        mime: 'application/octet-stream',
        filename: 'chat-upload.md',
      })
    ).toMatchObject({ supported: true, format: 'markdown', source: 'md' })
    expect(
      resolveAssetTextExtractionSupport({
        mime: 'application/msword',
        filename: 'legacy.doc',
      })
    ).toMatchObject({ supported: false, format: null, source: 'unknown' })
    expect(
      resolveAssetTextExtractionSupport({
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        filename: 'records.xlsx',
      })
    ).toMatchObject({ supported: true, format: 'xlsx', source: 'xlsx' })
  })

  it('validates chat upload signatures before storing accepted content', () => {
    expect(
      validateAssetTextUploadBytes({
        bytes: Buffer.from('%PDF-1.7\n'),
        mime: 'application/pdf',
        filename: 'brief.pdf',
      })
    ).toEqual({ valid: true, reason: null })
    expect(
      validateAssetTextUploadBytes({
        bytes: Buffer.from('not a pdf'),
        mime: 'application/pdf',
        filename: 'brief.pdf',
      })
    ).toMatchObject({ valid: false })
    expect(
      validateAssetTextUploadBytes({
        bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        filename: 'invoices.xlsx',
      })
    ).toEqual({ valid: true, reason: null })
    expect(
      validateAssetTextUploadBytes({
        bytes: Buffer.from([0, 1, 2, 3, 4, 5]),
        mime: 'text/plain',
        filename: 'unsafe.txt',
      })
    ).toMatchObject({ valid: false })
  })

  it('keeps recognized MIME authoritative and reports MIME/extension disagreements', async () => {
    const support = resolveAssetTextExtractionSupport({
      mime: 'application/json',
      filename: 'misnamed.txt',
    })
    expect(support).toMatchObject({
      supported: true,
      format: 'json',
      detection: 'mime',
      mimeFormat: 'json',
      extensionFormat: 'txt',
      formatMismatch: true,
    })
    expect(support.warnings).toContain('mime_extension_format_mismatch:json:txt')

    const extracted = await extractTextFromBytes({
      bytes: Buffer.from('{"source":"mime"}'),
      mime: 'application/json',
      filename: 'misnamed.txt',
      jobType: 'text_extract',
    })
    expect(extracted.status).toBe('completed')
    expect(extracted.metadata).toMatchObject({
      format: 'json',
      detection: 'mime',
      format_mismatch: true,
    })

    expect(
      resolveAssetTextExtractionSupport({ mime: 'application/pdf', filename: 'misnamed.txt' })
    ).toMatchObject({ format: 'pdf', detection: 'mime', formatMismatch: true })
    expect(
      resolveAssetTextExtractionSupport({ mime: 'application/msword', filename: 'misnamed.txt' })
    ).toMatchObject({
      supported: false,
      format: null,
      formatMismatch: true,
      warnings: ['mime_extension_support_mismatch:application/msword:txt'],
    })
  })

  it('uses extension fallback only for generic MIME and supports generic safe text MIME', () => {
    expect(
      resolveAssetTextExtractionSupport({
        mime: 'application/octet-stream',
        filename: 'records.yaml',
      })
    ).toMatchObject({ supported: true, format: 'yaml', detection: 'extension_fallback' })
    expect(resolveAssetTextExtractionSupport({ mime: 'text/plain' })).toMatchObject({
      supported: true,
      format: 'txt',
      detection: 'mime',
    })
    expect(
      resolveAssetTextExtractionSupport({ mime: 'text/javascript', filename: 'script.txt' })
    ).toMatchObject({ supported: false, format: null })
  })

  it('builds bounded post-upload extraction jobs for text, DOCX, and PDF only', () => {
    expect(
      buildAssetTextExtractionJobRequests({
        mime: 'application/octet-stream',
        filename: 'chat-upload.md',
      })
    ).toEqual([
      expect.objectContaining({
        type: 'text_extract',
        payload: expect.objectContaining({ source: 'md', format: 'markdown' }),
      }),
    ])
    expect(
      buildAssetTextExtractionJobRequests({
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        filename: 'brief.docx',
      })
    ).toEqual([
      expect.objectContaining({
        type: 'text_extract',
        payload: expect.objectContaining({ source: 'docx', format: 'docx' }),
      }),
    ])
    expect(
      buildAssetTextExtractionJobRequests({
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        filename: 'invoices.xlsx',
      })
    ).toEqual([
      expect.objectContaining({
        type: 'text_extract',
        payload: expect.objectContaining({ source: 'xlsx', format: 'xlsx' }),
      }),
    ])
    expect(
      buildAssetTextExtractionJobRequests({ mime: 'application/pdf', filename: 'brief.pdf' }).map(
        (job) => job.type
      )
    ).toEqual(['text_extract', 'ocr'])
    expect(
      buildAssetTextExtractionJobRequests({ mime: 'application/msword', filename: 'legacy.doc' })
    ).toEqual([])
  })

  it('does not promote zero-character OCR over existing native text', () => {
    const emptyOcrAttempt: AssetTextExtractionResult = {
      text: '',
      normalizedText: '',
      source: 'ocr',
      status: 'completed_empty',
      qualityState: 'completed_empty',
      charCount: 0,
      normalizedCharCount: 0,
      pageCount: 1,
      confidence: null,
      warnings: ['extraction_completed_empty'],
      errors: [],
      metadata: { engine: 'poppler+tesseract' },
    }

    expect(
      shouldPromoteTextAttempt(
        {
          textPlain: 'Readable native invoice text Z218ZJ7WEM 58.80',
          textSource: 'pdf_native',
          confidence: 0.9,
        },
        emptyOcrAttempt
      )
    ).toBe(false)
  })

  it('runs OCR only when native text is weak, missing, or explicitly forced', () => {
    expect(shouldRunOcrForCurrentText(null)).toBe(true)
    expect(
      shouldRunOcrForCurrentText({
        textPlain: 'short',
        textSource: 'pdf_native',
        confidence: 0.4,
      })
    ).toBe(true)
    expect(
      shouldRunOcrForCurrentText({
        textPlain: 'This PDF already has enough native text to be used without OCR. '.repeat(3),
        textSource: 'pdf_native',
        confidence: 0.9,
      })
    ).toBe(false)
    expect(
      shouldRunOcrForCurrentText(
        {
          textPlain: 'This PDF already has enough native text to be used without OCR. '.repeat(3),
          textSource: 'pdf_native',
          confidence: 0.9,
        },
        { force_ocr: true }
      )
    ).toBe(true)
  })
})
