import { describe, expect, it } from 'vitest'
import {
  getAgentLoopStrategy,
  isAgentLoopVersionId,
  isRunnableAgentLoopVersionId,
  listAgentLoopVersions,
  listRunnableAgentLoopVersions,
  resolveRunnableAgentLoopVersionId,
} from '../../ai-employees/registry'
import { canonicalAgentSourceAdapters } from '../../ai-employees/canonical'

describe('canonical agent runtime policy', () => {
  it('exposes one canonical runtime as runnable and default', () => {
    expect(listRunnableAgentLoopVersions()).toEqual([
      expect.objectContaining({
        id: 'canonical',
        isDefault: true,
        isRunnable: true,
        status: 'current',
      }),
    ])
    expect(getAgentLoopStrategy('canonical').id).toBe('canonical')
    expect(Object.keys(canonicalAgentSourceAdapters).sort()).toEqual([
      'chat',
      'chore',
      'research',
      'task',
    ])
  })

  it('does not expose historical implementation versions as runtime choices', () => {
    expect(listAgentLoopVersions()).toHaveLength(1)
    expect(isAgentLoopVersionId('historical-runtime')).toBe(false)
    expect(isRunnableAgentLoopVersionId('historical-runtime')).toBe(false)
  })

  it('resolves absent and canonical requests to the same runtime', () => {
    expect(resolveRunnableAgentLoopVersionId()).toBe('canonical')
    expect(resolveRunnableAgentLoopVersionId('canonical')).toBe('canonical')
  })

  it('rejects unknown runtime identifiers', () => {
    expect(() => resolveRunnableAgentLoopVersionId('obsolete-runtime')).toThrow(
      'Unsupported AI employee loop version: obsolete-runtime'
    )
  })
})
