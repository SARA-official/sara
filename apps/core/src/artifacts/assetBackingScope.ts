import { sql, type RawBuilder } from 'kysely'
import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'

const ARTIFACT_RENDER_OUTPUT_AUDIT_SOURCE = 'artifact_render_worker'

/** Renderer provenance is server-written. Main files are readable by their owner through the
 * ordinary asset reader; rendered slide images remain backing, not independent documents.
 * An absent actor never opens an owner-private render, including when artifact RLS hides its
 * output binding. Existing tenant, mailbox, consent and deletion checks remain at each reader. */
export function artifactRenderBackingExclusionPredicate(
  assetId: string | RawBuilder<unknown>,
  actorUserId: string | null = getDatabaseTenantContext()?.userId ?? null
): RawBuilder<boolean> {
  const assetReference = typeof assetId === 'string' ? sql.ref(assetId) : assetId
  // Both marker checks use the same current, RLS-filtered source relation. Read it once;
  // keep the version/owner/output EXISTS checks conditional on renderer provenance.
  return sql<boolean>`(SELECT NOT (
    (EXISTS (
      SELECT 1 FROM public.asset_versions artifact_version
      WHERE artifact_version.asset_id = ${assetReference}
        AND artifact_version.metadata ->> 'source' = ${ARTIFACT_RENDER_OUTPUT_AUDIT_SOURCE}
    ) OR artifact_source_flags.rendered) AND (
      NOT EXISTS (SELECT 1 FROM public.assets artifact_owner
        WHERE artifact_owner.id = ${assetReference} AND artifact_owner.owner_id = ${actorUserId}::uuid)
      OR artifact_source_flags.slide
      OR EXISTS (SELECT 1 FROM public.artifact_output slide_output
        JOIN public.asset_versions slide_version ON slide_version.id = slide_output.asset_version_id
        WHERE slide_version.asset_id = ${assetReference} AND slide_output.role LIKE 'slide-page-%')
    )
  ) FROM (
    SELECT COALESCE(bool_or(split_part(artifact_source.source_object_id, ':', 1) = 'artifact_render'), false) AS rendered,
      COALESCE(bool_or(artifact_source.source_object_id LIKE 'artifact_render:%:png:slide-page-%'), false) AS slide
    FROM public.asset_sources artifact_source
    WHERE artifact_source.asset_id = ${assetReference} AND artifact_source.source_provider = 'sara'
  ) artifact_source_flags)`
}
