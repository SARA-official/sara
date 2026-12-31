import { expect, it, vi } from 'vitest'
import { createCanonicalAgentToolReferenceStore } from '../loopPromptCompaction'
import { dispatchCanonicalAgentOperation, type CanonicalAgentOperationContext } from './canonicalToolDispatch'

it('passes the original answer, admitted source and omission to the writer exactly once', async () => {
  const referenceStore = createCanonicalAgentToolReferenceStore()
  referenceStore.currentTurnWorkspaceSources.push({
    title: 'Project summary', kind: 'document', entity_type: 'asset',
    entity_id: 'cf238ece-8675-4dbd-956f-21ce923b6073', tool: 'connected_system_read',
  })
  const executeTool = vi.fn<CanonicalAgentOperationContext['sourceAdapter']['executeTool']>()
    .mockResolvedValue(JSON.stringify({ status: 'success' }))
  const context: CanonicalAgentOperationContext = {
    db: {} as CanonicalAgentOperationContext['db'],
    tenantId: 'tenant', userId: 'owner', agentId: 'agent', chatTurnId: 'turn', sourceType: 'chat',
    sourceAdapter: { injectHiddenFields: async () => ({ thread_id: 'thread' }), executeTool },
    state: {
      referenceStore, context: {} as CanonicalAgentOperationContext['state']['context'],
      session: { id: 'session' },
      run: { id: 'run', tool_scope_hash: null, tool_scope_snapshot_json: {}, lease_owner: null, lease_generation: null },
    },
  }
  const unknown = 'board:3caba3da-63fd-4365-bea9-26982515e9ad'
  const operation = await dispatchCanonicalAgentOperation(context, 'chat_message_create', {
    content: 'The summary is ready.', response_language: 'en',
    sources: [{ ref: 'asset:cf238ece-8675-4dbd-956f-21ce923b6073' }, { ref: unknown }],
  }, null)
  expect(operation).not.toHaveProperty('sourceCorrection')
  expect(JSON.parse(await operation.execute({}))).toMatchObject({ status: 'success' })
  expect(executeTool).toHaveBeenCalledOnce()
  const { payload } = executeTool.mock.calls[0]![0]
  expect(payload.sources).toEqual([expect.objectContaining({ title: 'Project summary' })])
  expect(payload.source_omissions).toEqual([expect.objectContaining({ reason: 'no_match' })])
  expect(payload.content).toBe('The summary is ready.')
  expect(JSON.stringify(payload)).not.toContain(unknown)
})
