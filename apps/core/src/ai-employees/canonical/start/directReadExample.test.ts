import { expect, it } from 'vitest'
import { getCanonicalAgentToolRegistryEntry } from '../tools/registry'
import { resolveNowInReads } from '../sdk/chatReads'
import { directReadExample } from './currentTools'

it('offers a first wave that the reader accepts as it stands', () => {
  const { schema } = getCanonicalAgentToolRegistryEntry('workspace_read') as unknown as { schema: { safeParse(v: unknown): { success: boolean } } }
  // A question about news has one way. The example once showed a knowledge search beside the digest, and SARA read both.
  expect(directReadExample.reads.map(read => read.domain)).toEqual(['current_state', 'chat'])
  const sentAt = '2026-03-02T09:30:00.000Z'
  expect(schema.safeParse(resolveNowInReads(directReadExample, sentAt)).success).toBe(true)
})
