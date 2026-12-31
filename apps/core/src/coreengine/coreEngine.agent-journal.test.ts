import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentRuntimeService, agentRuntimeService } from '../services/AgentRuntimeService'
import * as hats from '../services/hat-context'
import { prepareCanonicalChatJournalMeta, resolveAgentJournalMeta } from './coreEngine'
import type { CoreEngineRequestContext, PreparedCanonicalChatJournalMeta } from './types'

const binding = { tenantId: 'tenant-a', agentId: 'agent-a', turnId: 'turn-a', sessionId: 'session-a', runId: 'run-a' }
const context = { tenant_id: binding.tenantId, hat_id: 'unassigned-hat',
  principal: { type: 'agent' as const, id: binding.agentId } }
const authority: NonNullable<CoreEngineRequestContext['canonicalChatRunCommitAuthority']> = {
  tenantId: binding.tenantId, turnId: binding.turnId, sessionId: binding.sessionId,
  runId: binding.runId, toolCallId: 'call-a', leaseOwner: 'lease-a', leaseGeneration: 1,
}
const prepared: PreparedCanonicalChatJournalMeta = { ...binding, hatId: context.hat_id, injectionHash: 'prepared-hash' }

beforeEach(() => {
  vi.spyOn(hats, 'readUnassignedHatId').mockResolvedValue(context.hat_id)
  vi.spyOn(hats, 'getOrCreateUnassignedHatId')
  vi.spyOn(agentRuntimeService, 'getResolvedPromptPreview').mockResolvedValue({ injection_hash: 'fresh-hash' } as never)
})
afterEach(() => vi.restoreAllMocks())

describe('canonical Lean audit preparation', () => {
  it('uses the existing unassigned Hat and produces only bound audit metadata', async () => {
    const result = await prepareCanonicalChatJournalMeta(binding)
    expect(hats.readUnassignedHatId).toHaveBeenCalledWith(expect.anything(), binding.tenantId)
    expect(agentRuntimeService.getResolvedPromptPreview).toHaveBeenCalledWith(binding.tenantId, binding.agentId, context.hat_id, { initializeMissingPrompt: false })
    expect(result).toEqual({ ...prepared, injectionHash: 'fresh-hash' })
    expect(hats.getOrCreateUnassignedHatId).not.toHaveBeenCalled()
    expect(Object.keys(result!).sort()).toEqual(['agentId', 'hatId', 'injectionHash', 'runId', 'sessionId', 'tenantId', 'turnId'])
  })

  it('reuses prepared audit work only after the same freshly resolved context and run binding', async () => {
    const metadata = await resolveAgentJournalMeta(context, {
      canonicalChatRunCommitAuthority: authority, preparedAgentJournalMeta: Promise.resolve(prepared),
    })
    expect(metadata).toEqual({ agent_id: binding.agentId, hat_id: context.hat_id, injection_hash: 'prepared-hash' })
    expect(agentRuntimeService.getResolvedPromptPreview).not.toHaveBeenCalled()
  })

  it.each(['tenantId', 'agentId', 'hatId', 'turnId', 'sessionId', 'runId'] as const)(
    'uses the existing fresh preview after a prepared %s mismatch', async field => {
      const metadata = await resolveAgentJournalMeta(context, {
        canonicalChatRunCommitAuthority: authority,
        preparedAgentJournalMeta: Promise.resolve({ ...prepared, [field]: 'other' }),
      })
      expect(metadata.injection_hash).toBe('fresh-hash')
      expect(agentRuntimeService.getResolvedPromptPreview).toHaveBeenCalledWith(binding.tenantId, binding.agentId, context.hat_id)
    })

  it('does not substitute an unassigned preview for the actual resolved thread Hat', async () => {
    const metadata = await resolveAgentJournalMeta({ ...context, hat_id: 'actual-thread-hat' }, {
      canonicalChatRunCommitAuthority: authority, preparedAgentJournalMeta: Promise.resolve(prepared),
    })
    expect(metadata.hat_id).toBe('actual-thread-hat')
    expect(agentRuntimeService.getResolvedPromptPreview).toHaveBeenCalledWith(binding.tenantId, binding.agentId, 'actual-thread-hat')
  })

  it('does not use a preparation as a substitute for canonical run authority', async () => {
    const metadata = await resolveAgentJournalMeta(context, { preparedAgentJournalMeta: Promise.resolve(prepared) })
    expect(metadata.injection_hash).toBe('fresh-hash')
    expect(agentRuntimeService.getResolvedPromptPreview).toHaveBeenCalledOnce()
  })

  it('ignores prepared agent metadata for a human principal', async () => {
    const metadata = await resolveAgentJournalMeta({ ...context, principal: { type: 'human', id: 'human-a' } }, {
      canonicalChatRunCommitAuthority: authority, preparedAgentJournalMeta: Promise.resolve(prepared),
    })
    expect(metadata).toEqual({ agent_id: null, hat_id: context.hat_id, injection_hash: null })
    expect(agentRuntimeService.getResolvedPromptPreview).not.toHaveBeenCalled()
  })

  it('keeps the existing fresh path when preparation fails', async () => {
    const metadata = await resolveAgentJournalMeta(context, {
      canonicalChatRunCommitAuthority: authority, preparedAgentJournalMeta: Promise.reject(new Error('preparation failed')),
    })
    expect(metadata.injection_hash).toBe('fresh-hash')
    expect(agentRuntimeService.getResolvedPromptPreview).toHaveBeenCalledOnce()
  })

  it('contains preparation errors without creating an unhandled background rejection', async () => {
    vi.mocked(hats.readUnassignedHatId).mockRejectedValue(new Error('unavailable'))
    await expect(prepareCanonicalChatJournalMeta(binding)).resolves.toBeNull()
    expect(agentRuntimeService.getResolvedPromptPreview).not.toHaveBeenCalled()
  })

  it('does not create a Hat while preparing a reply that might be cancelled or handed back', async () => {
    vi.mocked(hats.readUnassignedHatId).mockResolvedValue(null)
    await expect(prepareCanonicalChatJournalMeta(binding)).resolves.toBeNull()
    expect(hats.getOrCreateUnassignedHatId).not.toHaveBeenCalled()
    expect(agentRuntimeService.getResolvedPromptPreview).not.toHaveBeenCalled()
  })

  it('falls back to the normal Core path when a speculative preview cannot be computed', async () => {
    vi.mocked(agentRuntimeService.getResolvedPromptPreview).mockRejectedValue(new Error('preview unavailable'))
    await expect(prepareCanonicalChatJournalMeta(binding)).resolves.toBeNull()
  })
})


describe('audit preparation cannot initialize Task configuration', () => {
  function runtimePreview() {
    const db = { selectFrom: (table: string) => {
      const query = { selectAll: () => query, where: () => query,
        executeTakeFirst: async () => table === 'agent' ? { id: binding.agentId, name: 'SARA', prompt_fragment: 'Actor instruction' } : undefined }
      return query
    } }
    const injection = { getInjectionBlock: vi.fn(async () => ({ injection_hash: 'hat-hash',
      injection_block: { prompt_fragment: '', context_pack: { compact_summary: '' } } })) }
    const prompt = { getActiveRevision: vi.fn().mockRejectedValue(new Error('Missing Task configuration')) }
    return { service: new AgentRuntimeService(db as never, injection as never, prompt), prompt }
  }

  it('passes the no-initialization option through the existing preview service', async () => {
    const { service, prompt } = runtimePreview()
    await expect(service.getResolvedPromptPreview(binding.tenantId, binding.agentId, context.hat_id,
      { initializeMissingPrompt: false })).rejects.toThrow('Missing Task configuration')
    expect(prompt.getActiveRevision).toHaveBeenCalledWith(binding.tenantId, { createIfMissing: false })
  })

  it('retains the original normal preview call contract', async () => {
    const { service, prompt } = runtimePreview()
    await expect(service.getResolvedPromptPreview(binding.tenantId, binding.agentId, context.hat_id))
      .rejects.toThrow('Missing Task configuration')
    expect(prompt.getActiveRevision).toHaveBeenCalledWith(binding.tenantId)
  })

  it('uses normal Core preparation after speculative configuration was unavailable', async () => {
    vi.mocked(agentRuntimeService.getResolvedPromptPreview).mockRejectedValueOnce(new Error('missing revision'))
      .mockResolvedValueOnce({ injection_hash: 'normal-hash' } as never)
    const preparation = await prepareCanonicalChatJournalMeta(binding)
    expect(preparation).toBeNull()
    const metadata = await resolveAgentJournalMeta(context, {
      canonicalChatRunCommitAuthority: authority, preparedAgentJournalMeta: Promise.resolve(preparation),
    })
    expect(metadata.injection_hash).toBe('normal-hash')
    expect(agentRuntimeService.getResolvedPromptPreview).toHaveBeenLastCalledWith(binding.tenantId, binding.agentId, context.hat_id)
  })
})
