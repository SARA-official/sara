import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ generate: vi.fn(), messageDetail: vi.fn() }))
vi.mock('../../../../services/chat/chatSemanticMessages', () => ({
  resolveChatUtilityDispatch: async () => ({ gateway: { generate: mocks.generate }, utilityProfile: {}, fallbackModel: null, runtimeContext: { metadata: {} } }),
}))
vi.mock('../../../../services/retrieval/EmailRetrievalGatewayService', () => ({
  EmailRetrievalGatewayService: class { messageDetail = mocks.messageDetail },
}))
import { protectCredentialsInWorkspaceText, registeredCredentialsFor } from './credentialReference'
import type { CanonicalAgentExecutorContext } from './shared'

const ctx = { db: {}, parsed: {}, input: { tenantId: 'tenant', userId: 'user', agentId: 'agent', runtime: { chatThreadId: 'thread', sessionId: 'session', runId: 'run' }, referenceStore: { workspaceSources: [{ kind: 'email_message', entity_id: 'email_message:123' }] } } } as unknown as CanonicalAgentExecutorContext
function judgment(findings: unknown[]) {
  mocks.generate.mockResolvedValue({ stop_reason: 'final', final_message: {}, final_text: JSON.stringify({ findings }) })
}
beforeEach(() => {
  vi.clearAllMocks()
  mocks.messageDetail.mockResolvedValue({ message: { message_id: '123', from_name: 'Sender', sent_at: '2025-08-22T00:00:00Z', subject: 'Login', body_preview: 'Pass: sample-secret' }, disclosure_receipt: { content_revision: 'abc' }, continuation_token: null })
})
describe('workspace credential protection', () => {
  it('replaces the literal value with an authorized source reference', async () => {
    judgment([{ field: 'description', quote: 'sample-secret', label: 'password', source: 'S1' }])
    const result = await protectCredentialsInWorkspaceText(ctx, { description: 'Pass: sample-secret' })
    expect(result.fields.description).toBe('Pass: [Zugangsdaten: in der Mail von Sender vom 22.08.2025 — Anzeigen](sara-credential:123:6:13:abc)')
    expect(registeredCredentialsFor('thread')).toContain('sample-secret')
  })
  it('preserves ordinary text and existing references', async () => {
    judgment([])
    const description = 'Ordinary note [Zugangsdaten — Anzeigen](sara-credential:abc:0:4:abcd)'
    expect((await protectCredentialsInWorkspaceText(ctx, { description })).fields.description).toBe(description)
  })
  it('refuses the write when the judgment is unavailable', async () => {
    mocks.generate.mockRejectedValue(new Error('provider unavailable'))
    await expect(protectCredentialsInWorkspaceText(ctx, { description: 'text' })).rejects.toThrow('workspace write was refused')
  })
})
