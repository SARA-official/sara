import { describe, expect, it, vi } from 'vitest'
import { restoreObjectWikiProjection } from './ObjectWikiProjectionRestore'

function fixture() {
  const hash = 'a'.repeat(64)
  const content = { generation: { state: 'current', fingerprint: 'b'.repeat(64),
      generated_at: '2026-10-28T17:07:00Z', model: { provider: 'tokenplan', name: 'qwen3.8-flash' } },
    summary: { statement: 'Nora nutzt Brevo.', unit_ids: ['unit-1'] },
    sections: [{ key: 'current', items: [{ statement: 'Nora testet Brevo-Buttons.', unit_ids: ['unit-1'],
      sources: [{ source_ref: 'email_message:mail-1' }] }] }], included_object_refs: ['contact-ref'] }
  const version = { projectionId: 'old-projection', unitSetHash: hash, content }
  const readVersion = vi.fn(async () => version)
  const commit = vi.fn(async () => ({ status: 'committed', projection_id: 'new-projection', head_version: 64 }))
  const authorizeRestore = vi.fn(async () => true)
  const revalidateSourceAdmission = vi.fn(async () => ({ expectedEpoch: 1, certification: { admitted: true, manifest: {} } }))
  const deps = { persistence: { readVersion, commit }, authorizeRestore, revalidateSourceAdmission,
    labelRegistryVersion: 'registry-1' } as unknown as Parameters<typeof restoreObjectWikiProjection>[0]
  const args = { input: { tenantId: 'tenant', userId: 'owner', language: 'de' },
    subject: { object_type: 'contact', object_id: 'contact', object_ref_id: 'contact-ref' },
    assessmentRevision: 'restore-job', assessmentGeneration: 1, wikiInput: { unit_set_hash: hash, units: [] },
    participantThreadRefs: ['thread-ref'], headKeyHash: 'c'.repeat(64), fingerprint: 'd'.repeat(64),
    vocabulary: { content_schema: 'object_wiki.contact.v1' },
    rollout: { enabled: true, decision_id: 'decision', decision_revision: 'revision', scorecard_input_hash: null },
  } as unknown as Parameters<typeof restoreObjectWikiProjection>[1]
  return { deps, args, version, content, readVersion, commit, authorizeRestore, revalidateSourceAdmission }
}
const request = { projection_id: 'old-projection', request_id: 'owner-request-1' }

describe('profile restore in the canonical Wiki runner', () => {
  it('copies the selected narrative and citations through a NEW assessment and audited commit', async () => {
    const f = fixture()
    const result = await restoreObjectWikiProjection(f.deps, f.args, request)
    expect(result.projection).toEqual({ projection_id: 'new-projection', head_version: 64,
      unit_set_hash: f.args.wikiInput.unit_set_hash })
    expect(result.content.sections).toEqual(f.content.sections)
    expect(result.content.summary).toEqual(f.content.summary)
    expect(result.content.generation.generated_at).toBe(f.content.generation.generated_at)
    expect(f.readVersion).toHaveBeenCalledWith({ tenantId: 'tenant', objectRefId: 'contact-ref', language: 'de', projectionId: 'old-projection' })
    expect(f.commit).toHaveBeenCalledWith(expect.objectContaining({ assessmentRevision: 'restore-job', assessmentGeneration: 1,
      userId: 'owner', restoredFrom: { projectionId: 'old-projection', requestId: request.request_id, preparedJobId: 'restore-job' } }))
  })
  it('refuses changed Units before any source certification or head write', async () => {
    const f = fixture(); f.version.unitSetHash = 'e'.repeat(64)
    await expect(restoreObjectWikiProjection(f.deps, f.args, request)).rejects.toMatchObject({ code: 'WIKI_RESTORE_UNIT_SET_CHANGED' })
    expect(f.commit).not.toHaveBeenCalled(); expect(f.revalidateSourceAdmission).not.toHaveBeenCalled()
  })
  it('rechecks the actor permission and refuses revoked admins without reading the old version', async () => {
    const f = fixture(); f.authorizeRestore.mockResolvedValue(false)
    await expect(restoreObjectWikiProjection(f.deps, f.args, request)).rejects.toMatchObject({ code: 'WIKI_RESTORE_FORBIDDEN' })
    expect(f.readVersion).not.toHaveBeenCalled(); expect(f.commit).not.toHaveBeenCalled()
  })
  it('does not publish a previously rejected deterministic page as a restored profile', async () => {
    const f = fixture(); f.version.content.generation.state = 'deterministic'
    await expect(restoreObjectWikiProjection(f.deps, f.args, request)).rejects.toMatchObject({ code: 'WIKI_RESTORE_VERSION_NOT_FOUND' })
    expect(f.commit).not.toHaveBeenCalled()
  })
  it('refuses source-policy revocation despite an unchanged Unit hash', async () => {
    const f = fixture(); f.revalidateSourceAdmission.mockResolvedValue({ expectedEpoch: 2,
      certification: { admitted: false, manifest: {} } })
    await expect(restoreObjectWikiProjection(f.deps, f.args, request)).rejects.toMatchObject({ code: 'WIKI_RESTORE_SOURCE_DENIED' })
    expect(f.commit).not.toHaveBeenCalled()
  })
})
