import { expect, it } from 'vitest'
import { compareStands, readStands } from './release-stands'

const active = 'a'.repeat(40), old = 'b'.repeat(40), next = 'c'.repeat(40)
const release = { commit: active, number: '20261229.185316', releasedAt: '2026-12-29T17:53:16.351Z' }
const stand = (environment: string, part: string, commit: string | null, at: string | null = null, older = false) => ({ environment, part, commit, at, older })

it('names what runs another release, whether it is older, and what is not known', () => {
  const stands = readStands([stand('hot', 'web', active, release.releasedAt), stand('stable', 'chat', old, '2026-12-28T23:50:48.000Z', true),
    stand('both', 'background', old, '2026-12-28T23:50:48.000Z', true), stand('stable', 'web', next), stand('stable', 'core', next), stand('both', 'proactive', null),
    { environment: 'both', part: 'database', version: '20261229143000', at: null }])
  const { deviating, missing } = compareStands(stands, release)
  expect(deviating.map(({ commit, older, stands }) => [commit, older, stands.map(({ environment, part }) => environment + ' ' + part)])).toEqual([
    [old, true, ['stable chat', 'both background']],
    // Its own build of the Web is no difference.
    [next, false, ['stable core']],
  ])
  expect(missing.map(({ part }) => part)).toEqual(['proactive'])
})

it('finds nothing when all run the active release, and passes on nothing but the known fields', () => {
  const stands = readStands([{ ...stand('hot', 'core', active), name: 'internal', path: '/srv/x' }, stand('else', 'core', old), stand('hot', 'web', 'main'), null])
  expect(stands).toEqual([stand('hot', 'core', active), stand('hot', 'web', null)])
  expect(compareStands(stands.slice(0, 1), release)).toEqual({ deviating: [], missing: [] })
  expect(readStands(undefined)).toEqual([])
})
