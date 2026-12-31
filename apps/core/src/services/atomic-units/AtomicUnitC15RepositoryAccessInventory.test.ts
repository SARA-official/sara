import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'
import { loadSettingsInventorySources } from '../../../../../scripts/validation/settings-inventory/source-files'

import { stableHash } from './AtomicUnitStore'
import {
  ATOMIC_UNIT_C15_EVIDENCE_ARTIFACT_KIND,
  ATOMIC_UNIT_C15_EVIDENCE_SCHEMA,
  ATOMIC_UNIT_C15_REQUIRED_EVIDENCE_CLASSES,
  DurableAtomicUnitLegacyRetirementEvidenceVerifier,
  atomicUnitC15EvidenceArtifactHash,
  atomicUnitC15TrustRegistryHash,
  verifyAtomicUnitC15TrustRegistry,
  type AtomicUnitC15EvidenceArtifactRow,
} from './AtomicUnitLegacyRetirementEvidence'
import {
  publishC15MeasuredEvidence,
  scanC15RepositoryAccess,
} from './AtomicUnitC15RepositoryAccessInventory'
import type { AtomicUnitAu7Scope } from './AtomicUnitAu7Governance'

const now = new Date('2026-10-04T02:00:00.000Z')
const tenantId = '10000000-0000-4000-8000-000000000001'
const buildHash = 'b'.repeat(64)
const keys = generateKeyPairSync('ed25519')
const scope: AtomicUnitAu7Scope = {
  tenantId,
  consumerId: 'contact-consumer',
  objectFamily: 'contact',
  profileId: 'contact-profile',
  labelKey: 'contact.status',
  sourceClass: 'canonical_source',
  capabilityId: 'atomic-units.legacy-retirement',
  capabilityVersion: '1.0.0',
}

function signedRow(
  kind: (typeof ATOMIC_UNIT_C15_REQUIRED_EVIDENCE_CLASSES)[number],
  index: number
): AtomicUnitC15EvidenceArtifactRow {
  const artifactJson = {
    schema: ATOMIC_UNIT_C15_EVIDENCE_SCHEMA,
    evidence_class: kind,
    tenant_id: tenantId,
    object_family: 'contact',
    retirement_revision: 1,
    retirement_scope_hash: stableHash('atomic-unit-c15-retirement-scope-v1', scope),
    build_identity_hash: buildHash,
    captured_at: new Date(now.getTime() - 3_600_000).toISOString(),
    fresh_until: new Date(now.getTime() + 3_600_000).toISOString(),
    validity: 'valid',
    superseded_by: null,
    result: {
      passed: true,
      inventory_id: `prior-${kind}`,
      owner: 'fixture',
      path: 'apps/core/src/fixture.ts',
      status: 'migrated',
      direct_access_count: 0,
      parity: 'passed',
      restoration_available: kind === 'fallback_restore',
    },
  }
  const artifactHash = atomicUnitC15EvidenceArtifactHash(artifactJson)
  return {
    id: `70000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    tenantId,
    capabilityId: scope.capabilityId,
    capabilityVersion: scope.capabilityVersion,
    artifactKind: ATOMIC_UNIT_C15_EVIDENCE_ARTIFACT_KIND,
    schemaVersion: ATOMIC_UNIT_C15_EVIDENCE_SCHEMA,
    artifactHash,
    artifactJson,
    provenanceJson: {
      schema: 'sara.atomic-unit-c15-evidence-provenance.v1',
      producer_id: 'fixture-producer',
      key_id: 'fixture-key',
      signature_algorithm: 'ed25519',
      signature_base64: sign(null, Buffer.from(artifactHash, 'hex'), keys.privateKey).toString(
        'base64'
      ),
    },
    createdAt: new Date(now.getTime() - 30 * 60_000),
  }
}

describe('C15 measured inventory publication', () => {
  it('replaces only measured classes and rejects a newly added reader against a valid prior packet', async () => {
    const root = await mkdtemp(join(tmpdir(), 'c15-scanner-'))
    try {
      for (const path of ['apps/core/src', 'packages', 'scripts'])
        await mkdir(join(root, path), { recursive: true })
      const fixture = join(root, 'apps/core/src/fixture.ts')
      await writeFile(fixture, 'export const fixture = 1\n')
      const defaultSources = await loadSettingsInventorySources({
        repositoryRoot: root,
        roots: ['apps', 'packages', 'scripts'],
      })
      expect(JSON.stringify(defaultSources)).toBe(
        JSON.stringify([{ file: 'apps/core/src/fixture.ts', text: 'export const fixture = 1\n' }])
      )
      const rows = ATOMIC_UNIT_C15_REQUIRED_EVIDENCE_CLASSES.map((kind, index) =>
        signedRow(kind, index + 1)
      )
      const registry = {
        schema: 'sara.atomic-unit-c15-trusted-producers.v1',
        build_identity_hash: buildHash,
        producers: [
          {
            producer_id: 'fixture-producer',
            key_id: 'fixture-key',
            public_key_pem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
            tenant_ids: [tenantId],
            valid_from: new Date(now.getTime() - 86_400_000).toISOString(),
            valid_until: new Date(now.getTime() + 86_400_000).toISOString(),
            enabled: true,
          },
        ],
      }
      const trusted = verifyAtomicUnitC15TrustRegistry({
        value: registry,
        expectedHash: atomicUnitC15TrustRegistryHash(registry),
      })
      const verifier = new DurableAtomicUnitLegacyRetirementEvidenceVerifier(
        {
          loadByRefs: async ({ tenantId: selectedTenant, evidenceRefs }) =>
            rows.filter((row) => row.tenantId === selectedTenant && evidenceRefs.includes(row.id)),
        },
        { load: async () => trusted },
        () => buildHash
      )
      const existingEvidenceRefs = rows.map((row) => row.id)
      await expect(
        verifier.verify({ scope, retirementRevision: 1, evidenceRefs: existingEvidenceRefs, now })
      ).resolves.toMatchObject({ retirementRevision: 1 })
      const scan = () =>
        scanC15RepositoryAccess({
          repositoryRoot: root,
          family: 'contact',
          scope,
          sourceRevision: 'a'.repeat(40),
          buildIdentityHash: buildHash,
        })
      const baseline = await scan()
      expect(baseline.class_results.direct_reader.direct_access_count).toBe(0)
      expect(baseline.unresolved_reference_count).toBe(0)
      const persisted: unknown[] = []
      const persist = async (input: any) => {
        persisted.push(input)
        const id = `80000000-0000-4000-8000-${String(persisted.length).padStart(12, '0')}`
        rows.push({
          id,
          tenantId: input.tenantId,
          capabilityId: input.capabilityId,
          capabilityVersion: input.capabilityVersion,
          artifactKind: input.artifactKind,
          schemaVersion: input.schemaVersion,
          artifactHash: input.artifactHash,
          artifactJson: input.artifact,
          provenanceJson: input.provenance,
          createdAt: new Date(now.getTime() + 500),
        })
        return { id }
      }
      let clockCalls = 0
      const publication = () =>
        publishC15MeasuredEvidence({
          report: baseline,
          scope,
          retirementRevision: 1,
          existingEvidenceRefs,
          verifier,
          persist,
          evalRunId: 'eval-1',
          scorecardId: null,
          producerId: 'fixture-producer',
          keyId: 'fixture-key',
          signingKey: keys.privateKey,
          clock: () => new Date(now.getTime() + clockCalls++ * 1_000),
        })
      const published = await publication()
      expect(published.inventory).toHaveLength(7)
      expect(published.evidenceRefs).toEqual([
        ...existingEvidenceRefs.slice(2),
        rows[7]!.id,
        rows[8]!.id,
      ])
      expect(persisted).toHaveLength(2)

      await writeFile(fixture, 'export const fixture = 1\n')
      await writeFile(
        join(root, 'apps/core/src/unchecked.js'),
        "export const read = db.selectFrom('ai_knowledge_record').selectAll()\n"
      )
      const withJsReader = await scan()
      expect(
        await loadSettingsInventorySources({
          repositoryRoot: root,
          roots: ['apps', 'packages', 'scripts'],
        })
      ).toEqual(defaultSources)
      expect(withJsReader.class_results.direct_reader.direct_access_count).toBe(1)
      await expect(
        publishC15MeasuredEvidence({
          report: withJsReader,
          scope,
          retirementRevision: 1,
          existingEvidenceRefs,
          verifier,
          persist,
          evalRunId: 'eval-1',
          scorecardId: null,
          producerId: 'fixture-producer',
          keyId: 'fixture-key',
          signingKey: keys.privateKey,
          clock: () => now,
        })
      ).rejects.toThrow('incomplete, unbound, or contains applicable accesses')
      expect(persisted).toHaveLength(2)

      await expect(
        publishC15MeasuredEvidence({
          report: baseline,
          scope: { ...scope, tenantId: '20000000-0000-4000-8000-000000000002' },
          retirementRevision: 1,
          existingEvidenceRefs,
          verifier,
          persist,
          evalRunId: 'eval-1',
          scorecardId: null,
          producerId: 'fixture-producer',
          keyId: 'fixture-key',
          signingKey: keys.privateKey,
          clock: () => now,
        })
      ).rejects.toThrow()
      expect(persisted).toHaveLength(2)

      await rm(join(root, 'apps/core/src/unchecked.js'))
      await writeFile(
        fixture,
        "export const read = db.selectFrom('ai_knowledge_record').where('record_type', '=', 'new_contact_type').orWhere('primary_entity_type', '=', 'elsewhere').selectAll()\n"
      )
      const withReader = await scan()
      expect(withReader.class_results.direct_reader.direct_access_count).toBe(1)
      await expect(
        publishC15MeasuredEvidence({
          report: withReader,
          scope,
          retirementRevision: 1,
          existingEvidenceRefs,
          verifier,
          persist,
          evalRunId: 'eval-1',
          scorecardId: null,
          producerId: 'fixture-producer',
          keyId: 'fixture-key',
          signingKey: keys.privateKey,
          clock: () => now,
        })
      ).rejects.toThrow('contains applicable accesses')
      expect(persisted).toHaveLength(2)

      await writeFile(
        fixture,
        "export const read = db.selectFrom('ai_knowledge_record as k').innerJoin('other as o', 'o.id', 'k.id').where('o.primary_entity_type', '=', 'company').selectAll()\n"
      )
      const joined = await scan()
      expect(joined.class_results.direct_reader.direct_access_count).toBe(1)
      expect(
        joined.findings.find((finding) => finding.operation === 'selectFrom')?.family_match
      ).toBe('broad_or_dynamic')

      await writeFile(
        fixture,
        "export const a = db.selectFrom('ai_knowledge_record'), b = other.where('primary_entity_type', '=', 'company')\n"
      )
      const sibling = await scan()
      expect(sibling.class_results.direct_reader.direct_access_count).toBe(1)
      expect(
        sibling.findings.find((finding) => finding.operation === 'selectFrom')?.family_match
      ).toBe('broad_or_dynamic')

      await writeFile(
        fixture,
        "export const read = db.selectFrom('ai_knowledge_record').where(eb => { other.where('primary_entity_type', '=', 'company'); return eb.val(true) })\n"
      )
      const callback = await scan()
      expect(callback.class_results.direct_reader.direct_access_count).toBe(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
