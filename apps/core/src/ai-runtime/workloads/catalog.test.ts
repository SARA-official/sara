import { describe, expect, it } from 'vitest'
import {
  aiWorkloadCompletionTimeoutMs,
  aiWorkloadStreamSilenceMs,
  AI_WORKLOAD_CATALOG,
  AI_WORKLOAD_CATALOG_VERSION,
  AI_WORKLOAD_RESERVATIONS,
  UnknownAIWorkloadError,
  getAIWorkloadDefinition,
  isAIWorkloadKey,
  parseAIWorkloadKey,
} from './catalog'

describe('AI workload catalog', () => {
  it('keeps semantic-memory workload reservations disabled and non-resolvable', () => {
    const expected = [
      'semantic_memory.extract.chat',
      'semantic_memory.extract.email_message',
      'semantic_memory.extract.email_thread',
      'semantic_memory.extract.email_attachment',
      'semantic_memory.wiki_edit',
      'semantic_memory.person_intelligence',
      'semantic_memory.reranking',
    ]
    const keys = AI_WORKLOAD_RESERVATIONS.map((workload) => workload.key)

    expect(keys).toEqual(expected)
    expect(new Set(keys).size).toBe(keys.length)
    expect(
      AI_WORKLOAD_RESERVATIONS.every(
        (workload) =>
          workload.state === 'reserved_disabled' &&
          workload.family === 'knowledge' &&
          workload.intended_runtime_key === workload.key
      )
    ).toBe(true)
    for (const key of keys) {
      expect(isAIWorkloadKey(key)).toBe(false)
      expect(() => parseAIWorkloadKey(key)).toThrow(UnknownAIWorkloadError)
      expect(Object.prototype.hasOwnProperty.call(AI_WORKLOAD_CATALOG, key)).toBe(false)
    }
    expect(AI_WORKLOAD_CATALOG_VERSION).toBe('2026-11-10.v2')
  })

  it('exposes stable versioned workload definitions', () => {
    expect(AI_WORKLOAD_CATALOG_VERSION).toBe('2026-11-10.v2')
    expect(getAIWorkloadDefinition('email.index_classification')).toMatchObject({
      runtime_key:'email.index_classification',family:'email',model_override:'forbidden',default_max_tokens:null,
    })
    expect(getAIWorkloadDefinition('chat.memory_write_judgment')).toMatchObject({
      contract_version: 1,
      runtime_key: 'canonical_agent.tool_intent_normalizer',
      family: 'toolbroker',
      model_override: 'forbidden',
      default_max_tokens: null,
    })
    expect(getAIWorkloadDefinition('chat.primary')).toMatchObject({
      contract_version: 1,
      runtime_key: 'canonical_agent.chat',
      model_override: 'forbidden',
    })
    expect(getAIWorkloadDefinition('provider.model_probe')).toMatchObject({
      contract_version: 1,
      runtime_key: 'provider.model_probe',
      family: 'agent',
      model_override: 'allowed',
      default_max_tokens: null,
    })
    expect(getAIWorkloadDefinition('document.page_read')).toMatchObject({
      contract_version: 1,
      runtime_key: 'document.page_read',
      family: 'knowledge',
      model_override: 'allowed',
      default_max_tokens: null,
    })
    expect(Object.keys(AI_WORKLOAD_CATALOG)).not.toContain('global.default')
    expect(getAIWorkloadDefinition('evidence_research.review')).toMatchObject({
      family: 'toolbroker',
      runtime_key: 'evidence_research',
      model_override: 'forbidden',
    })
    expect(getAIWorkloadDefinition('youtube.analysis')).toMatchObject({
      runtime_key: 'youtube.analysis',
      model_override: 'forbidden',
    })
  })

  it('leaves only the six Evidence Research workload output caps unset', () => {
    const evidenceResearchKeys = [
      'evidence_research.planning',
      'evidence_research.frontier',
      'evidence_research.evaluation',
      'evidence_research.reduction',
      'evidence_research.synthesis',
      'evidence_research.review',
    ] as const

    expect(
      Object.keys(AI_WORKLOAD_CATALOG).filter((key) => key.startsWith('evidence_research.'))
    ).toEqual(evidenceResearchKeys)
    for (const key of evidenceResearchKeys) {
      expect(getAIWorkloadDefinition(key).default_max_tokens).toBeNull()
    }
    expect(getAIWorkloadDefinition('chat.utility').default_max_tokens).toBe(600)
    expect(getAIWorkloadDefinition('chat.utility')).toMatchObject({ runtime_key: 'chat.utility', model_override: 'allowed' })
  })

  it('fails closed for unknown or blank workload names', () => {
    expect(isAIWorkloadKey('chat.primary')).toBe(true)
    expect(isAIWorkloadKey('global.default')).toBe(false)
    expect(() => parseAIWorkloadKey('global.default')).toThrow(UnknownAIWorkloadError)
    expect(() => parseAIWorkloadKey('   ')).toThrow('Unknown AI workload')
  })

  it('normalizes harmless surrounding whitespace before lookup', () => {
    expect(parseAIWorkloadKey(' chat.primary ')).toBe('chat.primary')
  })
})

describe('workload settings', () => {
  it('runs no catalog workload on the anonymous workspace default', () => {
    // On `global.default` a workload could only be changed together with everything else.
    expect(Object.values(AI_WORKLOAD_CATALOG).filter((row) => String(row.runtime_key) === 'global.default')).toEqual([])
  })
})

describe('workload generation ceilings', () => {
  it('uses silence for Chat without a total clock or changing helper limits', () => {
    const context = { runtimeKey: 'canonical_agent.chat', lane: 'chat', defaultTimeoutMs: 45_000 }
    expect(aiWorkloadCompletionTimeoutMs({ ...context, workload: 'chat.memory_pass' })).toBeNull()
    expect(aiWorkloadCompletionTimeoutMs({ ...context, workload: 'chat.primary' })).toBeNull()
    expect(aiWorkloadCompletionTimeoutMs({ ...context, workload: 'canonical_agent.chat' })).toBeNull()
    for (const workload of ['chat.primary', 'chat.companion', 'canonical_agent.chat', 'agent.execution', null]) {
      expect(aiWorkloadCompletionTimeoutMs({ ...context, workload })).toBeNull()
      expect(aiWorkloadStreamSilenceMs({ ...context, workload })).toBe(180_000)
    }
    for (const workload of ['chat.utility', 'chat.memory_pass', 'unknown.helper']) {
      expect(aiWorkloadStreamSilenceMs({ ...context, workload })).toBeNull()
    }
    expect(aiWorkloadCompletionTimeoutMs({ ...context, workload: 'chat.utility' })).toBe(45_000)
    expect(aiWorkloadCompletionTimeoutMs({ ...context, workload: 'unknown.helper' })).toBe(45_000)
  })

  it('keeps task and each declared research phase free of an implicit total clock', () => {
    const context = { runtimeKey: 'canonical_agent.chat', lane: 'research', defaultTimeoutMs: 120_000 }
    for (const key of Object.keys(AI_WORKLOAD_CATALOG).filter(key => key.startsWith('evidence_research.'))) {
      expect(aiWorkloadCompletionTimeoutMs({ ...context, workload: key })).toBeNull()
      expect(aiWorkloadStreamSilenceMs({ ...context, workload: key })).toBeNull()
    }
    for (const lane of ['task', 'research']) {
      expect(aiWorkloadCompletionTimeoutMs({ ...context, lane, workload: 'agent.execution' })).toBeNull()
      expect(aiWorkloadStreamSilenceMs({ ...context, lane, workload: 'agent.execution' })).toBeNull()
    }
    expect(aiWorkloadCompletionTimeoutMs({ ...context, workload: 'canonical_agent.chat' })).toBeNull()
  })
})
