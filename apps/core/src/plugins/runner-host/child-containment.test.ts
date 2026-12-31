import { DetachedNodeProcess } from '@sara/plugin-runner'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  CHILD_CONTAINMENT_ENV,
  CHILD_CONTAINMENT_OWNER_ENV,
  DEVELOPMENT_SCOPE_LIMITS,
  resetChildContainmentForTests,
  resolveChildProcessPort,
  type ChildProcessPort,
  type ScopeProcessFactory,
} from './child-containment'

const input = (env: Record<string, string | undefined>) => ({
  env,
  nodeExecutable: '/opt/node/bin/node',
  cwd: '/srv/sara/.sara-releases/dev/current',
})

const fakePort: ChildProcessPort = {
  spawn: () => {
    throw new Error('not used')
  },
}

afterEach(() => resetChildContainmentForTests())

describe('runner-host child containment selection (TD-046 S1)', () => {
  it('keeps the uncontained detached port when the variable is unset or empty', async () => {
    const factory = vi.fn<Parameters<ScopeProcessFactory>, ReturnType<ScopeProcessFactory>>()
    expect(await resolveChildProcessPort(input({}), factory)).toBeInstanceOf(DetachedNodeProcess)
    expect(
      await resolveChildProcessPort(input({ [CHILD_CONTAINMENT_ENV]: '' }), factory)
    ).toBeInstanceOf(DetachedNodeProcess)
    expect(factory).not.toHaveBeenCalled()
  })

  it('refuses an unknown containment mode instead of falling back', async () => {
    const factory = vi.fn<Parameters<ScopeProcessFactory>, ReturnType<ScopeProcessFactory>>()
    await expect(
      resolveChildProcessPort(input({ [CHILD_CONTAINMENT_ENV]: 'systemd' }), factory)
    ).rejects.toThrow(/must be unset or "systemd-scope"/u)
    expect(factory).not.toHaveBeenCalled()
  })

  it('composes the scope port once with runner limits and a cwd-derived owner key', async () => {
    const factory = vi.fn<Parameters<ScopeProcessFactory>, ReturnType<ScopeProcessFactory>>(
      async () => fakePort
    )
    const env = { [CHILD_CONTAINMENT_ENV]: 'systemd-scope' }
    expect(await resolveChildProcessPort(input(env), factory)).toBe(fakePort)
    expect(await resolveChildProcessPort(input(env), factory)).toBe(fakePort)
    expect(factory).toHaveBeenCalledTimes(1)
    const [config] = factory.mock.calls[0] ?? []
    expect(config).toMatchObject({
      nodeExecutable: '/opt/node/bin/node',
      unitPrefix: 'sara-plugin-',
      limits: DEVELOPMENT_SCOPE_LIMITS,
    })
    expect(config?.ownerKey).toMatch(/^c[0-9a-f]{12}$/u)
  })

  it('uses an explicit owner key when one is configured', async () => {
    const factory = vi.fn<Parameters<ScopeProcessFactory>, ReturnType<ScopeProcessFactory>>(
      async () => fakePort
    )
    await resolveChildProcessPort(
      input({
        [CHILD_CONTAINMENT_ENV]: 'systemd-scope',
        [CHILD_CONTAINMENT_OWNER_ENV]: 'devpreview',
      }),
      factory
    )
    expect(factory.mock.calls[0]?.[0].ownerKey).toBe('devpreview')
  })

  it('fails closed when the host cannot contain, and retries on the next run', async () => {
    const factory = vi
      .fn<Parameters<ScopeProcessFactory>, ReturnType<ScopeProcessFactory>>()
      .mockRejectedValueOnce(new Error('containment unavailable'))
      .mockResolvedValueOnce(fakePort)
    const env = { [CHILD_CONTAINMENT_ENV]: 'systemd-scope' }
    await expect(resolveChildProcessPort(input(env), factory)).rejects.toThrow(
      'containment unavailable'
    )
    expect(await resolveChildProcessPort(input(env), factory)).toBe(fakePort)
  })

  it('the real factory refuses on a host without the capability (no fallback port)', async () => {
    await expect(
      resolveChildProcessPort({
        env: { [CHILD_CONTAINMENT_ENV]: 'systemd-scope' },
        nodeExecutable: 'relative-node',
        cwd: '/tmp',
      })
    ).rejects.toThrow(/containment \(systemd-scope\) is unavailable/u)
  })
})
