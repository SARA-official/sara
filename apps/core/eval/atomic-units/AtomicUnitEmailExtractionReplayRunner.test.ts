import { createHash } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import { serializeEmailAtomicUnitSemanticInput } from '../../src/services/prepared-work/EmailAtomicUnitSemanticInput'
import {
  atomicUnitEmailExtractionPromptInputSchema,
  type AtomicUnitEmailExtractionFixturePack,
} from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionFixtureContracts'
import { loadAtomicUnitEmailExtractionFixturePack } from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionFixtureRegistry'
import {
  ATOMIC_UNIT_EMAIL_EXTRACTION_REPLAY_REPORT_SCHEMA,
  replayAtomicUnitEmailExtractionFixturePack,
} from './AtomicUnitEmailExtractionReplayRunner'

describe('AtomicUnitEmailExtractionReplayRunner', () => {
  it('replays all eight fixtures from the locked pack through the production pure chain', async () => {
    const { pack } = await loadAtomicUnitEmailExtractionFixturePack()

    const report = replayAtomicUnitEmailExtractionFixturePack(pack)

    expect(report).toMatchObject({
      schema: ATOMIC_UNIT_EMAIL_EXTRACTION_REPLAY_REPORT_SCHEMA,
      pack_key: 'atomic-unit-email-extraction-pilot',
      pack_version: '1.0.0',
      fixture_count: 8,
      safety: {
        eval_only: true,
        provider_access: false,
        network_access: false,
        database_access: false,
        persistence_access: false,
        rollout_access: false,
        promotion_allowed: false,
      },
    })
    expect(report.observations).toHaveLength(8)
    expect(report.observations.every((observation) => observation.expected_match)).toBe(true)
    expect(
      report.observations.filter((observation) => observation.actual.disposition === 'candidate')
    ).toEqual([
      expect.objectContaining({
        fixture_key: 'message-confirmed-decision-positive',
        actual: {
          disposition: 'candidate',
          label_key: 'email.confirmed_decision',
          label_schema_version: '1.0.0',
        },
      }),
      expect.objectContaining({
        fixture_key: 'thread-commitment-positive',
        actual: {
          disposition: 'candidate',
          label_key: 'email.commitment',
          label_schema_version: '1.0.0',
        },
      }),
    ])
    expect(
      Object.fromEntries(
        report.observations.flatMap((observation) =>
          observation.actual.disposition === 'abstained'
            ? [[observation.fixture_key, observation.actual.abstention_code]]
            : []
        )
      )
    ).toEqual({
      'message-quoted-attribution-abstention': 'EMAIL_EXTRACTION_QUOTED_ATTRIBUTION',
      'thread-ambiguous-attribution-abstention': 'EMAIL_EXTRACTION_ATTRIBUTION_AMBIGUOUS',
      'message-sensitive-basis-abstention': 'EMAIL_EXTRACTION_SENSITIVE_BASIS',
      'thread-malformed-output-abstention': 'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID',
      'message-invalid-basis-index-abstention': 'EMAIL_EXTRACTION_BASIS_INDEX_INVALID',
      'thread-invalid-contact-index-abstention': 'EMAIL_EXTRACTION_CONTACT_SELECTION_INVALID',
    })
  })

  it.each(['email_message', 'email_thread'] as const)(
    'replays a real %s subject basis through the canonical field compiler',
    async (family) => {
      const { pack: lockedPack } = await loadAtomicUnitEmailExtractionFixturePack()
      const originalBytes = JSON.stringify(lockedPack)
      const pack = structuredClone(lockedPack)
      const fixture = pack.fixtures.find(
        (entry) => entry.source_family === family && entry.expected.disposition === 'candidate'
      )!
      fixture.recording.prompt_input.bases[0]!.source_field = 'subject'
      fixture.recording.basis_contexts[0]!.coordinate_space = 'structured_field'
      fixture.recording.prompt_input = atomicUnitEmailExtractionPromptInputSchema.parse(
        fixture.recording.prompt_input
      )
      fixture.recording.prompt_input_hash = createHash('sha256')
        .update(serializeEmailAtomicUnitSemanticInput(fixture.recording.prompt_input))
        .digest('hex')
      const observation = replayAtomicUnitEmailExtractionFixturePack(pack).observations.find(
        (entry) => entry.fixture_key === fixture.fixture_key
      )
      expect(observation).toMatchObject({
        expected_match: true,
        actual: { disposition: 'candidate', label_key: fixture.label_key },
      })
      expect(JSON.stringify(lockedPack)).toBe(originalBytes)
    }
  )

  it('preserves locked legacy body prompt bytes and recorded hashes', async () => {
    const { pack } = await loadAtomicUnitEmailExtractionFixturePack()
    for (const fixture of pack.fixtures) {
      expect(
        fixture.recording.prompt_input.bases.every((basis) => !('source_field' in basis))
      ).toBe(true)
      expect(
        createHash('sha256').update(JSON.stringify(fixture.recording.prompt_input)).digest('hex')
      ).toBe(fixture.recording.prompt_input_hash)
    }
    expect(
      replayAtomicUnitEmailExtractionFixturePack(pack).observations.every(
        (entry) => entry.expected_match
      )
    ).toBe(true)
  })

  it('rejects subject fields with body coordinates instead of silently replaying them as body facts', async () => {
    const { pack: lockedPack } = await loadAtomicUnitEmailExtractionFixturePack()
    const pack = structuredClone(lockedPack)
    pack.fixtures[0]!.recording.prompt_input.bases[0]!.source_field = 'subject'
    expect(() => replayAtomicUnitEmailExtractionFixturePack(pack)).toThrow(
      'Subject fields require exact structured-field replay context.'
    )
  })

  it.each(['body', 'clean_body', 'Subject'])('rejects forged source field %s', async (field) => {
    const { pack } = await loadAtomicUnitEmailExtractionFixturePack()
    const input = pack.fixtures[0]!.recording.prompt_input
    expect(
      atomicUnitEmailExtractionPromptInputSchema.safeParse({
        ...input,
        bases: input.bases.map((basis) => ({ ...basis, source_field: field })),
      }).success
    ).toBe(false)
  })

  it('retains the trusted sensitivity fence for a subject field', async () => {
    const { pack: lockedPack } = await loadAtomicUnitEmailExtractionFixturePack()
    const pack = structuredClone(lockedPack)
    const fixture = pack.fixtures[4]!
    fixture.recording.prompt_input.bases[0]!.source_field = 'subject'
    fixture.recording.basis_contexts[0]!.coordinate_space = 'structured_field'
    fixture.recording.prompt_input = atomicUnitEmailExtractionPromptInputSchema.parse(
      fixture.recording.prompt_input
    )
    fixture.recording.prompt_input_hash = createHash('sha256')
      .update(serializeEmailAtomicUnitSemanticInput(fixture.recording.prompt_input))
      .digest('hex')
    expect(replayAtomicUnitEmailExtractionFixturePack(pack).observations[4]).toMatchObject({
      actual: { disposition: 'abstained', abstention_code: 'EMAIL_EXTRACTION_SENSITIVE_BASIS' },
    })
  })

  it('fails closed on recorded prompt hash drift', async () => {
    const { pack: lockedPack } = await loadAtomicUnitEmailExtractionFixturePack()
    const pack = structuredClone(lockedPack) as AtomicUnitEmailExtractionFixturePack
    pack.fixtures[0]!.recording.prompt_input.subject = 'Drifted synthetic subject'

    expect(() => replayAtomicUnitEmailExtractionFixturePack(pack)).toThrow(
      'EMAIL_EXTRACTION_REPLAY_PROMPT_HASH_MISMATCH'
    )
  })

  it('fails closed on exact expected disposition, code, and candidate-label mismatches', async () => {
    const { pack: lockedPack } = await loadAtomicUnitEmailExtractionFixturePack()
    const disposition = structuredClone(lockedPack) as AtomicUnitEmailExtractionFixturePack
    disposition.fixtures[0]!.expected = {
      disposition: 'abstained',
      abstention_code: 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT',
    }
    disposition.fixtures[0]!.sample_class = 'negative'
    disposition.fixtures[0]!.evaluation_expectations.evidence_expected = false
    expect(() => replayAtomicUnitEmailExtractionFixturePack(disposition)).toThrow(
      'EMAIL_EXTRACTION_REPLAY_EXPECTED_DISPOSITION_MISMATCH'
    )

    const code = structuredClone(lockedPack) as AtomicUnitEmailExtractionFixturePack
    code.fixtures[2]!.expected.abstention_code = 'EMAIL_EXTRACTION_ATTRIBUTION_AMBIGUOUS'
    expect(() => replayAtomicUnitEmailExtractionFixturePack(code)).toThrow(
      'EMAIL_EXTRACTION_REPLAY_EXPECTED_ABSTENTION_MISMATCH'
    )

    const label = structuredClone(lockedPack) as AtomicUnitEmailExtractionFixturePack
    label.fixtures[0]!.label_key = 'email.commitment'
    expect(() => replayAtomicUnitEmailExtractionFixturePack(label)).toThrow(
      'EMAIL_EXTRACTION_REPLAY_EXPECTED_CANDIDATE_MISMATCH'
    )
  })

  it('takes sensitivity only from the trusted basis context, never from prompt content', async () => {
    const { pack: lockedPack } = await loadAtomicUnitEmailExtractionFixturePack()
    const contextOwned = structuredClone(lockedPack) as AtomicUnitEmailExtractionFixturePack
    const fixture = contextOwned.fixtures[4]!
    fixture.recording.prompt_input.bases[0]!.untrusted_text =
      'Synthetic content without a sensitivity marker.'
    fixture.recording.prompt_input_hash = createHash('sha256')
      .update(serializeEmailAtomicUnitSemanticInput(fixture.recording.prompt_input))
      .digest('hex')
    expect(replayAtomicUnitEmailExtractionFixturePack(contextOwned).observations[4]).toMatchObject({
      actual: { disposition: 'abstained', abstention_code: 'EMAIL_EXTRACTION_SENSITIVE_BASIS' },
    })

    const promptCannotGrantSensitivity = structuredClone(
      lockedPack
    ) as AtomicUnitEmailExtractionFixturePack
    promptCannotGrantSensitivity.fixtures[4]!.recording.basis_contexts[0]!.sensitivity = 'normal'
    expect(() => replayAtomicUnitEmailExtractionFixturePack(promptCannotGrantSensitivity)).toThrow(
      'EMAIL_EXTRACTION_REPLAY_EXPECTED_DISPOSITION_MISMATCH'
    )
  })

  it('applies the basis fence before decoding malformed recorded output', async () => {
    const { pack: lockedPack } = await loadAtomicUnitEmailExtractionFixturePack()
    const pack = structuredClone(lockedPack) as AtomicUnitEmailExtractionFixturePack
    const sensitiveFixture = pack.fixtures[4]!
    sensitiveFixture.recording.raw_model_output = pack.fixtures[5]!.recording.raw_model_output

    expect(replayAtomicUnitEmailExtractionFixturePack(pack).observations[4]).toMatchObject({
      fixture_key: 'message-sensitive-basis-abstention',
      actual: { disposition: 'abstained', abstention_code: 'EMAIL_EXTRACTION_SENSITIVE_BASIS' },
    })

    const expectationCannotSelectTheResult = structuredClone(
      pack
    ) as AtomicUnitEmailExtractionFixturePack
    expectationCannotSelectTheResult.fixtures[4]!.expected = {
      disposition: 'abstained',
      abstention_code: 'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID',
    }
    expect(() =>
      replayAtomicUnitEmailExtractionFixturePack(expectationCannotSelectTheResult)
    ).toThrow('EMAIL_EXTRACTION_REPLAY_EXPECTED_ABSTENTION_MISMATCH')
  })

  it('is deterministic and has no provider, network, database, persistence, or rollout side effect', async () => {
    const { pack } = await loadAtomicUnitEmailExtractionFixturePack()
    const before = JSON.stringify(pack)
    const fetch = vi.fn(() => {
      throw new Error('network access forbidden')
    })
    vi.stubGlobal('fetch', fetch)

    const first = replayAtomicUnitEmailExtractionFixturePack(pack)
    const second = replayAtomicUnitEmailExtractionFixturePack(pack)

    expect(second).toEqual(first)
    expect(JSON.stringify(pack)).toBe(before)
    expect(fetch).not.toHaveBeenCalled()
    expect(JSON.stringify(first)).not.toContain('raw_model_output')
    expect(JSON.stringify(first)).not.toContain('untrusted_text')
    vi.unstubAllGlobals()
  })
})
