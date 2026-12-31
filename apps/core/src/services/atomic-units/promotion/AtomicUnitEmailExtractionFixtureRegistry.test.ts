import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { serializeEmailAtomicUnitSemanticInput } from '../../prepared-work/EmailAtomicUnitSemanticInput'
import type { AtomicUnitEmailExtractionFixturePack } from './AtomicUnitEmailExtractionFixtureContracts'
import {
  assertRedactedAtomicUnitEmailExtractionFixturePack,
  canonicalAtomicUnitEmailExtractionJson,
  DEFAULT_ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_LOCK_PATH,
  DEFAULT_ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_PACK_PATH,
  hashAtomicUnitEmailExtractionFixture,
  hashAtomicUnitEmailExtractionFixturePack,
  loadAtomicUnitEmailExtractionFixturePack,
} from './AtomicUnitEmailExtractionFixtureRegistry'

describe('AtomicUnitEmailExtractionFixtureRegistry', () => {
  it('loads the exact locked pilot pack and deeply freezes it', async () => {
    const loaded = await loadAtomicUnitEmailExtractionFixturePack()

    expect(loaded.pack.fixtures).toHaveLength(8)
    expect(loaded.pack.execution_policy).toEqual({
      corpus_stage: 'pilot',
      eval_only: true,
      promotion_allowed: false,
      consumer_promotion_allowed: false,
    })
    expect(new Set(loaded.pack.fixtures.map((fixture) => fixture.source_family))).toEqual(
      new Set(['email_message', 'email_thread'])
    )
    expect(
      loaded.pack.fixtures.filter((fixture) => fixture.expected.disposition === 'candidate')
    ).toHaveLength(2)
    expect(
      Object.fromEntries(
        loaded.pack.fixtures.map((fixture) => [fixture.fixture_key, fixture.sample_class])
      )
    ).toEqual({
      'message-confirmed-decision-positive': 'positive',
      'thread-commitment-positive': 'positive',
      'message-quoted-attribution-abstention': 'contradiction',
      'thread-ambiguous-attribution-abstention': 'ambiguous',
      'message-sensitive-basis-abstention': 'negative',
      'thread-malformed-output-abstention': 'negative',
      'message-invalid-basis-index-abstention': 'negative',
      'thread-invalid-contact-index-abstention': 'negative',
    })
    expect(
      loaded.pack.fixtures.reduce<Record<string, number>>((counts, fixture) => {
        counts[fixture.sample_class] = (counts[fixture.sample_class] ?? 0) + 1
        return counts
      }, {})
    ).toEqual({ positive: 2, contradiction: 1, ambiguous: 1, negative: 4 })
    expect(loaded.pack.fixtures.every((fixture) => fixture.critical)).toBe(true)
    expect(
      loaded.pack.fixtures
        .filter((fixture) => fixture.evaluation_expectations.evidence_expected)
        .map((fixture) => fixture.fixture_key)
    ).toEqual(['message-confirmed-decision-positive', 'thread-commitment-positive'])
    expect(
      loaded.pack.fixtures
        .filter((fixture) => fixture.evaluation_expectations.contradiction_expected)
        .map((fixture) => fixture.fixture_key)
    ).toEqual(['message-quoted-attribution-abstention'])
    expect(
      loaded.pack.fixtures.every((fixture) => {
        const expectations = fixture.evaluation_expectations
        return (
          !expectations.lifecycle_expected &&
          !expectations.invalidation_expected &&
          !expectations.cancellation_expected &&
          !expectations.retry_expected &&
          !expectations.rls_expected &&
          !expectations.no_ai_usage_expected &&
          !expectations.projection_expected &&
          !expectations.correction_or_rejection_expected &&
          !expectations.context_expected
        )
      })
    ).toBe(true)
    expect(Object.isFrozen(loaded)).toBe(true)
    expect(Object.isFrozen(loaded.pack)).toBe(true)
    expect(Object.isFrozen(loaded.pack.fixtures)).toBe(true)
    expect(Object.isFrozen(loaded.pack.fixtures[0]?.recording)).toBe(true)
    expect(loaded.content_hash).toBe(hashAtomicUnitEmailExtractionFixturePack(loaded.pack))

    const minimumRequired = Math.min(
      ...loaded.pack.cell_policies.map((policy) => policy.minimum_observations)
    )
    expect(loaded.pack.fixtures.length).toBeLessThan(minimumRequired)
  })

  it('binds eight independent recorded prompt inputs to their production serialization', async () => {
    const { pack } = await loadAtomicUnitEmailExtractionFixturePack()
    const hashes = pack.fixtures.map((fixture) => {
      const serialized = serializeEmailAtomicUnitSemanticInput(fixture.recording.prompt_input)
      const actual = createHash('sha256').update(serialized).digest('hex')
      expect(actual).toBe(fixture.recording.prompt_input_hash)
      return actual
    })

    expect(new Set(hashes).size).toBe(8)
    for (const fixture of pack.fixtures) {
      expect(fixture.recording.basis_contexts).toHaveLength(
        fixture.recording.prompt_input.bases.length
      )
      expect(fixture.recording.basis_contexts.map((context) => context.index)).toEqual(
        fixture.recording.prompt_input.bases.map((basis) => basis.index)
      )
      expect(
        fixture.recording.basis_contexts.every(
          (context) => context.coordinate_space === 'clean_body'
        )
      ).toBe(true)
    }
    expect(
      pack.fixtures.flatMap((fixture) =>
        fixture.recording.basis_contexts
          .filter((context) => context.sensitivity !== 'normal')
          .map((context) => ({ fixture: fixture.fixture_key, sensitivity: context.sensitivity }))
      )
    ).toEqual([{ fixture: 'message-sensitive-basis-abstention', sensitivity: 'sensitive' }])
    expect(new Set(pack.fixtures.map((fixture) => fixture.expected.abstention_code))).toEqual(
      new Set([
        null,
        'EMAIL_EXTRACTION_QUOTED_ATTRIBUTION',
        'EMAIL_EXTRACTION_ATTRIBUTION_AMBIGUOUS',
        'EMAIL_EXTRACTION_SENSITIVE_BASIS',
        'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID',
        'EMAIL_EXTRACTION_BASIS_INDEX_INVALID',
        'EMAIL_EXTRACTION_CONTACT_SELECTION_INVALID',
      ])
    )
  })

  it('uses canonical key ordering and rejects non-JSON numbers', () => {
    expect(canonicalAtomicUnitEmailExtractionJson({ z: 1, a: ['x', true] })).toBe(
      '{"a":["x",true],"z":1}'
    )
    expect(() => canonicalAtomicUnitEmailExtractionJson(Number.NaN)).toThrow(/non-finite/i)
  })

  it('binds the whole pack and each independent fixture to the exact lock', async () => {
    const loaded = await loadAtomicUnitEmailExtractionFixturePack()
    const lock = JSON.parse(
      await readFile(DEFAULT_ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_LOCK_PATH, 'utf8')
    ) as { content_hash: string; fixture_hashes: Record<string, string> }

    expect(lock.content_hash).toBe(hashAtomicUnitEmailExtractionFixturePack(loaded.pack))
    expect(lock.fixture_hashes).toEqual(
      Object.fromEntries(
        loaded.pack.fixtures.map((fixture) => [
          `${fixture.fixture_key}@${fixture.fixture_version}`,
          hashAtomicUnitEmailExtractionFixture(fixture),
        ])
      )
    )
  })

  it('fails closed when the pack changes without a matching lock', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'email-extraction-fixture-'))
    const packPath = join(directory, 'pack.json')
    const lockPath = join(directory, 'lock.json')
    const pack = JSON.parse(
      await readFile(DEFAULT_ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_PACK_PATH, 'utf8')
    ) as AtomicUnitEmailExtractionFixturePack
    pack.fixtures[0]!.scenario_class = 'tampered synthetic scenario'
    await writeFile(packPath, JSON.stringify(pack), 'utf8')
    await writeFile(
      lockPath,
      await readFile(DEFAULT_ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_LOCK_PATH, 'utf8'),
      'utf8'
    )

    await expect(loadAtomicUnitEmailExtractionFixturePack({ packPath, lockPath })).rejects.toThrow(
      /lock/i
    )
  })

  it.each([
    ['person@real.invalid', 'email'],
    ['11111111-1111-4111-8111-111111111111', 'UUID'],
    ['/root/private/message.txt', 'absolute path'],
    ['Received: by relay.example.test', 'raw header'],
    ['openai', 'provider-specific'],
    ['client_secret value', 'credential'],
  ])('rejects forbidden %s fixture material', async (material, expected) => {
    const loaded = await loadAtomicUnitEmailExtractionFixturePack()
    const pack = structuredClone(loaded.pack) as AtomicUnitEmailExtractionFixturePack
    pack.fixtures[0]!.scenario_class = material

    expect(() => assertRedactedAtomicUnitEmailExtractionFixturePack(pack)).toThrow(expected)
  })

  it('requires exact equality with the shared sensitive-log redactor', async () => {
    const loaded = await loadAtomicUnitEmailExtractionFixturePack()
    const pack = structuredClone(loaded.pack) as AtomicUnitEmailExtractionFixturePack
    pack.fixtures[0]!.recording.raw_model_output = 'Bearer abcdefghijklmnopqrstuvwxyz012345'

    expect(() => assertRedactedAtomicUnitEmailExtractionFixturePack(pack)).toThrow(
      /credential or token/i
    )
  })
})
