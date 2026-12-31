import { describe, expect, it } from 'vitest'
import { extractArtifactSourceText } from './artifactSourceText'
import { sha256Digest } from './canonicalization'

describe('generated document authored text (3.5)', () => {
  const document = {
    schema: 'document.v1', title: 'TEST 3.5',
    blocks: [{ block: 'paragraph', text: 'Diese TEST-Datei enthält die Zahl 161.' }],
  }
  const coverage = {
    schema: 'sara.artifact-read-coverage.v1', status: 'unknown', boundary: null,
    gaps: [], unknown_reason: 'ARTIFACT_READ_COVERAGE_UNAVAILABLE',
  }

  it.each([false, true])('extracts flat and wrapped sealed source with operational coverage (wrapped=%s)', wrapped => {
    const source = wrapped ? { schema: document.schema, spec: document } : document
    const result = extractArtifactSourceText('document', {
      ...source, $digest: sha256Digest(source), coverage,
    }, document.title)
    expect(result?.text).toContain('Diese TEST-Datei enthält die Zahl 161.')
    expect(result?.normalizedText).toContain('161')
    expect(result?.segments?.map(segment => segment.text).join('\n')).toContain('161')
    expect(result?.metadata).toMatchObject({ output_truncated: false, authored_text_complete: true })
    expect(result?.text).not.toContain('ARTIFACT_READ_COVERAGE_UNAVAILABLE')
  })

  it('retains authored legacy coverage as invalid spec rather than silently stripping content', () => {
    const source = { ...document, coverage: 'TEST authored legacy field' }
    expect(extractArtifactSourceText('document', { ...source, $digest: sha256Digest(source) }, document.title)).toBeNull()
  })

  it('keeps all presentation text, including the last slide', () => {
    const slides = Array.from({ length: 30 }, (_, index) => ({
      layout: 'bullets', title: `TEST Folie ${index + 1}`,
      bullets: [`TEST Satz ${index + 1}`], notes: `TEST Notiz ${index + 1}`,
    }))
    const source = { schema: 'presentation.v1', title: 'TEST 3.5', slides }
    const result = extractArtifactSourceText('presentation', { schema: source.schema, spec: source }, source.title)
    expect(result?.text).toContain('TEST Satz 30')
    expect(result?.text).toContain('TEST Notiz 30')
    expect(result?.pageCount).toBe(30)
    expect(result?.metadata).toMatchObject({ output_truncated: false })
  })
})
