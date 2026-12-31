import { describe, expect, it } from 'vitest'
import { chatToolWaveKind } from './chatToolWave'
import { metadataMap } from '../tools/metadata'

describe('chatToolWave', () => {
  it('classifies reads, independent writes and ordinary mutations', () => {
    expect(chatToolWaveKind('workspace_read', 'chat')).toBe('read')
    expect(chatToolWaveKind('knowledge_remember', 'chat')).toBe('independent_write')
    expect(chatToolWaveKind('knowledge_remember', 'task')).toBe('serial')
    expect(chatToolWaveKind('memory_commit', 'chat')).toBe('serial')
    expect(chatToolWaveKind('knowledge_correct', 'chat')).toBe('serial')
    expect(metadataMap.knowledge_remember).toMatchObject({
      side_effects: true,
      concurrency_class: 'independent_write',
    })
  })
})
