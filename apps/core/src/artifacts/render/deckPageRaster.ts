/**
 * Deck page raster (G1): every page of a FINISHED presentation PDF becomes one PNG preview, so the
 * web card can page through slide images without a browser PDF viewer.
 *
 * Two boundaries hold here, both copied from `artifacts/templates/masterIntake.ts` (the sibling
 * that rasterises an uploaded template PDF with the same host tool):
 *  - the rasteriser is `/usr/bin/pdftoppm` through `execFile` with an ABSOLUTE path and no shell,
 *    and every argument is fixed here — nothing comes from the deck source, so there is no
 *    argument-injection surface;
 *  - the temp dir is ours: created with `mkdtemp`, written, listed, read, removed in `finally`.
 *
 * This is a PREVIEW path and it must never decide whether a deck succeeds. A missing tool, a
 * non-zero exit or an unreadable page comes back as a `failure` diagnosis (persisted into the pdf
 * output slot's `evidence_json` by the caller) and ZERO pages — the deck still seals pdf and pptx.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 110 dpi. A deck page is 960×540 pt = 13.33×7.5 in, so 110 dpi yields ~1467×825 px: sharp for a
 * full-width card on a laptop display while staying near half the PNG bytes per page the 150 dpi
 * master intake writes. Preview only — the print and download paths keep the PDF.
 */
export const DECK_PAGE_RASTER_DPI = 110

/**
 * A document card shows its first page at ~94×134 CSS px; an iPhone at DPR 3 needs ~282×402 device
 * px. `pdftoppm -scale-to` fits the LONG side of the page to this many pixels (aspect kept), so an
 * A4 page becomes ~283×400 instead of the 911×1288 the deck dpi would write (10.28). Document first
 * page only; presentations keep `DECK_PAGE_RASTER_DPI`.
 */
export const DOCUMENT_PREVIEW_LONG_SIDE_PX = 400

/** The host's poppler rasteriser. Absolute path: no shell, no PATH search (masterIntake rule). */
export const DECK_PDFTOPPM_BIN = '/usr/bin/pdftoppm'

/**
 * Ceiling on registered preview pages. Every page is a stored asset version, so an unbounded deck
 * would turn one render into unbounded storage. Exceeding it is NOT a partial success: no page is
 * registered and the diagnosis names the count, so nothing silently truncates the deck (rule 1).
 */
export const DECK_PAGE_RASTER_MAX_PAGES = 60

export interface DeckPageRasterDeps {
  /** Runs a host tool without a shell; the default is `child_process.execFile`. Test seam. */
  run?: (file: string, args: readonly string[]) => Promise<{ stdout: string; stderr: string }>
  /** Test seam for the temp root; the default is `os.tmpdir()`. */
  tmpRoot?: () => string
}

export interface DeckPageRasterFailure {
  code:
    | 'DECK_PAGE_RASTER_TOOL_MISSING'
    | 'DECK_PAGE_RASTER_FAILED'
    | 'DECK_PAGE_RASTER_EMPTY'
    | 'DECK_PAGE_RASTER_TOO_MANY_PAGES'
  message: string
  /** Bounded diagnostics; never raw renderer noise. */
  page_count?: number
  max_pages?: number
}

/** Either every page came back, or none did plus one diagnosis. There is no partial shape. */
export type DeckPageRasterResult =
  | { pages: Buffer[]; failure: null }
  | { pages: Buffer[]; failure: DeckPageRasterFailure }

/** `slide-page-001`: 1-based, zero-padded to three digits so lexical order == page order. */
export function deckPageRole(pageNumber: number): string {
  return `slide-page-${String(pageNumber).padStart(3, '0')}`
}

const defaultRun: NonNullable<DeckPageRasterDeps['run']> = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { shell: false, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }))
          return
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      }
    )
  })

/** `page-1.png` and `page-10.png` must sort by page number, not lexicographically. */
function rasterPageNumber(filename: string): number {
  const match = /-([0-9]+)\.png$/i.exec(filename)
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER
}

/**
 * Rasterises the finished PDF bytes of one deck into one PNG per page, in page order. Never throws:
 * every failure becomes the `failure` diagnosis of the result, because a preview is never a reason
 * to fail a deck.
 */
export async function rasteriseDeckPages(
  pdfBytes: Buffer,
  deps: DeckPageRasterDeps = {},
  firstPageOnly = false
): Promise<DeckPageRasterResult> {
  const run = deps.run ?? defaultRun
  const tmpRoot = deps.tmpRoot ?? tmpdir
  let workDir: string | null = null
  try {
    workDir = await mkdtemp(join(tmpRoot(), 'sara-deck-raster-'))
    const pdfPath = join(workDir, 'deck.pdf')
    await writeFile(pdfPath, pdfBytes)
    // The prefix is absolute inside the work dir: pdftoppm writes next to it, so a bare stem would
    // scatter the rasters into the process cwd instead of the dir we clean up.
    const prefix = join(workDir, 'page')
    try {
      // A document card previews its first page only (`-f 1 -l 1`) at a size fit for the card
      // (`-scale-to`, one pdftoppm call); a deck keeps every page at the deck dpi.
      const sizing = firstPageOnly
        ? ['-scale-to', String(DOCUMENT_PREVIEW_LONG_SIDE_PX), '-f', '1', '-l', '1']
        : ['-r', String(DECK_PAGE_RASTER_DPI)]
      await run(DECK_PDFTOPPM_BIN, ['-png', ...sizing, pdfPath, prefix])
    } catch (error) {
      const code = (error as { code?: unknown }).code
      const stderr = String((error as { stderr?: unknown }).stderr ?? '')
      if (code === 'ENOENT') {
        return {
          pages: [],
          failure: {
            code: 'DECK_PAGE_RASTER_TOOL_MISSING',
            message: `${DECK_PDFTOPPM_BIN} is not installed on this host; the deck is complete, only the slide previews are missing.`,
          },
        }
      }
      return {
        pages: [],
        failure: {
          code: 'DECK_PAGE_RASTER_FAILED',
          message: `pdftoppm could not rasterise the finished deck PDF; the deck is complete, only the slide previews are missing. ${stderr.slice(0, 300)}`.trim(),
        },
      }
    }
    const written = (await readdir(workDir))
      .filter((name) => name.startsWith('page-') && name.toLowerCase().endsWith('.png'))
      .sort((left, right) => rasterPageNumber(left) - rasterPageNumber(right))
    if (written.length === 0) {
      return {
        pages: [],
        failure: {
          code: 'DECK_PAGE_RASTER_EMPTY',
          message:
            'pdftoppm reported success but wrote no page image; the deck is complete, only the slide previews are missing.',
        },
      }
    }
    if (written.length > DECK_PAGE_RASTER_MAX_PAGES) {
      return {
        pages: [],
        failure: {
          code: 'DECK_PAGE_RASTER_TOO_MANY_PAGES',
          message: `the deck has ${written.length} pages, more than the ${DECK_PAGE_RASTER_MAX_PAGES} slide previews one render registers; none were registered rather than a truncated set.`,
          page_count: written.length,
          max_pages: DECK_PAGE_RASTER_MAX_PAGES,
        },
      }
    }
    const pages: Buffer[] = []
    for (const name of written) pages.push(await readFile(join(workDir, name)))
    return { pages, failure: null }
  } catch (error) {
    return {
      pages: [],
      failure: {
        code: 'DECK_PAGE_RASTER_FAILED',
        message: `the slide previews could not be written: ${
          error instanceof Error ? error.message : String(error)
        }`.slice(0, 400),
      },
    }
  } finally {
    if (workDir !== null) await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
