import { assetVersionSourceFingerprint } from '../../AssetVersionSourceIdentity'
import type {
  EmailAttachmentAssetChain,
  EmailAttachmentPreparationSnapshot,
  EmailAttachmentPreparationState,
  EmailAttachmentPreparedAssetReadiness,
  EmailAttachmentPreparedAssetReadinessPort,
  EmailAttachmentSemanticSourceRecord,
} from './EmailAttachmentSemanticSourceContracts'
import { fail } from './EmailAttachmentSemanticSourceIdentity'

const HASH_PATTERN = /^[a-f0-9]{64}$/

export async function resolveEmailAttachmentPreparation(
  source: EmailAttachmentSemanticSourceRecord,
  readiness: EmailAttachmentPreparedAssetReadinessPort
): Promise<EmailAttachmentPreparationSnapshot> {
  if (source.assetChain.state === 'unavailable') {
    return preparationSnapshot(source, 'unavailable', source.assetChain.reason)
  }
  let resolved: EmailAttachmentPreparedAssetReadiness
  try {
    resolved = await readiness.resolve({
      tenantId: source.tenantId,
      assetId: source.assetChain.assetId,
      assetVersionId: source.assetChain.assetVersionId,
      requirement: 'segments',
      sourceFingerprint: assetVersionSourceFingerprint({
        assetVersionId: source.assetChain.assetVersionId,
        versionNumber: source.assetChain.assetVersionNumber,
        checksum: source.assetChain.assetVersionChecksum,
      }),
    })
  } catch (error) {
    // Only the readiness owner's explicit missing-source result is a source outcome.
    // SQL/transport and unknown programming errors must reach the discovery hold boundary.
    if (!(error instanceof Error) || error.message !== 'PREPARED_ASSET_SOURCE_NOT_FOUND') throw error
    return preparationSnapshot(source, 'unavailable', 'prepared_asset_source_unavailable')
  }
  assertReadinessIdentity(source, resolved)
  if (resolved.state === 'ready_reusable') {
    if (
      !resolved.artifactFingerprint ||
      resolved.artifactRefs.length === 0 ||
      source.assetChain.assetVersionTextHash === null ||
      source.assetChain.extractedTextSource === null
    ) {
      fail('EMAIL_ATTACHMENT_READINESS_IDENTITY_MISMATCH')
    }
    if (source.layoutTableState !== 'complete') {
      return preparationSnapshot(
        source,
        'partial_layout_table',
        source.layoutTableState === 'partial'
          ? 'layout_or_table_coverage_partial'
          : 'layout_or_table_coverage_unavailable',
        resolved
      )
    }
    return preparationSnapshot(
      source,
      'ready_reusable',
      'exact_prepared_asset_fixed_point_reused',
      resolved
    )
  }
  return preparationSnapshot(source, resolved.state, contentSafeReason(resolved.reason), resolved)
}

function assertReadinessIdentity(
  source: EmailAttachmentSemanticSourceRecord,
  readiness: EmailAttachmentPreparedAssetReadiness
): void {
  if (source.assetChain.state !== 'available') fail('EMAIL_ATTACHMENT_READINESS_IDENTITY_MISMATCH')
  const expectedFingerprint = assetVersionSourceFingerprint({
    assetVersionId: source.assetChain.assetVersionId,
    versionNumber: source.assetChain.assetVersionNumber,
    checksum: source.assetChain.assetVersionChecksum,
  })
  const identity = readiness.identity
  if (
    identity.tenantId !== source.tenantId ||
    identity.assetId !== source.assetChain.assetId ||
    identity.assetVersionId !== source.assetChain.assetVersionId ||
    identity.assetVersionNumber !== source.assetChain.assetVersionNumber ||
    identity.requirement !== 'segments' ||
    identity.sourceFingerprint !== expectedFingerprint ||
    (readiness.observedSourceFingerprint !== null &&
      readiness.observedSourceFingerprint !== expectedFingerprint)
  ) {
    fail('EMAIL_ATTACHMENT_READINESS_IDENTITY_MISMATCH')
  }
}

function preparationSnapshot(
  source: EmailAttachmentSemanticSourceRecord,
  state: EmailAttachmentPreparationState,
  reason: string,
  readiness?: EmailAttachmentPreparedAssetReadiness
): EmailAttachmentPreparationSnapshot {
  return {
    state,
    reason: contentSafeReason(reason),
    reusedTextSource:
      source.assetChain.state === 'available' ? source.assetChain.extractedTextSource : null,
    artifactRefs: readiness ? [...readiness.artifactRefs] : [],
    artifactFingerprint: readiness?.artifactFingerprint ?? null,
    layoutTableState: source.layoutTableState,
    evidenceLocators: source.evidenceLocators.map((locator) => ({ ...locator })),
  }
}

export function isCompleteCanonicalAssetChain(chain: EmailAttachmentAssetChain): boolean {
  return (
    chain.state === 'available' &&
    (chain.assetVersionChecksum === null || HASH_PATTERN.test(chain.assetVersionChecksum)) &&
    chain.assetVersionTextHash !== null &&
    HASH_PATTERN.test(chain.assetVersionTextHash) &&
    chain.extractedTextSource !== null
  )
}

function contentSafeReason(reason: string): string {
  const normalized = reason
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_:.-]/g, '_')
    .slice(0, 128)
  return normalized || 'attachment_preparation_unavailable'
}
