// What the detached memory pass still shows of an image after its file, or the mail it came from, was blocked.
import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'

const rights = vi.hoisted(() => ({ readableAssets: vi.fn() }))
const row = (id: string, content: string, role: string) => ({ id, content, role, semantic_type: 'plain', thread_id: 'thread', ai_context_enabled: true })
const rows = [row('question', 'What is this?', 'user'), row('reply', 'A door.', 'assistant')]
vi.mock('../../../db/operations/chatFileRights', () => rights)
vi.mock('../../../db/repositories/agentSession', async original => ({ ...await original<object>(), listMemoryPassOwnStepsPage: async () => ({ rows: [], next: null }) }))
vi.mock('../../../ai-employees/canonical/sources/chat/attachments', () => ({ chatAttachments: async () => [] }))
vi.mock('../../../ai-employees/canonical/sources/chat/replayEvidence', () => ({ verifiedAssetCarriers: async () => new Set(), allowedReadCalls: async () => new Set() }))
vi.mock('../../../ai-employees/canonical/sharedVoice', () => ({ loadSourceTurnOwnerPrompt: async () => ({}) }))
vi.mock('../../../ai-employees/canonical/runtime/loopToolSupport', () => ({ chatMessageReplayFingerprint: (message: { content: string }) => message.content }))
vi.mock('../../retrieval/ChatReadGatewayService', () => ({ ChatReadGatewayService: class { readSourceTitleMetadata = async () =>
  rows.map(({ id, content }) => ({ ref: 'chat_message:' + id, content_hash: createHash('sha256').update(content).digest('hex') })) } }))
import { revalidateChatMemoryPassDelta, type ChatMemoryPassDelta } from '../../../ai-employees/canonical/runtime/chatMemoryPassWire'
import { projectChatMemoryPassDelta } from './ChatMemoryPassRequestBuilder'

const query = (result: unknown[]): unknown => new Proxy({}, { get: (_, key) => key === 'execute' ? async () => result : key === 'then' ? undefined : () => query(result) })
const db = { selectFrom: (table: string) => query(table === 'chat_messages' ? rows : []) } as never

it('leaves out a blocked image, also its name, and goes on with the rest', async () => {
  const source = { tenantId: 'tenant', requestedByUserId: 'owner', threadId: 'thread', sessionId: 'session', turnId: 'turn', sourceRunId: 'run', userMessageId: 'question', replyMessageId: 'reply' }
  const origin = { source_run_ref: 'agent_session_run:run' }
  const delta: ChatMemoryPassDelta = { schema: 'sara.chat-memory-pass-delta.v1', previous_pass_ref: null, previous_source_run_ref: null, sources: [{ source, reply: { id: 'reply', content: 'A door.' }, checkpoint: { id: 'checkpoint',
    messages: [{ role: 'user', content: 'What is this?' }, ...['open', 'closed'].map(id => ({ role: 'user' as const, content: 'Image `' + id + '.png`.', image_ref: { asset_id: id, asset_version_id: id + '-version' } }))],
    message_metadata: [{ ...origin, provenance: 'user_input', source_identity: 'chat_message:question' }, ...['open', 'closed'].map(id => ({ ...origin, provenance: 'runtime_context', source_identity: 'image_reference:' + id + '-version' }))] } }] }
  rights.readableAssets.mockResolvedValue([{ version: 'open-version' }])
  const { body, images } = projectChatMemoryPassDelta(source, await revalidateChatMemoryPassDelta(db, source, delta))
  expect(rights.readableAssets).toHaveBeenCalledWith(db, expect.objectContaining({ tenantId: 'tenant', userId: 'owner', threadId: 'thread' }), ['open', 'closed'])
  expect(images).toEqual([{ asset_id: 'open', asset_version_id: 'open-version' }])
  expect(JSON.stringify(body)).toContain('What is this?')
  expect(JSON.stringify(body)).toContain('open.png')
  expect(JSON.stringify(body)).not.toContain('closed.png')
})
