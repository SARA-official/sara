import { randomUUID } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { createRecordingKysely } from '../../tests/recording-kysely'

import {
  deriveEvidenceDossierIdentity,
  downgradeClaimForSourceDrift,
  EvidenceDossierService,
  projectEvidenceDossierForPolicy,
  validateEvidenceDossierInput,
  type CreateEvidenceDossierInput,
} from './EvidenceDossierService'

function dossierInput(
  overrides: Partial<CreateEvidenceDossierInput> = {}
): CreateEvidenceDossierInput {
  return {
    tenant_id: '11111111-1111-4111-8111-111111111111',
    dossier_key: 'case-run-1',
    case_type: 'forensic_evidence',
    goal: 'Establish whether the inspected document was signed.',
    status: 'completed',
    source_snapshots: [
      {
        source_ref: 'email_message:message-1',
        source_hash: 'sha256:message-hash',
        source_version: '7',
      },
      {
        source_ref: 'visual_evidence_page:version-1:1',
        source_hash: 'sha256:page-hash',
        source_version: '2',
      },
    ],
    claims: [
      {
        claim_key: 'signature-state',
        claim_type: 'visual_signature',
        claim_text: 'The inspected document version is visibly signed.',
        status: 'supported',
        evidence_refs: ['email_message:message-1'],
        visual_page_refs: ['visual_evidence_page:version-1:1'],
        visual_verification_status: 'verified',
      },
    ],
    ...overrides,
  }
}

describe('EvidenceDossierService validation', () => {
  it('derives a stable tenant-scoped identity for idempotent creation', () => {
    const first = deriveEvidenceDossierIdentity('tenant-a', 'case-run-1')
    const retry = deriveEvidenceDossierIdentity('tenant-a', 'case-run-1')
    const otherTenant = deriveEvidenceDossierIdentity('tenant-b', 'case-run-1')

    expect(retry).toEqual(first)
    expect(first.dossier_ref).toBe(`evidence_dossier:${first.id}`)
    expect(otherTenant.id).not.toBe(first.id)
  })

  it('reuses an existing dossier and does not rewrite children on retry', async () => {
    const dossiers = new Map<string, Record<string, unknown>>()
    let transactionCount = 0
    let childInsertCount = 0

    const transaction = {
      insertInto(table: string) {
        let values: Record<string, unknown> | Record<string, unknown>[] = []
        const builder = {
          values(next: Record<string, unknown> | Record<string, unknown>[]) {
            values = next
            return builder
          },
          onConflict() {
            return builder
          },
          returning() {
            return builder
          },
          async executeTakeFirst() {
            const row = values as Record<string, unknown>
            const key = `${row.tenant_id}:${row.dossier_key}`
            if (dossiers.has(key)) return undefined
            dossiers.set(key, { ...row, generation_metadata_json: null })
            return { id: row.id, status: row.status }
          },
          async execute() {
            if (table !== 'evidence_dossier') childInsertCount += 1
          },
        }
        return builder
      },
      selectFrom() {
        const filters: Record<string, unknown> = {}
        const builder = {
          select() {
            return builder
          },
          where(column: string, _operator: string, value: unknown) {
            filters[column] = value
            return builder
          },
          async executeTakeFirstOrThrow() {
            const key = `${filters.tenant_id}:${filters.dossier_key}`
            const row = dossiers.get(key)
            if (!row) throw new Error('missing mocked dossier')
            return row
          },
        }
        return builder
      },
    }
    const db = {
      transaction: () => ({
        execute: async (callback: (trx: typeof transaction) => Promise<unknown>) => {
          transactionCount += 1
          return callback(transaction)
        },
      }),
    }
    const service = new EvidenceDossierService(db as never)
    const input = dossierInput({
      status: 'partial',
      source_snapshots: [],
      claims: [
        {
          claim_key: 'read-state',
          claim_type: 'transmission_state',
          claim_text: 'Whether the recipient read the message is unknown.',
          status: 'unknown',
        },
      ],
    })

    const created = await service.create(input)
    const retried = await service.create(input)

    expect(created).toMatchObject({ created: true, status: 'partial' })
    expect(retried).toEqual({ ...created, created: false })
    expect(dossiers.size).toBe(1)
    expect(childInsertCount).toBe(1)
    expect(transactionCount).toBe(2)
  })

  it('rejects a supported claim without evidence refs', () => {
    expect(() =>
      validateEvidenceDossierInput(
        dossierInput({
          source_snapshots: [],
          claims: [
            {
              claim_key: 'unsupported-positive',
              claim_type: 'fact',
              claim_text: 'The event happened.',
              status: 'supported',
              evidence_refs: [],
            },
          ],
        })
      )
    ).toThrow(/supported without evidence refs/)
  })

  it('rejects a supported visual claim without a rendered page ref', () => {
    expect(() =>
      validateEvidenceDossierInput(
        dossierInput({
          source_snapshots: [
            {
              source_ref: 'email_message:message-1',
              source_hash: 'sha256:message-hash',
              source_version: '7',
            },
          ],
          claims: [
            {
              claim_key: 'signature-state',
              claim_type: 'visual_signature',
              claim_text: 'The inspected document version is visibly signed.',
              status: 'supported',
              evidence_refs: ['email_message:message-1'],
              visual_page_refs: [],
            },
          ],
        })
      )
    ).toThrow(/supported visual claim without visual page refs/)
  })

  it('preserves unknown as valid without evidence', () => {
    const input = dossierInput({
      status: 'partial',
      source_snapshots: [],
      claims: [
        {
          claim_key: 'read-state',
          claim_type: 'transmission_state',
          claim_text: 'Whether the recipient read the message is unknown.',
          status: 'unknown',
          evidence_refs: [],
        },
      ],
    })

    expect(() => validateEvidenceDossierInput(input)).not.toThrow()
    expect(input.claims?.[0].status).toBe('unknown')
  })

  const unsafePersistedValues: Array<Partial<CreateEvidenceDossierInput>> = [
    { summary: { raw_headers: { authorization: 'Bearer abc' } } },
    { generation_metadata: { storagePath: '/root/private/document.pdf' } },
    { trust: { access_token: 'secret-value' } },
    { summary: { headers: { subject: 'copied provider header' } } },
    { generation_metadata: { providerToken: 'secret-value' } },
    { coverage: { bytes: Buffer.from('file') } as never },
  ]

  it.each(unsafePersistedValues)('rejects unsafe persisted JSON payloads: %j', (unsafe) => {
    expect(() => validateEvidenceDossierInput(dossierInput(unsafe))).toThrow(
      /EVIDENCE_DOSSIER_VALIDATION_ERROR/
    )
  })

  it('requires an immutable hash/version snapshot for every source ref', () => {
    expect(() =>
      validateEvidenceDossierInput(
        dossierInput({
          source_snapshots: [],
        })
      )
    ).toThrow(/no immutable hash\/version snapshot/)
  })
})

describe('EvidenceDossierService policy and drift projection', () => {
  it('filters hidden sources and downgrades stored supported claims', async () => {
    const rows = {
      dossier: {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        dossier_version: 'sara.evidence-dossier.v1',
        case_type: 'forensic_evidence',
        goal: 'Inspect a signature state.',
        status: 'completed',
        budget_profile: 'forensic',
        trust_score: 0.9,
        freshness_status: 'current',
        contradiction_status: 'none',
        summary_json: {},
        coverage_json: {},
        coverage_limits_json: {},
        trust_json: {},
        freshness_json: {},
        contradiction_json: {},
        generation_metadata_json: {
          source_snapshots: [
            {
              source_ref: 'email_message:message-1',
              source_hash: 'sha256:message-hash',
              source_version: '7',
            },
            {
              source_ref: 'visual_evidence_page:version-1:1',
              source_hash: 'sha256:page-hash',
              source_version: '2',
            },
          ],
          metadata: {},
        },
        recommended_next_actions_json: [],
        created_at: new Date('2026-07-10T08:00:00.000Z'),
        updated_at: new Date('2026-07-10T08:00:00.000Z'),
      },
      claims: [
        {
          id: 'claim-1',
          claim_key: 'signature-state',
          claim_type: 'visual_signature',
          claim_text: 'The inspected document is visibly signed.',
          status: 'supported',
          confidence_score: 0.9,
          contradiction_state: 'none',
          visual_verification_status: 'verified',
          evidence_refs_json: ['email_message:message-1'],
          visual_page_refs_json: ['visual_evidence_page:version-1:1'],
          limitations_json: [],
          contradiction_json: {},
          metadata_json: {},
        },
      ],
      chains: [],
      files: [],
      people: [],
      falsePositives: [],
      limitations: [],
      reproductionSteps: [],
    }

    const result = await projectEvidenceDossierForPolicy(rows, {
      can_access_source: (snapshot) => snapshot.source_ref === 'email_message:message-1',
    })

    expect(result.status).toBe('partial')
    expect(result.hidden_source_count).toBe(1)
    expect(result.summary).toMatchObject({ availability: 'partial' })
    expect(result.claims[0]).toMatchObject({
      status: 'partially_supported',
      claim_text: 'The stored conclusion is unavailable under current source policy.',
      visual_verification_status: 'blocked_by_policy',
      evidence_refs: ['email_message:message-1'],
      visual_page_refs: [],
    })
    expect(result.source_snapshots.map((snapshot) => snapshot.source_ref)).toEqual([
      'email_message:message-1',
    ])
  })

  it('downgrades a claim when an immutable source snapshot drifts', () => {
    expect(
      downgradeClaimForSourceDrift(
        {
          claim_type: 'fact',
          status: 'supported',
          evidence_refs: ['email_message:message-1'],
        },
        'email_message:message-1'
      )
    ).toBe('unknown')

    expect(
      downgradeClaimForSourceDrift(
        {
          claim_type: 'fact',
          status: 'supported',
          evidence_refs: ['email_message:message-1', 'email_message:message-2'],
        },
        'email_message:message-1'
      )
    ).toBe('partially_supported')
  })
})

describe('EvidenceDossierService requester-scoped read', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const requester = '22222222-2222-4222-8222-222222222222'
  const dossierId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const policy = { can_access_source: () => true }
  const dossierRow = {
    id: dossierId,
    tenant_id: tenantId,
    requested_by: requester,
    dossier_version: 'sara.evidence-dossier.v1',
    case_type: 'forensic_evidence',
    goal: 'Inspect a signature state.',
    status: 'completed',
    budget_profile: 'forensic',
    trust_score: null,
    freshness_status: 'current',
    contradiction_status: 'none',
    summary_json: {},
    coverage_json: {},
    coverage_limits_json: {},
    trust_json: {},
    freshness_json: {},
    contradiction_json: {},
    generation_metadata_json: { source_snapshots: [], metadata: {} },
    recommended_next_actions_json: [],
    created_at: new Date('2026-09-20T08:00:00.000Z'),
    updated_at: new Date('2026-09-20T08:00:00.000Z'),
  }

  it("answers another member's dossier like a missing one and reads none of its children", async () => {
    const { db, queries } = createRecordingKysely(() => [])
    try {
      const dossier = await new EvidenceDossierService(db).getByRefForRequester({
        tenant_id: tenantId,
        dossier_ref: `evidence_dossier:${dossierId}`,
        requested_by: requester,
        policy,
      })

      expect(dossier).toBeNull()
      expect(queries).toHaveLength(1)
      expect(queries[0]!.sql).toContain('"requested_by" = $3')
      expect(queries[0]!.parameters).toEqual([tenantId, dossierId, requester])
    } finally {
      await db.destroy()
    }
  })

  it('answers a legacy dossier without requested_by as not found, without a run-owner fallback', async () => {
    // The database answers a NULL requested_by row only to a statement that asks for one.
    const legacyRow = { ...dossierRow, requested_by: null, workplanner_run_id: randomUUID() }
    const { db, queries } = createRecordingKysely((index) =>
      index === 0 && !/"requested_by" = \$\d+/.test(queries[0]!.sql) ? [legacyRow] : []
    )
    try {
      const dossier = await new EvidenceDossierService(db).getByRefForRequester({
        tenant_id: tenantId,
        dossier_ref: `evidence_dossier:${dossierId}`,
        requested_by: requester,
        policy,
      })

      expect(dossier).toBeNull()
      expect(queries).toHaveLength(1)
      expect(queries[0]!.sql).not.toContain('IS NULL')
      expect(queries[0]!.sql).not.toContain('workplanner_run')
    } finally {
      await db.destroy()
    }
  })

  it("returns the requester's own dossier with its children", async () => {
    const { db, queries } = createRecordingKysely((index) => (index === 0 ? [dossierRow] : []))
    try {
      const dossier = await new EvidenceDossierService(db).getByRefForRequester({
        tenant_id: tenantId,
        dossier_ref: `evidence_dossier:${dossierId}`,
        requested_by: requester.toUpperCase(),
        policy,
      })

      expect(dossier?.dossier_ref).toBe(`evidence_dossier:${dossierId}`)
      expect(queries).toHaveLength(8)
      expect(queries[0]!.parameters).toEqual([tenantId, dossierId, requester])
    } finally {
      await db.destroy()
    }
  })

  it('refuses a read without a usable requester before any statement', async () => {
    const { db, queries } = createRecordingKysely(() => [dossierRow])
    try {
      await expect(
        new EvidenceDossierService(db).getByRefForRequester({
          tenant_id: tenantId,
          dossier_ref: `evidence_dossier:${dossierId}`,
          requested_by: '',
          policy,
        })
      ).rejects.toThrow('EVIDENCE_DOSSIER_REQUESTER_REQUIRED')
      expect(queries).toHaveLength(0)
    } finally {
      await db.destroy()
    }
  })

  it('keeps the unscoped tenant read unchanged for internal callers', async () => {
    const { db, queries } = createRecordingKysely((index) => (index === 0 ? [dossierRow] : []))
    try {
      await new EvidenceDossierService(db).getByRef({
        tenant_id: tenantId,
        dossier_ref: `evidence_dossier:${dossierId}`,
        policy,
      })

      expect(queries[0]!.sql).not.toContain('requested_by')
      expect(queries[0]!.parameters).toEqual([tenantId, dossierId])
    } finally {
      await db.destroy()
    }
  })
})
