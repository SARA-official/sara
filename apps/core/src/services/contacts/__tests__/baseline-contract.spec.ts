/**
 * Static contract checks for W00-A2 fixtures.
 * This file intentionally imports no Core service, database, or provider.
 */
import assert from 'node:assert/strict'
import { it } from 'vitest'
import { baselineFixtures } from './fixtures/baseline'

it('keeps baseline fixtures synthetic and contract-safe', () => {
  const fixtureText = JSON.stringify(baselineFixtures)

  assert.doesNotMatch(fixtureText, /password|secret|token|api[_-]?key|BEGIN [A-Z ]+ PRIVATE KEY/i)
  assert.match(fixtureText, /@invalid\.test/)
  assert.equal(Object.keys(baselineFixtures.tenants).length, 2)
  assert.equal(Object.keys(baselineFixtures.users).length, 3)
  assert.equal(baselineFixtures.contacts.alphaUnknownSource.source, null)
  assert.equal(baselineFixtures.contacts.alphaTrashed.purgeAt, '2030-01-31T00:00:00.000Z')
  assert.equal(baselineFixtures.sendTimeout.state, 'delivery_unknown')

  for (const waiting of Object.values(baselineFixtures.waiting)) {
    assert.ok(['complete', 'partial', 'unknown'].includes(waiting.quality))
    if (waiting.quality === 'unknown') assert.equal(waiting.value, null)
  }
  for (const candidate of Object.values(baselineFixtures.unmatched)) {
    assert.ok(candidate.addressRef.startsWith('addr-'))
    assert.ok(candidate.normalized.endsWith('@invalid.test'))
  }
})
