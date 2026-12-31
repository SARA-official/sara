import { describe, expect, it, vi } from 'vitest'

import {
  EvidenceDossierSourcePolicyService,
  parseEvidenceSourceRef,
} from './EvidenceDossierSourcePolicyService'

function dbWithResult(row: unknown) {
  const query: any = {
    selectFrom: vi.fn(() => query),
    innerJoin: vi.fn(() => query),
    where: vi.fn(() => query),
    select: vi.fn(() => query),
    limit: vi.fn(() => query),
    executeTakeFirst: vi.fn(async () => row),
  }
  return query
}

describe('EvidenceDossierSourcePolicyService', () => {
  it('parses typed refs without interpreting provider-specific values', () => {
    expect(parseEvidenceSourceRef('email_message:abc')).toEqual({
      kind: 'email_message',
      id: 'abc',
    })
    expect(parseEvidenceSourceRef('visual_evidence_page:uuid:2')).toEqual({
      kind: 'visual_evidence_page',
      id: 'uuid:2',
    })
    expect(parseEvidenceSourceRef('invalid')).toBeNull()
  })

  it('fails closed for unknown source kinds', async () => {
    const db = dbWithResult({ id: 'unexpected' })
    const service = new EvidenceDossierSourcePolicyService(db as any)

    await expect(
      service.canAccess('tenant-1', {
        source_ref: 'provider_secret:abc',
        source_hash: 'hash',
        source_version: '1',
      })
    ).resolves.toBe(false)
    expect(db.selectFrom).not.toHaveBeenCalled()
  })

  it('requires a current tenant-owned row for supported source kinds', async () => {
    const allowedDb = dbWithResult({ id: 'message-1' })
    const deniedDb = dbWithResult(undefined)
    const snapshot = {
      source_ref: 'email_message:message-1',
      source_hash: 'hash',
      source_version: '1',
    }

    await expect(
      new EvidenceDossierSourcePolicyService(allowedDb as any).canAccess('tenant-1', snapshot)
    ).resolves.toBe(true)
    await expect(
      new EvidenceDossierSourcePolicyService(deniedDb as any).canAccess('tenant-1', snapshot)
    ).resolves.toBe(false)
  })
})
