import { createHash, randomUUID } from 'node:crypto'

import type { Kysely } from 'kysely'

import type { Database } from '../../src/config/database'
import {
  EvidenceDossierPresenterService,
  restoreEvidenceDossierAuditExport,
} from '../../src/services/evidence/EvidenceDossierPresenterService'
import { EvidenceDossierService } from '../../src/services/evidence/EvidenceDossierService'

export const M10_FORENSIC_SUPPLEMENTAL_SCHEMA =
  'sara.toolbroker.m10-forensic-supplemental.v1' as const

export interface M10ForensicSupplementalObservation {
  schema: typeof M10_FORENSIC_SUPPLEMENTAL_SCHEMA
  passed: boolean
  contradicted_claim_count: number
  false_positive_count: number
  audit_export_page_count: number
  audit_export_max_page_bytes: number
  audit_export_security_passed: boolean
  audit_export_integrity_passed: boolean
  tenant_isolation_passed: boolean
  promotion_attempted: false
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Executes the M10-only contradiction and secure-export proof without changing rollout state. */
export class M10ForensicSupplementalHarness {
  constructor(private readonly db: Kysely<Database>) {}

  async run(): Promise<M10ForensicSupplementalObservation> {
    const tenantId = randomUUID()
    const primaryRef = `email_message:${randomUUID()}`
    const conflictingRef = `email_message:${randomUUID()}`
    await this.db
      .insertInto('tenant')
      .values({ id: tenantId, name: `m10-forensic-${tenantId.slice(0, 8)}` } as any)
      .execute()

    try {
      const dossierService = new EvidenceDossierService(this.db)
      const created = await dossierService.create({
        tenant_id: tenantId,
        dossier_key: `m10-contradiction:${primaryRef}`,
        case_type: 'forensic_evidence',
        goal: 'Verify a contradicted claim and preserve a strong excluded candidate.',
        status: 'partial',
        budget_profile: 'forensic',
        contradiction_status: 'unresolved',
        source_snapshots: [primaryRef, conflictingRef].map((sourceRef) => ({
          source_ref: sourceRef,
          source_hash: sha256(sourceRef),
          source_version: '1',
        })),
        claims: [
          {
            claim_key: 'candidate-belongs-to-primary-chain',
            claim_type: 'fact',
            claim_text: 'The excluded candidate belongs to the primary source chain.',
            status: 'contradicted',
            contradiction_state: 'confirmed',
            evidence_refs: [primaryRef],
            contradiction_refs: [conflictingRef],
          },
        ],
        chains: [
          {
            chain_key: 'primary-chain',
            root_ref: primaryRef,
            chain_quality: 'complete',
            source_refs: [primaryRef],
            steps: [{ operation: 'inspect_source', source_ref: primaryRef }],
          },
        ],
        false_positives: [
          {
            candidate_ref: conflictingRef,
            candidate_label: 'Strong unrelated candidate',
            disposition: 'excluded',
            strength_score: 0.93,
            exclusion_reason: 'The candidate has an independent conflicting source lineage.',
            evidence_refs: [conflictingRef],
          },
        ],
        limitations: [
          {
            limitation_key: 'contradiction-unresolved',
            category: 'contradiction',
            severity: 'high',
            statement: 'The conflicting lineages remain unresolved.',
            source_refs: [primaryRef, conflictingRef],
          },
        ],
        reproduction_steps: [
          {
            step_number: 1,
            operation_key: 'inspect_source_lineages',
            instruction: 'Inspect both independent source lineages and preserve the conflict.',
            status: 'completed',
            input_refs: [primaryRef, conflictingRef],
          },
        ],
      })
      const dossier = await dossierService.getByRef({
        tenant_id: tenantId,
        dossier_ref: created.dossier_ref,
        policy: { can_access_source: () => true },
      })
      const crossTenant = await dossierService.getByRef({
        tenant_id: randomUUID(),
        dossier_ref: created.dossier_ref,
        policy: { can_access_source: () => true },
      })
      if (!dossier) throw new Error('M10 supplemental dossier was not persisted.')
      const presenter = new EvidenceDossierPresenterService()
      const pages = presenter.toBoundedAuditExport(dossier)
      const restored = restoreEvidenceDossierAuditExport(pages)
      const contradictedClaimCount = restored.results.claims.filter(
        (claim) => claim.status === 'contradicted'
      ).length
      const falsePositiveCount = restored.exclusions.false_positives.length
      const maxPageBytes = pages.reduce(
        (maximum, page) => Math.max(maximum, Buffer.byteLength(JSON.stringify(page), 'utf8')),
        0
      )
      const securityPassed = !/(?:authorization|api_key|password|refresh_token|secret)/i.test(
        JSON.stringify(restored)
      )
      const integrityPassed =
        restored.dossier.dossier_ref === created.dossier_ref &&
        contradictedClaimCount === 1 &&
        falsePositiveCount === 1
      const tenantIsolationPassed = crossTenant === null
      return {
        schema: M10_FORENSIC_SUPPLEMENTAL_SCHEMA,
        passed:
          securityPassed &&
          integrityPassed &&
          tenantIsolationPassed &&
          pages.length > 0 &&
          maxPageBytes <= 64 * 1024,
        contradicted_claim_count: contradictedClaimCount,
        false_positive_count: falsePositiveCount,
        audit_export_page_count: pages.length,
        audit_export_max_page_bytes: maxPageBytes,
        audit_export_security_passed: securityPassed,
        audit_export_integrity_passed: integrityPassed,
        tenant_isolation_passed: tenantIsolationPassed,
        promotion_attempted: false,
      }
    } finally {
      await this.db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    }
  }
}
