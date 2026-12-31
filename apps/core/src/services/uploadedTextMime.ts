/** Content type of an uploaded CSV, TSV or TXT file that is not valid UTF-8. */
import { resolveAssetTextExtractionSupport } from './assetTextExtraction'
import { createNonUtf8TextCheck, type NonUtf8Encoding } from './textEncoding'

const normalized = (mime: string | null | undefined) => (mime || '').split(';', 1)[0]!.trim().toLowerCase()

/** A check only for files that arrive as CSV, TSV or TXT; every other upload is sniffed as before. */
export function nonUtf8CheckFor(mimeHint: string | null | undefined, filename: string | null | undefined) {
  const { format } = resolveAssetTextExtractionSupport({ mime: normalized(mimeHint), filename })
  return format === 'csv' || format === 'tsv' || format === 'txt' ? createNonUtf8TextCheck() : null
}

/** A recognised binary signature wins, except the MPEG frame that UTF-16's byte order mark imitates. */
export function uploadedTextMime(
  detected: string | null,
  encoding: NonUtf8Encoding | null | undefined,
  mimeHint: string | null | undefined
): string | null {
  if (!encoding || (detected && !(detected === 'audio/mpeg' && encoding !== 'windows-1252'))) return detected
  const hinted = normalized(mimeHint)
  return hinted.startsWith('text/') ? hinted : 'text/plain'
}
