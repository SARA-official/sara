/**
 * `templateZip` is the ONE place this code obtains `jszip`. Core declares the same 3.10.2
 * implementation that was previously available only through pptxgenjs's dependency scope. That
 * keeps resolution explicit under pnpm and gives this package one stable ZIP reader for uploaded
 * and generated Office files.
 */
import JSZip from 'jszip'

/** The parts of the jszip API an OOXML package read/write actually uses. Structural on purpose. */
export interface TemplateZipFile {
  /** Directory entries exist too and have no content; callers filter on `dir`. */
  dir: boolean
  async(type: 'string'): Promise<string>
  async(type: 'nodebuffer'): Promise<Buffer>
  async(type: 'uint8array'): Promise<Uint8Array>
}

export interface TemplateZipInstance {
  files: Record<string, TemplateZipFile>
  file(path: string, content: string | Buffer | Uint8Array): TemplateZipInstance
  generateAsync(options: {
    type: 'nodebuffer'
    compression?: 'STORE' | 'DEFLATE'
  }): Promise<Buffer>
}

export interface TemplateZipStatic {
  /** jszip's module export is the CONSTRUCTOR; an empty package is written from a new instance. */
  new (): TemplateZipInstance
  loadAsync(
    data: Buffer | Uint8Array | string,
    options?: { type?: string }
  ): Promise<TemplateZipInstance>
}

/** Raised when an Office ZIP package cannot be read; the intake maps it to one plain sentence. */
export class TemplateZipUnavailableError extends Error {
  readonly cause: unknown

  constructor(message: string, cause: unknown) {
    super(message)
    this.name = 'TemplateZipUnavailableError'
    this.cause = cause
  }
}

let cached: TemplateZipStatic | null = null

/**
 * The explicitly declared JSZip implementation, cached behind the structural API used here.
 */
export function templateZip(): TemplateZipStatic {
  if (cached !== null) return cached
  cached = JSZip as unknown as TemplateZipStatic
  return cached
}

/** Reads an OOXML package (a .pptx is a zip) into an entry map. */
export async function openTemplatePackage(bytes: Buffer): Promise<TemplateZipInstance> {
  try {
    return await templateZip().loadAsync(bytes, { type: 'nodebuffer' })
  } catch (error) {
    if (error instanceof TemplateZipUnavailableError) throw error
    throw new TemplateZipUnavailableError(
      'Die hochgeladene Office-Datei konnte nicht als ZIP-Paket gelesen werden.',
      error
    )
  }
}

/** An empty package to write into (test fixtures; the intake itself only ever reads one). */
export function newTemplatePackage(): TemplateZipInstance {
  return new (templateZip())()
}

/** Test seam: clears the local reference before the next access. */
export function resetTemplateZipCache(): void {
  cached = null
}
