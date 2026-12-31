import { describe, expect, it } from 'vitest'

import { DefaultOffAtomicUnitKnowledgeWriterFence } from './AtomicUnitKnowledgeWriterOwnershipFence'

const baseInput = {
  tenantId: 'tenant-1',
  recordType: 'initiative_context',
  primaryEntityType: 'initiative',
}

describe('Atomic Unit knowledge writer ownership fence', () => {
  it('is default-off and leaves the legacy writer contract equivalent', async () => {
    const fence = new DefaultOffAtomicUnitKnowledgeWriterFence()

    await expect(
      fence.assertWriteAllowed({
        ...baseInput,
        writer: { writer: 'legacy_generation' },
      })
    ).resolves.toBeUndefined()
    await expect(
      fence.assertWriteAllowed({
        ...baseInput,
        writer: { writer: 'compatibility_projector' },
      })
    ).rejects.toMatchObject({ code: 'COMPATIBILITY_WRITER_DISABLED' })
  })
})
