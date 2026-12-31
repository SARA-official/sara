import { assetTextFailure } from '../assetTextFailure'
import type { ExtractionCommandRunner } from '../assetTextExtraction'

export const OCR_PAGE_ALGORITHM = 'tesseract.tsv.page.v1'
export const OCR_UNCERTAIN_WORD_CONFIDENCE = 80
export const OCR_PAGE_RENDER_DPI = 220

export interface OcrPage {
  pageNumber: number
  text: string
  metadata: {
    ocr_page_algorithm: typeof OCR_PAGE_ALGORITHM
    language: string
    render_dpi: number
    psm: number
    word_count: number
    confidence_sum: number
    confidence: number | null
    uncertain_word_threshold: number
    uncertain_words: Array<{ word_index: number; text: string; confidence: number }>
  }
}

/** Tesseract can exit successfully after failing one requested language and using another. */
export async function assertTesseractLanguages(
  language: string,
  commandRunner: ExtractionCommandRunner
): Promise<void> {
  const result = await commandRunner('tesseract', ['--list-langs'])
  if (!result.ok) throw assetTextFailure('OCR_LANGUAGE_UNAVAILABLE', 'OCR: Die installierten Tesseract-Sprachen konnten nicht geprüft werden.')
  const available = new Set(`${result.stdout}\n${result.stderr}`.split(/\r?\n/).map(s => s.trim()))
  const missing = language.split('+').filter(name => !available.has(name))
  if (missing.length) {
    throw assetTextFailure('OCR_LANGUAGE_UNAVAILABLE', `OCR: Sprachpaket fehlt: ${missing.join(', ')}. Benötigt: ${language}.`)
  }
}

/** Page text comes only from TSV word rows; confidence is measured, not a document constant. */
export function parseTesseractPage(
  tsv: string,
  input: { pageNumber: number; language: string; psm: number }
): OcrPage {
  const rows = tsv.replace(/^\uFEFF/, '').split(/\r?\n/)
  if (!rows[0]?.startsWith('level\tpage_num\t')) throw assetTextFailure('OCR_PAGE_FAILED', 'OCR: Tesseract lieferte keine gültigen TSV-Wortdaten.')
  let text = ''
  let lastLine: string | null = null
  let confidenceSum = 0
  let words = 0
  const uncertain: OcrPage['metadata']['uncertain_words'] = []
  for (const row of rows.slice(1)) {
    if (!row) continue
    const fields = row.split('\t')
    if (fields[0] !== '5') continue
    const word = fields.slice(11).join('\t').trim()
    if (!word) continue
    const confidence = Number(fields[10])
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 100) {
      throw assetTextFailure('OCR_PAGE_FAILED', 'OCR: Ungültige gemessene Wort-Konfidenz.')
    }
    const line = fields.slice(1, 5).join(':')
    if (text) text += line === lastLine ? ' ' : '\n'
    const isUncertain = confidence < OCR_UNCERTAIN_WORD_CONFIDENCE
    text += isUncertain ? `⟦${word}⟧` : word
    if (isUncertain) uncertain.push({ word_index: words, text: word, confidence: confidence / 100 })
    confidenceSum += confidence / 100
    words += 1
    lastLine = line
  }
  return {
    pageNumber: input.pageNumber,
    text,
    metadata: {
      ocr_page_algorithm: OCR_PAGE_ALGORITHM,
      language: input.language,
      render_dpi: OCR_PAGE_RENDER_DPI,
      psm: input.psm,
      word_count: words,
      confidence_sum: confidenceSum,
      confidence: words ? confidenceSum / words : null,
      uncertain_word_threshold: OCR_UNCERTAIN_WORD_CONFIDENCE / 100,
      uncertain_words: uncertain,
    },
  }
}

export async function readTesseractPage(
  imagePath: string,
  input: { pageNumber: number; language: string; psm: number },
  commandRunner: ExtractionCommandRunner
): Promise<OcrPage> {
  const result = await commandRunner('tesseract', [
    imagePath, 'stdout', '-l', input.language, '--psm', String(input.psm), 'tsv',
  ])
  if (!result.ok || /Failed loading language|Error opening data file/i.test(result.stderr)) {
    throw assetTextFailure('OCR_PAGE_FAILED', `OCR: Tesseract konnte Seite ${input.pageNumber} mit ${input.language} nicht lesen. ${result.errorMessage ?? result.stderr.trim()}`)
  }
  return parseTesseractPage(result.stdout, input)
}
