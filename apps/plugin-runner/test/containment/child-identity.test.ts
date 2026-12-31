import { describe, expect, it } from 'vitest'

import {
  ChildIdentityUnavailableError,
  capabilityMask,
  identityDropArguments,
  parsePasswdEntry,
  resolveChildIdentity,
  type ChildIdentityDependencies,
} from '../../src/containment/child-identity'

// TD-046 S4 unit suite: resolving the child identity by name and proving the runner can switch to
// it, against fake passwd / status / executables. No user is created and no uid is switched here.

const RUNNER = { uid: 990, euid: 990, gid: 990, egid: 990 }
// CapEff with exactly CAP_SETGID (bit 6) and CAP_SETUID (bit 7): 0xc0.
const STATUS_WITH_CAPS = 'Name:\tnode\nCapInh:\t0000000000000000\nCapEff:\t00000000000000c0\n'
const STATUS_WITHOUT_CAPS = 'Name:\tnode\nCapEff:\t0000000000000000\n'

const deps = (overrides: Partial<ChildIdentityDependencies> = {}): ChildIdentityDependencies => ({
  lookupPasswd: async (name) =>
    name === 'sara-plugin'
      ? 'sara-plugin:x:991:991::/var/lib/sara/plugins:/usr/sbin/nologin\n'
      : null,
  runnerIds: () => RUNNER,
  readSelfStatus: () => STATUS_WITH_CAPS,
  isExecutable: (path) => path === '/usr/bin/setpriv',
  ...overrides,
})

describe('child identity resolution (TD-046 S4)', () => {
  it('resolves the configured user by name to numeric ids', async () => {
    await expect(resolveChildIdentity('sara-plugin', deps())).resolves.toEqual({
      user: 'sara-plugin',
      uid: 991,
      gid: 991,
    })
  })

  it('builds the setpriv drop with numeric ids, cleared groups and capability sets, and nnp', () => {
    expect(identityDropArguments({ user: 'sara-plugin', uid: 991, gid: 992 })).toEqual([
      '--reuid=991',
      '--regid=992',
      '--clear-groups',
      '--no-new-privs',
      '--inh-caps=-all',
      '--ambient-caps=-all',
    ])
  })

  const refusals: Array<[string, string, Partial<ChildIdentityDependencies>, RegExp]> = [
    ['a user that does not exist', 'sara-plugin-missing', {}, /does not exist/u],
    ['an invalid user name', 'Sara;rm', {}, /must match/u],
    [
      'a user resolving to root',
      'sara-plugin',
      { lookupPasswd: async () => 'sara-plugin:x:0:0::/:/bin/sh' },
      /never run as root/u,
    ],
    [
      "the runner's own uid (a single shared user is no boundary)",
      'sara-plugin',
      { lookupPasswd: async () => 'sara-plugin:x:990:991::/:/usr/sbin/nologin' },
      /as itself/u,
    ],
    [
      "the runner's own gid",
      'sara-plugin',
      { lookupPasswd: async () => 'sara-plugin:x:991:990::/:/usr/sbin/nologin' },
      /shares the runner's gid/u,
    ],
    [
      'a passwd line for a different name',
      'sara-plugin',
      { lookupPasswd: async () => 'other:x:991:991::/:/usr/sbin/nologin' },
      /not recognisable/u,
    ],
    ['a missing setpriv', 'sara-plugin', { isExecutable: () => false }, /setpriv/u],
    [
      'a non-root runner without CAP_SETUID/CAP_SETGID',
      'sara-plugin',
      { readSelfStatus: () => STATUS_WITHOUT_CAPS },
      /CAP_SETUID and CAP_SETGID/u,
    ],
    [
      'a runner with only CAP_SETUID',
      'sara-plugin',
      { readSelfStatus: () => 'CapEff:\t0000000000000080\n' },
      /CAP_SETUID and CAP_SETGID/u,
    ],
  ]

  it.each(refusals)('fails closed on %s', async (_label, user, overrides, message) => {
    const attempt = resolveChildIdentity(user, deps(overrides))
    await expect(attempt).rejects.toBeInstanceOf(ChildIdentityUnavailableError)
    await expect(attempt).rejects.toThrow(message)
  })

  it('a root runner may switch without the capability probe (systemd-scope hosts)', async () => {
    await expect(
      resolveChildIdentity(
        'sara-plugin',
        deps({
          runnerIds: () => ({ uid: 0, euid: 0, gid: 0, egid: 0 }),
          readSelfStatus: () => STATUS_WITHOUT_CAPS,
        })
      )
    ).resolves.toMatchObject({ uid: 991 })
  })

  it('parses passwd and status strictly', () => {
    expect(parsePasswdEntry('a:x:1:2:g:/h:/s', 'a')).toEqual({ uid: 1, gid: 2 })
    expect(parsePasswdEntry('a:x:1:2:g:/h', 'a')).toBeNull()
    expect(parsePasswdEntry('a:x:-1:2:g:/h:/s', 'a')).toBeNull()
    expect(parsePasswdEntry('a:x:4294967295:2:g:/h:/s', 'a')).toBeNull()
    expect(capabilityMask(STATUS_WITH_CAPS, 'CapEff')).toBe(0xc0n)
    expect(capabilityMask(STATUS_WITH_CAPS, 'CapAmb')).toBeNull()
  })
})
