/**
 * The shape (width / height) of the pictures this browser has seen, by asset id. A shape never changes, and the first
 * one known stays: a picture that was placed must not be placed again by a value that differs in the last pixel.
 */
const ratios = new Map<string, number>()

/** Holds the place of a picture nobody has measured yet: the shape of a phone photo. */
export const UNKNOWN_IMAGE_RATIO = 0.75

export function rememberImageRatio(assetId: string, width: number, height: number): void {
  if (!ratios.has(assetId) && width > 0 && height > 0) ratios.set(assetId, width / height)
}

export function imageRatio(file: { assetId: string; thumbnail?: { width: number; height: number } | null }): number {
  if (file.thumbnail) rememberImageRatio(file.assetId, file.thumbnail.width, file.thumbnail.height)
  return ratios.get(file.assetId) ?? UNKNOWN_IMAGE_RATIO
}

/** The size of a picture behind an object URL, orientation applied; null when the browser cannot show it. */
export async function readImageSize(url: string): Promise<{ width: number; height: number } | null> {
  const image = new Image()
  image.src = url
  await image.decode?.().catch(() => undefined)
  return image.naturalWidth > 0 ? { width: image.naturalWidth, height: image.naturalHeight } : null
}
