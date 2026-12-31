/**
 * G1 — slide-page previews of a finished presentation deck.
 *
 * Focused, no database: the rasteriser is driven through its injected `run` seam (a fake pdftoppm,
 * the same seam `templates/masterIntake.test.ts` uses), and the executor is driven through a fake
 * Kysely + fake AssetService + fake seal port. The byte-level output validation is mocked out
 * because it is `renderValidation`'s own tested job, not this feature's.
 */
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Job } from 'bullmq'
import type { Kysely } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import type { ArtifactOutputSlot, ArtifactSealPort, RenderInput, RendererAdapter } from '../ports'
import type { ArtifactRenderJobData } from './types'
import {
  DECK_PAGE_RASTER_DPI,
  DECK_PDFTOPPM_BIN,
  deckPageRole,
  rasteriseDeckPages,
} from '../render/deckPageRaster'
import { executeArtifactRenderJob } from './artifactRenderExecutor'

vi.mock('./renderValidation', () => ({ validateRenderedOutput: () => null }))

// A 1x1 PNG stands in for a rasterised slide; only the bytes' identity matters here.
const PNG_A = Buffer.from('89504e470d0a1a0b00000001', 'hex')
const PNG_B = Buffer.from('89504e470d0a1a0b00000002', 'hex')
const PDF_BYTES = Buffer.from('%PDF-1.4 fake deck bytes\n%%EOF\n', 'utf8')
const PPTX_BYTES = Buffer.from('PK\u0003\u0004 fake deck package', 'utf8')

/**
 * A fake `pdftoppm`: writes one PNG per requested page next to the prefix it was handed, exactly
 * like the host tool, and reads the dpi argument so a wrong dpi fails the test rather than passing.
 */
function fakePdftoppm(input: {
  pages: number
  exitCode?: number
  stderr?: string
  missing?: boolean
}) {
  const calls: Array<{ file: string; args: readonly string[] }> = []
  const run = async (file: string, args: readonly string[]) => {
    calls.push({ file, args })
    if (input.missing) throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })
    if (input.exitCode !== undefined && input.exitCode !== 0) {
      throw Object.assign(new Error(`pdftoppm exited ${input.exitCode}`), {
        stderr: input.stderr ?? '',
      })
    }
    const prefix = String(args[args.length - 1])
    for (let page = 1; page <= input.pages; page++) {
      // pdftoppm pads to the width of the page count, never below two digits.
      await writeFile(`${prefix}-${String(page).padStart(2, '0')}.png`, page === 1 ? PNG_A : PNG_B)
    }
    return { stdout: '', stderr: '' }
  }
  return { run, calls }
}

describe('rasteriseDeckPages', () => {
  it('rasterises every page of the finished pdf at the named dpi, in page order', async () => {
    const fake = fakePdftoppm({ pages: 2 })
    const result = await rasteriseDeckPages(PDF_BYTES, { run: fake.run })

    expect(result.failure).toBeNull()
    expect(result.pages).toHaveLength(2)
    expect(result.pages[0]!.equals(PNG_A)).toBe(true)
    expect(result.pages[1]!.equals(PNG_B)).toBe(true)
    expect(fake.calls).toEqual([
      {
        file: DECK_PDFTOPPM_BIN,
        args: ['-png', '-r', String(DECK_PAGE_RASTER_DPI), expect.stringContaining('deck.pdf'), expect.stringContaining('page')],
      },
    ])
    expect(DECK_PDFTOPPM_BIN).toBe('/usr/bin/pdftoppm')
    expect(deckPageRole(1)).toBe('slide-page-001')
    expect(deckPageRole(12)).toBe('slide-page-012')
  })

  it('returns zero pages and a diagnosis when pdftoppm exits non-zero', async () => {
    const result = await rasteriseDeckPages(PDF_BYTES, {
      run: fakePdftoppm({ pages: 2, exitCode: 1, stderr: 'Syntax Error: broken xref' }).run,
    })
    expect(result.pages).toEqual([])
    expect(result.failure?.code).toBe('DECK_PAGE_RASTER_FAILED')
    expect(result.failure?.message).toContain('broken xref')
  })

  it('names the missing host tool instead of blaming the deck', async () => {
    const result = await rasteriseDeckPages(PDF_BYTES, {
      run: fakePdftoppm({ pages: 1, missing: true }).run,
    })
    expect(result.pages).toEqual([])
    expect(result.failure?.code).toBe('DECK_PAGE_RASTER_TOOL_MISSING')
  })

  it('removes its temp dir', async () => {
    const root = await mkdtemp(join(tmpdir(), 'deck-raster-root-'))
    const result = await rasteriseDeckPages(PDF_BYTES, {
      run: fakePdftoppm({ pages: 1 }).run,
      tmpRoot: () => root,
    })
    expect(result.failure).toBeNull()
    const { readdir } = await import('node:fs/promises')
    expect(await readdir(root)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// executor wiring
// ---------------------------------------------------------------------------

const OPERATION = {
  id: '11111111-1111-4111-8111-111111111111',
  tenant_id: '22222222-2222-4222-8222-222222222222',
  artifact_id: '33333333-3333-4333-8333-333333333333',
  revision_id: '44444444-4444-4444-8444-444444444444',
  state: 'running',
  fence: '3',
  attempt: 1,
  max_attempts: 3,
  requested_formats_json: ['pdf', 'pptx'],
  idempotency_key: 'idem-1',
  outbox_state: 'pending',
  next_attempt_at: new Date(0),
  lease_owner: null,
  lease_generation: 0,
  lease_until: null,
  blocked_reason: null,
  delivered_at: null,
  created_by_agent_id: null,
  causative_session_id: null,
  causative_run_id: null,
  causative_step_id: null,
}

const INSTANCE = {
  id: OPERATION.artifact_id,
  tenant_id: OPERATION.tenant_id,
  owner_user_id: '55555555-5555-4555-8555-555555555555',
  artifact_type: 'presentation' as const,
  public_id: 'art_deck',
  title: 'Deck',
  deleted_at: null,
}

/** Every chainable Kysely method returns the chain; terminals answer from one row per table. */
function fakeDb(rows: Record<string, unknown>): Kysely<Database> {
  const builder = (table: string): Record<string, unknown> => {
    const query: Record<string, unknown> = {}
    for (const method of [
      'selectAll',
      'select',
      'where',
      'innerJoin',
      'orderBy',
      'limit',
      'forUpdate',
      'skipLocked',
      'set',
      'values',
      'onConflict',
      'returning',
    ]) {
      query[method] = () => query
    }
    query.executeTakeFirst = async () => rows[table] ?? null
    query.executeTakeFirstOrThrow = async () => {
      const row = rows[table]
      if (!row) throw new Error(`no fixture row for ${table}`)
      return row
    }
    query.execute = async () => (rows[table] ? [rows[table]] : [])
    return query
  }
  const db = {
    selectFrom: builder,
    updateTable: builder,
    insertInto: builder,
    transaction: () => ({
      execute: (fn: (trx: unknown) => Promise<unknown>) =>
        fn({ selectFrom: builder, updateTable: builder, insertInto: builder }),
    }),
  }
  return db as unknown as Kysely<Database>
}

interface Harness {
  sealOutput: ReturnType<typeof vi.fn>
  failOutput: ReturnType<typeof vi.fn>
  sealPagePreviewOutput: ReturnType<typeof vi.fn>
  createOutput: ReturnType<typeof vi.fn>
  emitPreviewReady: ReturnType<typeof vi.fn>
  run: (artifactType: 'presentation' | 'document') => Promise<{ status: string; success: boolean }>
}

function harness(input: {
  raster: (
    pdfBytes: Buffer,
    deps?: unknown,
    firstPageOnly?: boolean
  ) => Promise<{ pages: Buffer[]; failure: unknown }>
  emitFails?: boolean
}): Harness {
  const emitPreviewReady = vi.fn(async () => {
    if (input.emitFails) throw new Error('signal store down')
    return true
  })
  const pendingSlot: ArtifactOutputSlot = {
    id: 'output-slot',
    format: 'pdf',
    role: 'primary',
    state: 'pending',
    asset_version_id: null,
    byte_sha256: null,
    mime: null,
    size_bytes: null,
  }
  const render = vi.fn(async (renderInput: RenderInput) => ({
    buffer: renderInput.format === 'pdf' ? PDF_BYTES : PPTX_BYTES,
    mime: renderInput.format === 'pdf' ? 'application/pdf' : 'application/vnd.ms-powerpoint',
    evidence: { renderer: 'fixture' },
  }))
  const adapter: RendererAdapter = { key: 'fixture', supports: () => true, render }
  const sealOutput = vi.fn(async () => pendingSlot)
  const failOutput = vi.fn(async () => pendingSlot)
  const sealPagePreviewOutput = vi.fn(async () => ({ ...pendingSlot, state: 'ready' as const }))
  const seal: ArtifactSealPort = { sealOutput, failOutput, sealPagePreviewOutput }
  const createOutput = vi.fn(async (request: { bytes: Buffer }) => ({
    asset_version_id: '66666666-6666-4666-8666-666666666666',
    checksum: 'ab'.repeat(32),
    size_bytes: request.bytes.byteLength,
  }))
  const assets = {
    findGeneratedAssetBySource: vi.fn(async () => null),
    findGeneratedAssetByChecksum: vi.fn(async () => null),
    createGeneratedArtifactOutputFromBuffer: createOutput,
  }
  const job = {
    data: {
      item_id: OPERATION.id,
      tenant_id: OPERATION.tenant_id,
      operation_fence: 3,
      worker_id: 'worker-g1',
    },
  } as Job<ArtifactRenderJobData>

  return {
    sealOutput,
    failOutput,
    sealPagePreviewOutput,
    createOutput,
    emitPreviewReady,
    run: async (artifactType) => {
      const db = fakeDb({
        artifact_render_operation: OPERATION,
        artifact_instance: { ...INSTANCE, artifact_type: artifactType },
        artifact_revision: {
          id: OPERATION.revision_id,
          source_manifest: { schema: 'presentation.v1' },
        },
        artifact_output: pendingSlot,
      })
      const result = await executeArtifactRenderJob(job, {
        db,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- fixture double
        assets: assets as any,
        seal,
        resolveRenderer: () => adapter,
        emitPreviewReady,
        rasteriseDeckPages: async (pdfBytes, deps, firstPageOnly) =>
          input.raster(pdfBytes, deps, firstPageOnly) as Awaited<ReturnType<typeof rasteriseDeckPages>>,
      })
      return { status: result.status, success: result.success }
    },
  }
}

describe('deck page previews in the render executor', () => {
  afterEach(() => vi.clearAllMocks())

  it('registers one png output per page beside the unchanged pdf and pptx outputs', async () => {
    const harnessRun = harness({
      raster: async () => ({ pages: [PNG_A, PNG_B], failure: null }),
    })
    const result = await harnessRun.run('presentation')

    expect(result).toEqual({ status: 'succeeded', success: true })
    expect(harnessRun.sealPagePreviewOutput).toHaveBeenCalledTimes(2)
    expect(harnessRun.sealPagePreviewOutput.mock.calls.map(([input]) => input.role)).toEqual([
      'slide-page-001',
      'slide-page-002',
    ])
    // The two requested primary outputs seal exactly as before, with no page_raster evidence.
    expect(harnessRun.sealOutput.mock.calls.map(([input]) => input.format)).toEqual(['pdf', 'pptx'])
    expect(harnessRun.sealOutput.mock.calls[0]![0]).toMatchObject({
      role: 'primary',
      evidence: { renderer: 'fixture' },
    })
    expect(harnessRun.failOutput).not.toHaveBeenCalled()
    // Bytes went through the SAME asset write path the pdf/pptx use. Order: the pdf output, then
    // its page previews (registered inside the pdf step), then the pptx output.
    expect(harnessRun.createOutput).toHaveBeenCalledTimes(4)
    expect(harnessRun.createOutput.mock.calls.map(([request]) => request.filename)).toEqual([
      'art_deck-pdf',
      'art_deck-slide-page-001',
      'art_deck-slide-page-002',
      'art_deck-pptx',
    ])
    expect(harnessRun.createOutput.mock.calls[1]![0]).toMatchObject({
      mime: 'image/png',
      bytes: PNG_A,
      source: {
        source_provider: 'sara',
        source_object_id: `artifact_render:${OPERATION.tenant_id}:${OPERATION.id}:png:slide-page-001`,
      },
    })
    expect(harnessRun.createOutput.mock.calls[2]![0]).toMatchObject({ mime: 'image/png', bytes: PNG_B })
    expect(harnessRun.sealPagePreviewOutput.mock.calls[0]![0]).toMatchObject({
      revision_ref: OPERATION.revision_id,
      mime: 'image/png',
      size_bytes: PNG_A.byteLength,
      evidence: { page: 1, page_count: 2, dpi: DECK_PAGE_RASTER_DPI, rasterised_from: 'pdf' },
    })
  })

  it('keeps the deck successful and records the diagnosis when rasterising fails', async () => {
    const failure = { code: 'DECK_PAGE_RASTER_TOOL_MISSING', message: 'pdftoppm is missing' }
    const harnessRun = harness({ raster: async () => ({ pages: [], failure }) })
    const result = await harnessRun.run('presentation')

    expect(result).toEqual({ status: 'succeeded', success: true })
    expect(harnessRun.sealPagePreviewOutput).not.toHaveBeenCalled()
    expect(harnessRun.failOutput).not.toHaveBeenCalled()
    expect(harnessRun.sealOutput.mock.calls.map(([input]) => input.format)).toEqual(['pdf', 'pptx'])
    // The diagnosis rides in the revision's pdf output evidence_json.
    expect(harnessRun.sealOutput.mock.calls[0]![0].evidence).toEqual({
      renderer: 'fixture',
      page_raster: failure,
    })
    // Only the two primary outputs were stored; no png bytes were written.
    expect(harnessRun.createOutput).toHaveBeenCalledTimes(2)
  })

  it('rasterises only the first page of a document and seals it before the pdf slot', async () => {
    const raster = vi.fn(async (_pdf: Buffer, _deps?: unknown, _firstPageOnly?: boolean) => ({
      pages: [PNG_A],
      failure: null,
    }))
    const harnessRun = harness({ raster })
    const result = await harnessRun.run('document')

    expect(result).toEqual({ status: 'succeeded', success: true })
    expect(raster).toHaveBeenCalledTimes(1)
    expect(raster.mock.calls[0]![2]).toBe(true)
    expect(harnessRun.sealPagePreviewOutput).toHaveBeenCalledTimes(1)
    expect(harnessRun.sealPagePreviewOutput.mock.calls[0]![0]).toMatchObject({
      role: 'slide-page-001',
      mime: 'image/png',
      evidence: { page: 1, page_count: 1, rasterised_from: 'pdf' },
    })
    // The card stops polling at the pdf seal's terminal ready, so the preview must come first.
    expect(harnessRun.sealPagePreviewOutput.mock.invocationCallOrder[0]!).toBeLessThan(
      harnessRun.sealOutput.mock.invocationCallOrder[0]!
    )
    // Phase timings ride into the pdf slot's existing evidence_json (10.28).
    const pdfEvidence = harnessRun.sealOutput.mock.calls[0]![0].evidence as Record<string, unknown>
    expect(pdfEvidence.renderer).toBe('fixture')
    expect(Object.keys(pdfEvidence.phase_ms as object).sort()).toEqual(
      ['claim_to_render_ms', 'pdf_asset_ms', 'png_asset_ms', 'png_bytes', 'png_seal_ms', 'raster_ms', 'render_ms'].filter(
        (key) => key !== 'claim_to_render_ms' || (pdfEvidence.phase_ms as Record<string, unknown>).claim_to_render_ms !== undefined
      )
    )
    // The preview is stored before the primary pdf asset is uploaded (not only sealed before the pdf seal).
    expect(harnessRun.createOutput.mock.calls[0]![0]).toMatchObject({ mime: 'image/png', bytes: PNG_A })
    expect(harnessRun.createOutput.mock.calls[1]![0]).toMatchObject({ mime: 'application/pdf' })
  })

  it('emits one preview-ready signal after the png seal and never for a presentation', async () => {
    const doc = harness({ raster: async () => ({ pages: [PNG_A], failure: null }) })
    await doc.run('document')
    expect(doc.emitPreviewReady).toHaveBeenCalledTimes(1)
    expect(doc.emitPreviewReady.mock.calls[0]![1]).toMatchObject({
      tenant_id: OPERATION.tenant_id,
      operation_id: OPERATION.id,
      revision_id: OPERATION.revision_id,
      artifact_public_id: 'art_deck',
    })
    expect(doc.sealPagePreviewOutput.mock.invocationCallOrder[0]!).toBeLessThan(
      doc.emitPreviewReady.mock.invocationCallOrder[0]!
    )
    expect(doc.emitPreviewReady.mock.invocationCallOrder[0]!).toBeLessThan(
      doc.sealOutput.mock.invocationCallOrder[0]!
    )
    const deck = harness({ raster: async () => ({ pages: [PNG_A, PNG_B], failure: null }) })
    await deck.run('presentation')
    expect(deck.emitPreviewReady).not.toHaveBeenCalled()
    const noPreview = harness({ raster: async () => ({ pages: [], failure: { code: 'DECK_PAGE_RASTER_FAILED', message: 'x' } }) })
    await noPreview.run('document')
    expect(noPreview.emitPreviewReady).not.toHaveBeenCalled()
  })

  it('does not fail the render when the signal cannot be written', async () => {
    const doc = harness({ raster: async () => ({ pages: [PNG_A], failure: null }), emitFails: true })
    const result = await doc.run('document')
    expect(result).toEqual({ status: 'succeeded', success: true })
    expect(doc.sealOutput).toHaveBeenCalled()
    expect(doc.failOutput).not.toHaveBeenCalled()
  })

  it('fits the document first page to the card with one first-page pdftoppm call', async () => {
    const fake = fakePdftoppm({ pages: 1 })
    const result = await rasteriseDeckPages(PDF_BYTES, { run: fake.run }, true)
    expect(result.failure).toBeNull()
    expect(fake.calls).toEqual([
      {
        file: DECK_PDFTOPPM_BIN,
        args: ['-png', '-scale-to', '400', '-f', '1', '-l', '1', expect.stringContaining('deck.pdf'), expect.stringContaining('page')],
      },
    ])
  })

})
