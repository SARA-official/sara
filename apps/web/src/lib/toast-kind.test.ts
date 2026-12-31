import { describe, expect, it } from 'vitest'
import { resolveToastKind } from './toast'

describe('resolveToastKind', () => {
  it.each([
    [{ variant: 'warning' }, 'notice'],
    [{ variant: 'destructive' }, 'notice'],
    [{ variant: 'info' }, 'notice'],
    [{ variant: 'success', description: 'More text' }, 'notice'],
    [{ variant: 'default', description: 'More text' }, 'notice'],
    [{ kind: 'notice' }, 'notice'],
    [{}, 'action'],
    [{ variant: 'default' }, 'action'],
    [{ variant: 'success' }, 'action'],
    [{ variant: 'confirmation' }, 'action'],
    [{ variant: 'default', action: 'undo' }, 'action'],
    [{ variant: 'success', description: '' }, 'action'],
  ] as const)('%j -> %s', (input, kind) => {
    expect(resolveToastKind(input as never)).toBe(kind)
  })
})
