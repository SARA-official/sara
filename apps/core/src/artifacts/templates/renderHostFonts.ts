/**
 * Which font families the render host really has.
 *
 * A presentation template names fonts by family. The PDF (and the preview) is drawn by Chromium on
 * this host: a family that is not installed here is silently replaced by fontconfig. The template
 * editor therefore offers only the families measured here and says so when the stored family is
 * not among them. The PPTX only carries the family NAME; PowerPoint uses it when the viewer's
 * machine has it.
 *
 * Measured with fontconfig's `fc-list` (argument array, no shell), once per process and again
 * after `RENDER_HOST_FONTS_TTL_MS`. A missing or failing `fc-list` answers `state: 'unknown'` —
 * never an empty list presented as "no fonts".
 *
 * The measurement is made by the process that answers the request (the API). Rendering of decks
 * runs in the worker; on a host where API and worker share the machine (Demo) the two are the
 * same font set. `SARA_FC_LIST_PATH` names another binary.
 */
import { spawn } from 'node:child_process'

export const RENDER_HOST_FONTS_TTL_MS = 10 * 60 * 1000
const FC_LIST_TIMEOUT_MS = 5_000
const FC_LIST_MAX_OUTPUT_BYTES = 512 * 1024
/** The record's own rule for a family name (`presentationTemplate.ts`, `fontFamilySchema`). */
const TEMPLATE_FONT_FAMILY = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/

export type RenderHostFonts =
  | { state: 'measured'; families: string[]; measured_at: string }
  | { state: 'unknown'; families: null; measured_at: null; reason: string }

/**
 * `fc-list --format '%{family}\n'` prints one line per font file; a line can hold several names of
 * the same family, comma separated, the first being the canonical one. Only names a template may
 * store are kept; emoji and symbol-only families are of no use as a slide font.
 */
export function parseFcListFamilies(output: string): string[] {
  const families = new Set<string>()
  for (const line of output.split('\n')) {
    const name = line.split(',', 1)[0]?.trim() ?? ''
    if (!TEMPLATE_FONT_FAMILY.test(name)) continue
    if (/emoji|symbol|dingbat/i.test(name)) continue
    families.add(name)
  }
  return [...families].sort((left, right) => left.localeCompare(right, 'en'))
}

export type FcListRunner = () => Promise<string>

const runFcList: FcListRunner = () =>
  new Promise((resolve, reject) => {
    const binary = process.env.SARA_FC_LIST_PATH || 'fc-list'
    const child = spawn(binary, ['--format', '%{family}\\n'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const chunks: Buffer[] = []
    let size = 0
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${binary} did not answer within ${FC_LIST_TIMEOUT_MS} ms`))
    }, FC_LIST_TIMEOUT_MS)
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > FC_LIST_MAX_OUTPUT_BYTES) {
        child.kill('SIGKILL')
        return
      }
      chunks.push(chunk)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(`${binary} ended with code ${code ?? 'null'}`))
        return
      }
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
  })

let cached: { at: number; value: RenderHostFonts } | null = null

export async function measureRenderHostFonts(
  options: { run?: FcListRunner; now?: () => number; fresh?: boolean } = {}
): Promise<RenderHostFonts> {
  const now = options.now ?? Date.now
  if (!options.fresh && cached && now() - cached.at < RENDER_HOST_FONTS_TTL_MS) return cached.value
  let value: RenderHostFonts
  try {
    const families = parseFcListFamilies(await (options.run ?? runFcList)())
    value =
      families.length > 0
        ? { state: 'measured', families, measured_at: new Date(now()).toISOString() }
        : {
            state: 'unknown',
            families: null,
            measured_at: null,
            reason: 'fc-list named no usable font family',
          }
  } catch (error) {
    value = {
      state: 'unknown',
      families: null,
      measured_at: null,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
  cached = { at: now(), value }
  return value
}

/** Test seam: forget the cached measurement. */
export function resetRenderHostFontsCache(): void {
  cached = null
}
