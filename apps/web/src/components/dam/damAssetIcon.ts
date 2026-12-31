import type { IconName } from '@/design-system'

/** The registry glyph of a file, by its coarse type and, for tables, its MIME type. */
export function damAssetIcon(asset: { type?: string | null; mime?: string | null }): IconName {
  const mime = asset.mime ?? ''
  if (asset.type === 'image') return 'entity.image'
  if (asset.type === 'audio') return 'entity.audio'
  if (asset.type === 'video') return 'entity.video'
  if (/spreadsheet|excel|sheet/.test(mime)) return 'entity.spreadsheet'
  return 'entity.file'
}
