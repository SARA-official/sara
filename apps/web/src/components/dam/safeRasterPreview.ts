import { getApiBaseUrl } from '@/lib/api-config'
import type { AssetFile } from '@/lib/api/assets'

/** Only Core's exact file route may receive credentials when rendering a supplied preview URL. */
export function trustedCoreAssetFileUrl(url: string | null, assetId: string): string | null {
  if (!url || typeof window === 'undefined') return null
  try {
    const parsed = new URL(url, window.location.origin)
    return parsed.origin === new URL(getApiBaseUrl(), window.location.origin).origin &&
      parsed.pathname === `/api/assets/${encodeURIComponent(assetId)}/file`
      ? parsed.href
      : null
  } catch {
    return null
  }
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]

function readHeader(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
    reader.onerror = () => reject(reader.error)
    reader.readAsArrayBuffer(blob.slice(0, 12))
  })
}

/** Accept only raster bytes matching the asset's declared PNG/JPEG/WebP type before creating a blob URL. */
export async function safeRasterPreviewBlob(
  file: AssetFile,
  assetMime: string
): Promise<Blob | null> {
  if (!/^(image\/png|image\/jpeg|image\/webp)$/i.test(assetMime)) return null
  const header = await readHeader(file.blob)
  const png =
    header.length >= PNG_SIGNATURE.length &&
    PNG_SIGNATURE.every((byte, index) => header[index] === byte)
  const jpeg = header.length >= 3 && header[0] === 255 && header[1] === 216 && header[2] === 255
  const webp =
    header.length >= 12 &&
    header[0] === 82 &&
    header[1] === 73 &&
    header[2] === 70 &&
    header[3] === 70 &&
    header[8] === 87 &&
    header[9] === 69 &&
    header[10] === 66 &&
    header[11] === 80
  const mime = assetMime.toLowerCase()
  if (
    (mime === 'image/png' && !png) ||
    (mime === 'image/jpeg' && !jpeg) ||
    (mime === 'image/webp' && !webp)
  )
    return null
  return file.blob.slice(0, file.blob.size, mime)
}
