import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

describe('chat image readiness context wiring', () => {
  it('uses the canonical upload projection and the tenant-bound exact stored version, not client MIME', async () => {
    const source = await readFile(
      path.resolve(process.cwd(), 'src/ai-employees/canonical/sources/chat/context.ts'),
      'utf8'
    )
    const loader = source.slice(
      source.indexOf('async function loadTypedChatUploads'),
      source.indexOf('async function loadChatUploads')
    )

    expect(loader).toContain(".where('asset.tenant_id', '=', tenantId)")
    expect(loader).toContain(".where('version.id', 'in', versionIds)")
    expect(loader).toContain('storedVersion.asset_id === attachment.ref_id')
    expect(loader).toContain('isStoredChatVisionImage({')
    expect(loader).toContain('mime: storedVersion.mime')
    expect(loader).toContain('noAiUsage: storedVersion.no_ai_usage')
    expect(loader).toContain('projectChatUploadAvailability({')
    // Vision availability must not pretend an OCR/text extraction happened.
    expect(loader).toContain('const coverageStatus = text?.coverage_status || null')
    expect(loader).toContain('fullTextCharCount = text ? Number(text.char_count) : null')
    expect(loader).toContain('text_excerpt: excerpt')
  })
})
