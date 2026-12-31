/**
 * PPW-402 render output validation — bounded container checks the executor runs on every
 * `RenderedBytes` before any upload (contract 2: "validate (mime/size/PNG-Signatur/
 * OOXML-Struktur)"). Deep OOXML structure validation belongs to the format validators (S6/S7);
 * this seam refuses anything that is not even the right container, so corrupt bytes never reach
 * `asset_versions` and never get sealed (K2). Pure module: no database, no environment reads —
 * the executor passes the configured byte bound in.
 */
import type { OutputFormat } from '../types'

/** Expected MIME per format; anything else the adapter returns is refused. */
export const MIME_BY_FORMAT: Record<OutputFormat, readonly string[]> = {
  svg: ['image/svg+xml'],
  png: ['image/png'],
  pdf: ['application/pdf'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const ZIP_LOCAL_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04])
const ZIP_CENTRAL_MAGIC = 0x02014b50
const ZIP_EOCD_MAGIC = 0x06054b50
const OOXML_CONTENT_TYPES_ENTRY = '[Content_Types].xml'
/** The root part each OOXML vocabulary names (ECMA-376); absence means a non-conforming package. */
const OOXML_REQUIRED_ENTRY_BY_FORMAT: Partial<Record<OutputFormat, string>> = {
  docx: 'word/document.xml',
  pptx: 'ppt/presentation.xml',
  xlsx: 'xl/workbook.xml',
}

/** Returns null when the bytes may be uploaded, otherwise the refusal reason. */
export function validateRenderedOutput(
  format: OutputFormat,
  buffer: Buffer,
  mime: string,
  maxBytes: number
): string | null {
  if (buffer.byteLength === 0) return `${format} output is empty`
  if (buffer.byteLength > maxBytes) {
    return `${format} output is ${buffer.byteLength} bytes, above the ${maxBytes} bound`
  }
  if (!MIME_BY_FORMAT[format].includes(mime)) {
    return `${format} output must carry mime ${MIME_BY_FORMAT[format].join(' or ')}, got "${mime}"`
  }
  switch (format) {
    case 'png':
      if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png output lacks the PNG signature'
      return null
    case 'pdf':
      if (!buffer.subarray(0, 5).toString('latin1').startsWith('%PDF-')) {
        return 'pdf output lacks the %PDF- header'
      }
      return null
    case 'svg': {
      const head = buffer.subarray(0, 4096).toString('utf8')
      if (!head.trimStart().startsWith('<') || !head.includes('<svg')) {
        return 'svg output is not an <svg> document'
      }
      if (!buffer.toString('utf8').includes('</svg>')) {
        return 'svg output is truncated (no closing </svg>)'
      }
      return null
    }
    case 'docx':
    case 'pptx':
    case 'xlsx': {
      const entryNames = listZipEntryNames(buffer)
      if (entryNames === null) return `${format} output is not a readable ZIP package`
      if (!entryNames.includes(OOXML_CONTENT_TYPES_ENTRY)) {
        return `${format} output misses ${OOXML_CONTENT_TYPES_ENTRY}`
      }
      const requiredPart = OOXML_REQUIRED_ENTRY_BY_FORMAT[format]
      if (requiredPart && !entryNames.includes(requiredPart)) {
        return `${format} output misses the OOXML root part ${requiredPart}`
      }
      return null
    }
  }
}

/**
 * Names from the ZIP central directory (EOCD `PK\x05\x06`, scanned in the final 64 KiB comment
 * area). No decompression — container topology only; null when the package cannot be read.
 */
export function listZipEntryNames(buffer: Buffer): string[] | null {
  if (buffer.length < 22 || !buffer.subarray(0, 4).equals(ZIP_LOCAL_MAGIC)) return null
  let eocd = -1
  const scanStart = Math.max(0, buffer.length - 66_000)
  for (let index = buffer.length - 22; index >= scanStart; index -= 1) {
    if (buffer.readUInt32LE(index) === ZIP_EOCD_MAGIC) {
      eocd = index
      break
    }
  }
  if (eocd < 0) return null
  const entryCount = buffer.readUInt16LE(eocd + 10)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  const names: string[] = []
  let cursor = centralOffset
  for (let entry = 0; entry < entryCount; entry += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== ZIP_CENTRAL_MAGIC) {
      return null
    }
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    if (cursor + 46 + nameLength > buffer.length) return null
    names.push(buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8'))
    cursor += 46 + nameLength + extraLength + commentLength
  }
  return names
}
