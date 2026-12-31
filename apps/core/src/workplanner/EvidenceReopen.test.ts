import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

import { EvidenceReopenError, reopenEvidence, type EvidenceReopenPort } from './EvidenceReopen'

const bytes = new TextEncoder().encode('original evidence')
const hash = createHash('sha256').update(bytes).digest('hex')

function port(overrides: Partial<EvidenceReopenPort> = {}): EvidenceReopenPort {
  return {
    authorize: async () => true,
    descriptor: async () => ({
      id: 'evidence-1',
      tenantId: 'tenant-1',
      revision: 'r7',
      contentHash: hash,
      sourceScope: 'email:account-1',
      backingState: 'complete' as const,
      expiresAt: null,
      limitations: [],
    }),
    readBacking: async () => bytes,
    ...overrides,
  }
}

describe('reopenEvidence', () => {
  it('reopens the exact revision and verifies the original bytes', async () => {
    await expect(
      reopenEvidence(port(), {
        tenantId: 'tenant-1',
        actorId: 'user-1',
        refId: 'evidence-1',
        revision: 'r7',
        now: Date.now(),
      })
    ).resolves.toMatchObject({ revision: 'r7', sourceScope: 'email:account-1', complete: true })
  })

  it('rejects an expired descriptor before reading backing bytes', async () => {
    const now = Date.parse('2026-10-07T00:00:00.000Z')
    const readBacking = vi.fn(async () => bytes)

    await expect(
      reopenEvidence(
        port({
          descriptor: async () => ({
            id: 'evidence-1',
            tenantId: 'tenant-1',
            revision: 'r7',
            contentHash: hash,
            sourceScope: 'email:account-1',
            backingState: 'complete',
            expiresAt: now,
            limitations: [],
          }),
          readBacking,
        }),
        {
          tenantId: 'tenant-1',
          actorId: 'user-1',
          refId: 'evidence-1',
          revision: 'r7',
          now,
        }
      )
    ).rejects.toMatchObject({ code: 'EVIDENCE_EXPIRED' } satisfies Partial<EvidenceReopenError>)

    expect(readBacking).not.toHaveBeenCalled()
  })

  it('fails closed when the original backing is missing', async () => {
    await expect(
      reopenEvidence(port({ readBacking: async () => null }), {
        tenantId: 'tenant-1',
        actorId: 'user-1',
        refId: 'evidence-1',
        revision: 'r7',
        now: Date.now(),
      })
    ).rejects.toMatchObject({ code: 'ORIGINAL_UNAVAILABLE' } satisfies Partial<EvidenceReopenError>)
  })

  it('checks authorization before reading the descriptor or backing', async () => {
    let descriptorRead = false
    await expect(
      reopenEvidence(
        port({
          authorize: async () => false,
          descriptor: async () => {
            descriptorRead = true
            return null
          },
        }),
        {
          tenantId: 'tenant-1',
          actorId: 'user-1',
          refId: 'evidence-1',
          revision: 'r7',
          now: Date.now(),
        }
      )
    ).rejects.toMatchObject({ code: 'EVIDENCE_NOT_ACCESSIBLE' })
    expect(descriptorRead).toBe(false)
  })
})
