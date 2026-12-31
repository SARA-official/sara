import { describe, expect, it } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { preparedAtomicUnitChatMaterializationInternals } from './PreparedAtomicUnitChatMaterializationPipelineService'

const find = preparedAtomicUnitChatMaterializationInternals.findMemoryPassRetractedAssertion
const source = { tenantId: '00000000-0000-4000-8000-000000000001', requestedByUserId: 'owner', threadId: 'thread', turnId: 'turn',
  runId: 'run', userMessageId: 'ee9a68a8-5255-44a9-9d27-17845965488d',
  userMessage: 'Bitte merk dir für später: Mein erfundenes Testgetränk heißt Holunder2255.',
  finalMessageId: 'reply', completedAt: new Date('2026-11-04T21:56:00Z'),
  userMessageStatedAt: new Date('2026-11-04T21:55:51Z'), context: [] }
const original = '2f215122-5d24-5468-a981-d9859997694c'
const subject = '40d5c960-67ae-480c-8645-82c152fbbbd8'
const address = 'b6f3b12d93f1379fac23316f45d4f50cfcd032595c00e13ab886843263e44b1d'
const fingerprint = 'b'.repeat(64)
const statement = 'Das erfundene Testgetränk des Nutzers heißt Holunder2255.'

describe('memory-pass withdrawal admission SQL', () => {
  it('keeps the late original keep pass out when its canonical evidence is already withdrawn', async () => {
    const { db, queries } = createRecordingKysely(() => [{ id: original }])
    expect(await find(db, source, subject, 'chat.source_fact', statement, address, fingerprint)).toBe(original)
    expect(queries).toHaveLength(1)
    const q = queries[0]!
    // Actual R22 pair: values and fingerprints differ, but the keyed source-span address matches.
    expect(q.sql).toContain('OR EXISTS (SELECT 1 FROM atomic_unit_evidence evidence')
    expect(q.sql).toContain('evidence.tenant_id=unit.tenant_id AND evidence.workspace_key=unit.workspace_key AND evidence.unit_id=unit.id')
    expect(q.sql).toContain("evidence.evidence_role='supporting'")
    expect(q.sql).toContain("encode(evidence.canonical_address_hash, 'hex')=")
    expect(q.parameters).toContain(address)
    expect(q.sql.startsWith('select "unit"."id"')).toBe(true)
    expect(q.sql).not.toContain('select *')
    await db.destroy()
  })

  it('scopes every identity alternative to the same tenant, subject, label and user_retract', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    expect(await find(db, source, subject, 'chat.source_fact', statement, address, fingerprint)).toBeNull()
    const q = queries[0]!
    expect(q.sql).toContain('"unit"."tenant_id" = $1 and "unit"."workspace_key" = $2 and "unit"."subject_object_ref_id" = $3')
    expect(q.sql).toContain('"unit"."label_key" = $4 and "transition"."transition_type" = $5 and (')
    expect(q.parameters.slice(0, 5)).toEqual([source.tenantId, '00000000-0000-0000-0000-000000000000', subject, 'chat.source_fact', 'user_retract'])
    // No old-message timestamp/explicit-instruction escape, no exclusion of trashed units.
    expect(q.sql).not.toContain('created_at')
    expect(q.sql).not.toContain('atomic_unit_trash')
    expect(q.sql).not.toContain('instruction')
    await db.destroy()
  })

  it('compares the existing fingerprint or normalized assertion without returning historical bodies', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    await find(db, source, subject, 'chat.source_fact', '  Holunder\n 2255  ', address, fingerprint)
    const q = queries[0]!
    expect(q.sql).toContain("encode(unit.semantic_fingerprint, 'hex') =")
    expect(q.sql).toContain("lower(btrim(regexp_replace(coalesce(unit.value_json->>'value', '')")
    expect(q.parameters).toContain('holunder 2255')
    expect(q.parameters).toContain('\\s+')
    expect(q.parameters).toContain(fingerprint)
    // A single matching witness suffices for rejection; this is not a bounded retrieval list.
    expect(q.sql).toContain('limit')
    await db.destroy()
  })
})
