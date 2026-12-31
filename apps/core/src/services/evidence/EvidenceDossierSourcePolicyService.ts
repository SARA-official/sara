import type { Kysely } from 'kysely'

import { getDatabase } from '../../config/database'
import type { EvidenceDossierReadPolicy, EvidenceSourceSnapshot } from './EvidenceDossierService'

export interface ParsedEvidenceSourceRef {
  kind: string
  id: string
}
export function parseEvidenceSourceRef(value: string): ParsedEvidenceSourceRef | null {
  const separator = value.indexOf(':')
  if (separator < 1 || separator === value.length - 1) return null
  const kind = value.slice(0, separator).trim().toLowerCase()
  const id = value.slice(separator + 1).trim()
  return /^[a-z][a-z0-9_]{1,100}$/.test(kind) && id ? { kind, id } : null
}

async function exists(query: any): Promise<boolean> {
  return Boolean(await query.select('id').limit(1).executeTakeFirst())
}

/**
 * Revalidates dossier source visibility against current tenant ownership,
 * deletion state, and no-AI policy. Unknown reference kinds fail closed.
 */
export class EvidenceDossierSourcePolicyService {
  constructor(private readonly db: Kysely<any> = getDatabase() as any) {}

  policyForTenant(tenantId: string): EvidenceDossierReadPolicy {
    return {
      can_access_source: (snapshot) => this.canAccess(tenantId, snapshot),
    }
  }

  async canAccess(tenantId: string, snapshot: EvidenceSourceSnapshot): Promise<boolean> {
    const parsed = parseEvidenceSourceRef(snapshot.source_ref)
    if (!parsed) return false
    switch (parsed.kind) {
      case 'object_ref':
        return exists(
          this.db
            .selectFrom('object_ref')
            .where('tenant_id', '=', tenantId)
            .where('id', '=', parsed.id)
            .where('deleted_at', 'is', null)
            .where('no_ai_usage', '=', false)
        )
      case 'email_message':
        return exists(
          this.db
            .selectFrom('email_message')
            .where('tenant_id', '=', tenantId)
            .where('id', '=', parsed.id)
            .where('deleted_at', 'is', null)
        )
      case 'email_attachment':
        return exists(
          this.db
            .selectFrom('email_attachment')
            .where('tenant_id', '=', tenantId)
            .where('id', '=', parsed.id)
            .where('deleted_at', 'is', null)
        )
      case 'asset':
        return exists(
          this.db
            .selectFrom('assets')
            .where('tenant_id', '=', tenantId)
            .where('id', '=', parsed.id)
            .where('deleted_at', 'is', null)
            .where('no_ai_usage', '=', false)
        )
      case 'asset_version':
      case 'storage_file':
      case 'extracted_text_state':
        return this.canAccessAssetVersion(tenantId, parsed.id)
      case 'prepared_source_chain':
        return exists(
          this.db
            .selectFrom('prepared_source_chain')
            .where('tenant_id', '=', tenantId)
            .where('id', '=', parsed.id)
            .where('status', '=', 'active')
        )
      case 'attachment_source':
        return exists(
          this.db
            .selectFrom('email_attachment_source')
            .where('tenant_id', '=', tenantId)
            .where('id', '=', parsed.id)
        )
      case 'visual_evidence_page': {
        const match = /^([0-9a-f-]{36}):(\d+)$/i.exec(parsed.id)
        if (!match) return false
        return exists(
          this.db
            .selectFrom('prepared_visual_evidence_page')
            .innerJoin('assets', 'assets.id', 'prepared_visual_evidence_page.asset_id')
            .where('prepared_visual_evidence_page.tenant_id', '=', tenantId)
            .where('prepared_visual_evidence_page.asset_version_id', '=', match[1])
            .where('prepared_visual_evidence_page.page_number', '=', Number(match[2]))
            .where('prepared_visual_evidence_page.invalidated_at', 'is', null)
            .where('prepared_visual_evidence_page.status', '=', 'available')
            .where('assets.deleted_at', 'is', null)
            .where('assets.no_ai_usage', '=', false)
        )
      }
      default:
        return false
    }
  }

  private async canAccessAssetVersion(tenantId: string, assetVersionId: string): Promise<boolean> {
    return exists(
      this.db
        .selectFrom('asset_versions')
        .innerJoin('assets', 'assets.id', 'asset_versions.asset_id')
        .where('assets.tenant_id', '=', tenantId)
        .where('asset_versions.id', '=', assetVersionId)
        .where('asset_versions.deleted_at', 'is', null)
        .where('assets.deleted_at', 'is', null)
        .where('assets.no_ai_usage', '=', false)
    )
  }
}
