import { request } from 'node:http'
import { randomUUID } from 'node:crypto'

export const NATIVE_PRESENTATION_GOTENBERG_DEFAULT_URL = 'http://127.0.0.1:53000'
const CONVERSION_TIMEOUT_MS = 180_000
export const MAX_NATIVE_PRESENTATION_BYTES = 24 * 1024 * 1024
export type NativePresentationOfficeFormat = 'ppt' | 'pptx' | 'pps' | 'ppsx' | 'potx'
const OFFICE_MIME: Readonly<Record<NativePresentationOfficeFormat, string>> = {
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pps: 'application/vnd.ms-powerpoint',
  ppsx: 'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
  potx: 'application/vnd.openxmlformats-officedocument.presentationml.template',
}

/** This is a local document service. Never resolve a remote host or send ambient credentials. */
export function normalizeGotenbergUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        url.username || url.password || url.search || url.hash || url.pathname !== '/') return null
    // Pin localhost to the literal loopback address: DNS and redirects cannot change the target.
    if (url.hostname === 'localhost') url.hostname = '127.0.0.1'
    return url.origin
  } catch { return null }
}

export class NativePresentationPdfError extends Error {
  readonly code = 'NATIVE_PRESENTATION_PDF_FAILED'
  constructor() {
    super('PDF and slide previews could not be created by the local conversion service. The PowerPoint file is available; generate the presentation again to retry.')
    this.name = 'NativePresentationPdfError'
  }
}

/** One conversion, fixed multipart filename, no redirects, bounded bytes and total elapsed time. */
export async function convertNativePresentationPdf(
  pptx: Buffer,
  serviceUrl: string,
  signal?: AbortSignal,
  officeFormat: NativePresentationOfficeFormat = 'pptx'
): Promise<Buffer> {
  const origin = normalizeGotenbergUrl(serviceUrl)
  if (!origin || signal?.aborted || !Object.hasOwn(OFFICE_MIME, officeFormat) || pptx.length > MAX_NATIVE_PRESENTATION_BYTES) throw new NativePresentationPdfError()
  const boundary = `sara-native-presentation-${randomUUID()}`
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="deck.${officeFormat}"\r\nContent-Type: ${OFFICE_MIME[officeFormat]}\r\n\r\n`)
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
  return new Promise<Buffer>((resolve, reject) => {
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    const timer = setTimeout(abort, CONVERSION_TIMEOUT_MS)
    let settled = false
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort) }
    const fail = () => {
      if (settled) return
      settled = true
      controller.abort()
      cleanup()
      reject(new NativePresentationPdfError())
    }
    const req = request(new URL('/forms/libreoffice/convert', origin), {
      method: 'POST', signal: controller.signal,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': head.length + pptx.length + tail.length },
    }, (response) => {
      if (response.statusCode !== 200) { response.destroy(); fail(); return }
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_NATIVE_PRESENTATION_BYTES) { response.destroy(); req.destroy(); fail(); return }
        chunks.push(chunk)
      })
      response.on('error', fail)
      response.on('aborted', fail)
      response.on('end', () => {
        if (settled) return
        cleanup()
        const pdf = Buffer.concat(chunks)
        if (pdf.subarray(0, 5).toString('ascii') !== '%PDF-') { fail(); return }
        settled = true
        resolve(pdf)
      })
    })
    req.on('error', fail)
    req.write(head)
    req.write(pptx)
    req.end(tail)
  })
}
