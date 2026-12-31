import { describe, expect, test } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { runReplayPack } from './runReplayPack'

describe('regression replay pack', () => {
  test('contains at least 20 hard-case fixtures and passes baseline replay', () => {
    const fixtures = JSON.parse(
      readFileSync(join(__dirname, 'fixtures', 'regression-pack.v1.json'), 'utf8')
    ) as Array<unknown>

    expect(fixtures.length).toBeGreaterThanOrEqual(20)

    const summary = runReplayPack(fixtures as any)
    expect(summary.failures).toEqual([])
  })
})
