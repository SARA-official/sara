import type { PreparedObjectMailboxAccess } from '../../services/prepared-metadata/PreparedObjectReadService'
import { createHash } from 'node:crypto'
import { ArtifactTemplateError, type PresentationNativeTemplate } from './presentationTemplate'
import { defaultReadAsset, defaultWriteAsset, MASTER_PDF_MAX_BYTES, type MasterIntakeAssetReader, type MasterIntakeAssetWriter } from './masterIntake'
import { convertPotxToPptx, extractNativePptxCatalogue } from './nativePptxCatalogue'

/** Saving a new native block verifies actor access and takes geometry from the package. */
export async function validateNativeTemplateSource(input: {
  tenantId: string; userId: string; native: PresentationNativeTemplate; mailboxAccess: PreparedObjectMailboxAccess
}): Promise<PresentationNativeTemplate> {
  const source = await defaultReadAsset({ tenantId: input.tenantId, userId: input.userId,
    assetId: input.native.pptx_asset_id, assetVersionId: input.native.pptx_asset_version_id, mailboxAccess: input.mailboxAccess })
  if (!source) throw new ArtifactTemplateError('TEMPLATE_NOT_FOUND', 'Die PowerPoint-Vorlage ist für Sie nicht verfügbar.')
  if (source.bytes.length > MASTER_PDF_MAX_BYTES) throw new ArtifactTemplateError('TEMPLATE_INVALID', 'Die PowerPoint-Vorlage darf höchstens 50 MB groß sein.')
  if (createHash('sha256').update(source.bytes).digest('hex') !== input.native.sha256) throw new ArtifactTemplateError('TEMPLATE_INVALID', 'Die gespeicherte PowerPoint-Vorlage stimmt nicht mit dem geprüften Dateiinhalt überein.')
  let catalogue: PresentationNativeTemplate['catalogue']
  try { catalogue = await extractNativePptxCatalogue(source.bytes) }
  catch { throw new ArtifactTemplateError('TEMPLATE_INVALID', 'Die Datei konnte nicht als native PowerPoint-Vorlage gelesen werden.') }
  return { ...input.native, catalogue: { ...catalogue,
    layouts: catalogue.layouts.map((layout) => {
      const supplied = input.native.catalogue.layouts.find((candidate) => candidate.id === layout.id)
      return { ...layout, purpose: supplied?.purpose ?? layout.purpose, enabled: supplied?.enabled ?? layout.enabled }
    }),
  } }
}

/** Same scoped DAM read/write boundary as raster master intake; no host renderer is invoked. */
export async function nativePptxIntake(input: {
  tenantId: string
  userId: string
  pptxAssetId: string
  mailboxAccess: PreparedObjectMailboxAccess
}, deps: { readAsset?: MasterIntakeAssetReader; writeAsset?: MasterIntakeAssetWriter } = {}): Promise<PresentationNativeTemplate> {
  const source = await (deps.readAsset ?? defaultReadAsset)({
    tenantId: input.tenantId, userId: input.userId, assetId: input.pptxAssetId, mailboxAccess: input.mailboxAccess,
  })
  if (!source) throw new ArtifactTemplateError('TEMPLATE_NOT_FOUND', 'Die PowerPoint-Vorlage ist nicht verfügbar.')
  if (source.bytes.length > MASTER_PDF_MAX_BYTES) throw new ArtifactTemplateError('TEMPLATE_INVALID', 'Die PowerPoint-Vorlage darf höchstens 50 MB groß sein.')
  if (!/\.(potx|pptx)$/i.test(source.filename ?? '')) throw new ArtifactTemplateError('TEMPLATE_INVALID', 'Laden Sie eine PowerPoint-Vorlage als .potx oder .pptx hoch.')
  let bytes: Buffer
  let catalogue: PresentationNativeTemplate['catalogue']
  try {
    bytes = await convertPotxToPptx(source.bytes)
    catalogue = await extractNativePptxCatalogue(bytes)
  } catch {
    throw new ArtifactTemplateError('TEMPLATE_INVALID', 'Die Datei konnte nicht als native PowerPoint-Vorlage gelesen werden.')
  }
  if (!catalogue.layouts.some((layout) => layout.enabled && layout.kind !== 'cover')) {
    throw new ArtifactTemplateError('TEMPLATE_INVALID', 'Die Vorlage enthält kein nutzbares Inhaltslayout mit Textplatzhaltern.')
  }
  // Store a dedicated package snapshot so a later replacement of the upload cannot alter a pin.
  const filename = (source.filename ?? 'template.pptx').replace(/\.(potx|pptx)$/i, '.pptx')
  const written = await (deps.writeAsset ?? defaultWriteAsset)({
    tenantId: input.tenantId, userId: input.userId, filename,
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', bytes,
    readOnly: true,
    title: `PowerPoint template: ${filename}`, description: 'Native presentation template package; masters, layouts and theme preserved.',
  })
  if (!written.asset_version_id) throw new ArtifactTemplateError('TEMPLATE_INVALID', 'Die gespeicherte PowerPoint-Dateiversion konnte nicht bestimmt werden.')
  return { pptx_asset_id: written.asset_id, pptx_asset_version_id: written.asset_version_id,
    sha256: createHash('sha256').update(bytes).digest('hex'), catalogue }
}
