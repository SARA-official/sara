import { describe, expect, it } from 'vitest'

import { describeWorkspaceScope } from './workspace-scope-label'

/**
 * The credentials screens edit tenant-scoped OAuth applications and never said which
 * tenant, so an admin in more than one workspace had only memory to go on.
 */
describe('describeWorkspaceScope', () => {
  it('names the workspace when a name is available', () => {
    const scope = describeWorkspaceScope({ id: 'tenant-1', name: 'Acme' })
    expect(scope.state).toBe('named')
    expect(scope.label).toBe('Acme')
    // The id disambiguates two workspaces sharing a name, which is when this matters most.
    expect(scope.title).toContain('tenant-1')
  })

  it('falls back to the id rather than showing nothing', () => {
    const scope = describeWorkspaceScope({ id: 'tenant-1' })
    expect(scope.state).toBe('unnamed')
    expect(scope.label).toBe('tenant-1')
  })

  /**
   * The load-bearing case. A blank label would read as "no workspace involved", but these settings
   * always act on some tenant — so an undeterminable workspace must say so out loud.
   */
  it('says the workspace is unidentified rather than rendering an empty space', () => {
    for (const input of [null, undefined, {}, { id: '  ', name: '  ' }]) {
      const scope = describeWorkspaceScope(input)
      expect(scope.state).toBe('unknown')
      expect(scope.label).toBe('workspace not identified')
      expect(scope.label).not.toBe('')
      expect(scope.title).toContain('still act on one')
    }
  })

  it('ignores whitespace-only names instead of rendering blank text', () => {
    const scope = describeWorkspaceScope({ id: 'tenant-9', name: '   ' })
    expect(scope.state).toBe('unnamed')
    expect(scope.label).toBe('tenant-9')
  })
})
