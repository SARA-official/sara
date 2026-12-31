import { describe, expect, it } from 'vitest'
import { assertImmutableSubprocessDispatch, normalizeSubprocessWaitKind } from './state'
import { subprocessEnvelope } from './testFixtures'

describe('same-employee subprocess immutable state contracts', () => {
  it('keeps dispatch fields immutable and accepts only the canonical subprocess wait kind', () => {
    const dispatch = subprocessEnvelope()
    expect(() => assertImmutableSubprocessDispatch(dispatch, dispatch)).not.toThrow()
    expect(() =>
      assertImmutableSubprocessDispatch(dispatch, { ...dispatch, objective: 'mutated' })
    ).toThrow('dispatch contract fields are immutable')
    expect(normalizeSubprocessWaitKind('subprocess')).toBe('subprocess')
  })
})
