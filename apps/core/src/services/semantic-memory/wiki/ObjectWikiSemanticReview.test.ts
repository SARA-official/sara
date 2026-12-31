import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import {
  OBJECT_WIKI_MODEL_MAX_TOKENS,
  type ObjectWikiPersistedContent,
} from './ObjectWikiProjectionContracts'
import {
  OBJECT_WIKI_SEMANTIC_REVIEW_RULES,
  ObjectWikiSemanticReviewError,
  ObjectWikiSemanticReviewer,
  objectWikiSemanticReviewCandidates,
  type ObjectWikiSemanticReviewEvidence,
} from './ObjectWikiSemanticReview'
import { ObjectWikiSourceWithdrawnError } from './ObjectWikiProjectionGenerator'

const UNIT_A = '11111111-1111-4111-8111-111111111111'
const UNIT_B = '22222222-2222-4222-8222-222222222222'
const SYSTEM_PREFIX = `shared SARA voice\n${OBJECT_WIKI_SEMANTIC_REVIEW_RULES}`
const NOW = '2026-10-20T00:00:00.000Z'

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function semanticChecks(action: 'keep' | 'reword' | 'reject', language = 'en') {
  return {
    context_faithfulness: 'faithful' as const,
    current_state_support: 'not_claimed' as const,
    rendered_language: action === 'reject' ? null : language,
  }
}

function item(itemKey: string, statement: string, unitId: string) {
  return { item_key: itemKey, section: 'current', statement, rendering: 'llm', unit_ids: [unitId],
    unit_heads: [], support_state: 'supported', confirmation_state: 'confirmed', contested: false,
    observed_at: null, valid_from: null, valid_until: null, limitations: [], sources: [],
    last_revision_id: null }
}

function content(): ObjectWikiPersistedContent {
  return {
    schema: 'object_wiki.contact.v1', record_type: 'object_wiki', language: 'en',
    subject: { object_type: 'contact', object_id: 'contact', display_name: 'Lea' },
    summary: { statement: 'Lea leads sales. She owns finance.', unit_ids: [UNIT_A, UNIT_B] },
    sections: [
      { key: 'current', items: [item('wi_a', 'Lea leads sales.', UNIT_A),
        item('wi_b', 'Lea owns all finance.', UNIT_B)] },
      { key: 'recent_changes', items: [item('wi_recent_b', 'Lea owns all finance.', UNIT_B)] },
      { key: 'sources', items: [] },
    ],
    coverage: { input_units: 2, represented_units: 2, omitted: [] }, limitations: [],
    generation: { state: 'current', reason: null, generated_at: '2026-10-20T00:00:00.000Z',
      fingerprint: 'f', prompt_version: 'p', renderer_version: 'r', model: null,
      llm_items_accepted: 2, llm_items_dropped: {}, deterministic_items: 0 },
  } as ObjectWikiPersistedContent
}

function evidenceFor(page: ObjectWikiPersistedContent): ObjectWikiSemanticReviewEvidence[] {
  return objectWikiSemanticReviewCandidates(page).map((candidate) => ({
    candidate_id: candidate.candidate_id,
    units: candidate.unit_ids
      .map((unitId) => ({ unit_id: unitId, value: `value ${unitId}`, qualifiers: '{}',
        observed_at: '2026-10-20T00:00:00.000Z', valid_from: null, valid_until: null,
        source_refs: [`chat_message:${unitId}`],
        sources: [{ source_ref: `chat_message:${unitId}`, status: 'ok' as const,
          passage: `Original ${unitId}`, source_context: 'Project Atlas planning',
          observed_at: '2026-10-20T00:00:00.000Z',
          content_hash: `hash-${unitId}` }] })),
  }))
}

describe('ObjectWikiSemanticReviewer', () => {
  it.each(['Unknown', 'Duplicate'])('distinguishes %s evidence before sending anything', async mode => {
    const page = content()
    const evidence = evidenceFor(page)
    evidence.push({ ...evidence[0]!, candidate_id: mode === 'Unknown' ? 'unknown' : evidence[0]!.candidate_id })
    const complete = vi.fn()
    await expect(new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'owner', now: NOW, content: page, evidence,
    })).rejects.toThrow(`${mode} evidence candidate id.`)
    expect(complete).not.toHaveBeenCalled()
  })

  it('reports a source withdrawn during the review as that, not as an unavailable model', async () => {
    const page = content(), withdrawn = new ObjectWikiSourceWithdrawnError()
    await expect(new ObjectWikiSemanticReviewer({ complete: vi.fn().mockRejectedValue(withdrawn) }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })).rejects.toBe(withdrawn)
  })

  it('keeps, rewords and rejects exact candidates without deterministic fallback', async () => {
    const page = content()
    const candidates = objectWikiSemanticReviewCandidates(page)
    const systemPrefix = vi.fn().mockResolvedValue(SYSTEM_PREFIX)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate) => candidate.candidate_id === 'summary:1'
          ? { candidate_id: candidate.candidate_id, outcome: 'embellished', action: 'reword',
              replacement: 'She supports finance.', ...semanticChecks('reword') }
          : candidate.candidate_id === 'item:wi_a'
            ? { candidate_id: candidate.candidate_id, outcome: 'embellished', action: 'reword',
                replacement: 'Lea supports sales.', ...semanticChecks('reword') }
          : candidate.candidate_id === 'item:wi_b'
            ? { candidate_id: candidate.candidate_id, outcome: 'wrongly_combined', action: 'reject',
                ...semanticChecks('reject') }
            : { candidate_id: candidate.candidate_id, outcome: 'supported', action: 'keep',
                ...semanticChecks('keep') }) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, systemPrefix).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })

    expect(systemPrefix).toHaveBeenCalledWith({ tenantId: 'tenant', userId: 'user' })
    expect(complete.mock.calls[0][0].maxTokens).toBe(OBJECT_WIKI_MODEL_MAX_TOKENS)
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({
      system: expect.stringMatching(/^shared SARA voice\n/),
      user: expect.stringContaining('"instruction_authority":false'),
    }))
    expect(complete.mock.calls[0][0].system).toMatch(
      new RegExp(`^${SYSTEM_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`)
    )
    expect(complete.mock.calls[0][0].system).toContain(
      'context_faithfulness, current_state_support, and rendered_language'
    )
    const effectiveReviewRules = complete.mock.calls[0][0].system
      .slice('shared SARA voice\n'.length)
    expect(Buffer.byteLength(OBJECT_WIKI_SEMANTIC_REVIEW_RULES)).toBe(1_284)
    expect(sha256(OBJECT_WIKI_SEMANTIC_REVIEW_RULES))
      .toBe('e22066df1ae53bee6c7aab110973526436df6e8a3335c456eed87c149d867add')
    expect(effectiveReviewRules.startsWith(`${OBJECT_WIKI_SEMANTIC_REVIEW_RULES}\n`)).toBe(true)
    const establishedReviewPrefix = effectiveReviewRules.slice(0, 1_455)
    expect(sha256(establishedReviewPrefix))
      .toBe('e728e8499e893ecc41963f7d4ff233037f7be236392ad0198994fe32b298a562')
    expect(effectiveReviewRules.slice(1_455)).toContain('DATA.subject identifies the page subject')
    expect(effectiveReviewRules.slice(1_455)).toContain('confirmation state cannot override contradictory original evidence')
    expect(effectiveReviewRules.slice(1_455)).toContain('explicitly name the project or product supplied by source_context')
    expect(sha256(effectiveReviewRules.slice(0, OBJECT_WIKI_SEMANTIC_REVIEW_RULES.length)))
      .toBe('e22066df1ae53bee6c7aab110973526436df6e8a3335c456eed87c149d867add')
    const source = readFileSync(resolve(
      process.cwd(),
      'src/services/semantic-memory/wiki/ObjectWikiSemanticReview.ts'
    ), 'utf8')
    const frozenStart = source.indexOf('export const OBJECT_WIKI_SEMANTIC_REVIEW_RULES = [')
    const frozenEndMarker = "].join('\\n')"
    const frozenEnd = source.indexOf(frozenEndMarker, frozenStart) + frozenEndMarker.length
    const frozenSource = source.slice(frozenStart, frozenEnd)
    expect(Buffer.byteLength(frozenSource)).toBe(1_399)
    expect(sha256(frozenSource))
      .toBe('508a55dbd5268a7eb83ac0e5dad1d5102b2ba7bd75521883612ce812144361ed')
    const reviewUser = complete.mock.calls[0][0].user
    const reviewData = JSON.parse(reviewUser)
    expect(reviewData).toMatchObject({
      target_language: 'en', now: NOW, subject: content().subject,
    })
    expect(Object.keys(reviewData).at(-1)).toBe('subject')
    expect(reviewData.rendering_contract).toContain('Keep every supported statement in its original language')
    expect(reviewData.rendering_contract).toContain('optional display text alongside the original statements')
    expect(reviewData.output_contract.keep_or_reword_requires).toMatchObject({
      context_faithfulness: expect.stringContaining('material project or topic'),
      current_state_support: expect.stringContaining('explicit resolution'),
      rendered_language: expect.stringContaining('actual language'),
      current_state_generalizations: expect.stringContaining('claimed reputation, scope, or frequency'),
    })
    expect(reviewData.output_contract).toMatchObject({
      deterministic_candidate_ids: [],
      deterministic_rendering: expect.stringContaining('Never require reword or translation'),
    })
    expect(Object.keys(reviewData.output_contract).at(-1)).toBe('deterministic_candidate_ids')
    expect(Object.keys(reviewData.candidates[0])).toEqual([
      'candidate_id', 'kind', 'statement', 'unit_ids', 'section', 'evidence',
    ])
    expect(reviewData.output_contract.required_verdict_fields.rendered_language)
      .toContain('diagnostic metadata, never a keep/reject condition')
    expect(result.content.summary?.statement).toBe('Lea leads sales. She supports finance.')
    expect(result.content.sections.find((section) => section.key === 'current')?.items)
      .toHaveLength(1)
    expect(result.content.sections.find((section) => section.key === 'current')?.items[0])
      .toMatchObject({ statement: 'Lea supports sales.', rendering: 'llm' })
    expect(result.content.sections.find((section) => section.key === 'recent_changes')?.items)
      .toHaveLength(0)
    expect(result.review.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ candidate_id: 'summary:1', outcome: 'reworded',
        replacement_statement: 'She supports finance.' }),
      expect.objectContaining({ candidate_id: 'item:wi_b', outcome: 'rejected', replacement_statement: null,
        unit_ids: [UNIT_B], source_refs: [`chat_message:${UNIT_B}`] }),
    ]))
  })

  it('turns an unchanged or invalid reword into rejection and nulls an all-rejected summary', async () => {
    const page = content()
    const candidates = objectWikiSemanticReviewCandidates(page)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate) => candidate.kind === 'summary_sentence'
          ? { candidate_id: candidate.candidate_id, outcome: 'stale', action: 'reword',
              replacement: candidate.statement, ...semanticChecks('reword') }
          : { candidate_id: candidate.candidate_id, outcome: 'supported', action: 'keep',
              ...semanticChecks('keep') }) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })

    expect(result.content.summary).toBeNull()
    expect(result.review.events.filter((event) => event.candidate_id.startsWith('summary:')))
      .toHaveLength(2)
    expect(result.review.events.every((event) => event.outcome === 'rejected')).toBe(true)
  })

  it('fails closed when verdict coverage is missing', async () => {
    const page = content()
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts: [] }) })

    await expect(new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })).rejects.toMatchObject<ObjectWikiSemanticReviewError>({ code: 'MODEL_OUTPUT_INVALID' })
  })

  it('captures original verdict fields and deterministic ids before an exact-coverage failure', async () => {
    const page = content()
    page.sections[0].items[0].rendering = 'deterministic'
    const candidates = objectWikiSemanticReviewCandidates(page)
    const onDiagnostics = vi.fn()
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts: [{
        candidate_id: candidates[0].candidate_id, outcome: 'supported', action: 'keep',
        replacement: 'PRIVATE_UNUSED_REPLACEMENT', ...semanticChecks('keep'), rendered_language: ' EN ',
      }] }) })
    let failure: unknown
    try {
      await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
        tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page), onDiagnostics,
      })
    } catch (error) { failure = error }
    expect(failure).toMatchObject({ code: 'MODEL_OUTPUT_INVALID', diagnostics: {
      candidate_ids: candidates.map((candidate) => candidate.candidate_id),
      deterministic_candidate_ids: ['item:wi_a'],
      raw_verdict_fields: [expect.objectContaining({ rendered_language: ' EN ' })],
    } })
    expect(onDiagnostics).toHaveBeenCalledOnce()
    expect(onDiagnostics.mock.calls[0][0]).toEqual((failure as ObjectWikiSemanticReviewError).diagnostics)
    expect(JSON.stringify(onDiagnostics.mock.calls[0][0])).not.toContain('PRIVATE_UNUSED_REPLACEMENT')
  })

  it('fails closed when a verdict omits the required final-text semantic checks', async () => {
    const page = content()
    const candidates = objectWikiSemanticReviewCandidates(page)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate) => ({ candidate_id: candidate.candidate_id,
          outcome: 'supported', action: 'keep' })) }) })

    await expect(new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })).rejects.toMatchObject<ObjectWikiSemanticReviewError>({ code: 'MODEL_OUTPUT_INVALID' })
  })

  it('reports content-free schema issue shapes for malformed model output', async () => {
    const page = content()
    const candidates = objectWikiSemanticReviewCandidates(page)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate, index) => {
          const verdict = { candidate_id: candidate.candidate_id, outcome: 'supported', action: 'keep',
            ...semanticChecks('keep') }
          if (index === 0) {
            const { rendered_language: _missing, ...withoutRequiredField } = verdict
            return { ...withoutRequiredField,
              private_model_field: 'PRIVATE_EXTRA_FIELD_VALUE_MUST_NOT_APPEAR' }
          }
          return index === 1
            ? { ...verdict, context_faithfulness: 'PRIVATE_INVALID_ENUM_VALUE' }
            : verdict
        }) }) })

    let failure: unknown
    try {
      await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
        tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
      })
    } catch (error) {
      failure = error
    }

    expect(failure).toBeInstanceOf(ObjectWikiSemanticReviewError)
    expect(failure).toMatchObject({ code: 'MODEL_OUTPUT_INVALID' })
    const message = (failure as Error).message
    expect(message).toContain('invalid_value@$.verdicts[].context_faithfulness=1')
    expect(message).toContain('unrecognized_keys@$.verdicts[]=1')
    expect(message).not.toContain('PRIVATE_')
    expect(message).not.toContain('private_model_field')
    expect(message).not.toContain(candidates[0].candidate_id)
  })

  it('retains supported original-language content without a language tag while preserving semantic rejections', async () => {
    const page = content()
    const candidates = objectWikiSemanticReviewCandidates(page)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate) => candidate.candidate_id === 'item:wi_a'
          ? { candidate_id: candidate.candidate_id, outcome: 'supported', action: 'keep',
              ...semanticChecks('keep'), rendered_language: null }
          : candidate.candidate_id === 'item:wi_b'
            ? { candidate_id: candidate.candidate_id, outcome: 'wrongly_combined', action: 'reject',
                ...semanticChecks('reject'), rendered_language: 'de' }
            : { candidate_id: candidate.candidate_id, outcome: 'supported', action: 'keep',
                ...semanticChecks('keep') }) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })

    expect(result.content.summary?.statement).toBe(page.summary?.statement)
    expect(result.content.sections.find((section) => section.key === 'current')?.items)
      .toEqual([expect.objectContaining({ item_key: 'wi_a', statement: 'Lea leads sales.' })])
    expect(result.review.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ candidate_id: 'item:wi_b', verdict: 'wrongly_combined' }),
    ]))
    expect(result.review.events.some((event) => event.candidate_id === 'item:wi_a')).toBe(false)
    expect(result.audit?.diagnostics.raw_verdict_fields).toContainEqual(expect.objectContaining({
      candidate_id: 'item:wi_a', rendered_language: null,
    }))
  })

  it.each([undefined, '', 'fr', { unexpected: 'PRIVATE_LANGUAGE_OBJECT' }])(
    'treats an absent or malformed language tag as metadata rather than fact authority: %j', async (language) => {
      const page = content()
      const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
        content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
          objectWikiSemanticReviewCandidates(page).map((candidate) => ({ candidate_id: candidate.candidate_id,
            outcome: 'supported', action: 'keep', ...semanticChecks('keep'), rendered_language: language })) }) })
      const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
        tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
      })
      expect(result.content.sections.find((section) => section.key === 'current')?.items).toHaveLength(2)
      expect(result.review.events).toEqual([])
      expect(JSON.stringify(result.audit?.diagnostics)).not.toContain('PRIVATE_LANGUAGE_OBJECT')
    }
  )

  it('ignores unused replacement fields without changing kept or rejected evidence decisions', async () => {
    const page = content()
    const candidates = objectWikiSemanticReviewCandidates(page)
    const unusedReplacements = [
      null,
      { private_value: 'PRIVATE_UNUSED_OBJECT' },
      ['PRIVATE_UNUSED_ARRAY'],
      null,
    ]
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate, index) => ({ candidate_id: candidate.candidate_id,
          outcome: candidate.candidate_id === 'item:wi_b' ? 'embellished' : 'supported',
          action: candidate.candidate_id === 'item:wi_b' ? 'reject' : 'keep',
          ...semanticChecks(candidate.candidate_id === 'item:wi_b' ? 'reject' : 'keep'),
          replacement: unusedReplacements[index] })) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })

    expect(complete).toHaveBeenCalledOnce()
    expect(result.content.summary?.statement).toBe(page.summary?.statement)
    expect(result.content.sections.find((section) => section.key === 'current')?.items
      .some((entry) => entry.item_key === 'wi_b')).toBe(false)
    expect(result.review.events).toContainEqual(expect.objectContaining({
      candidate_id: 'item:wi_b', outcome: 'rejected', replacement_statement: null,
    }))
    expect(JSON.stringify(result)).not.toContain('PRIVATE_UNUSED')
  })

  it.each([
    ['a null reword replacement', { replacement: null }],
    ['an object reword replacement', { replacement: { private_value: 'PRIVATE_REWORD_OBJECT' } }],
    ['an unknown action', { action: 'PRIVATE_UNKNOWN_ACTION', replacement: null }],
    ['an extra verdict field', { replacement: 'Evidence-supported text.',
      private_model_field: 'PRIVATE_EXTRA_FIELD' }],
  ])('fails closed on %s', async (_label, invalidFields) => {
    const page = content()
    const candidates = objectWikiSemanticReviewCandidates(page)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate, index) => index === 0
          ? { candidate_id: candidate.candidate_id, outcome: 'embellished', action: 'reword',
              ...semanticChecks('reword'), ...invalidFields }
          : { candidate_id: candidate.candidate_id, outcome: 'supported', action: 'keep',
              ...semanticChecks('keep') }) }) })

    await expect(new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })).rejects.toMatchObject<ObjectWikiSemanticReviewError>({ code: 'MODEL_OUTPUT_INVALID' })
  })

  it('turns missing or empty reword replacements into candidate rejections', async () => {
    const page = content()
    const candidates = objectWikiSemanticReviewCandidates(page)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate, index) => index < 2
          ? { candidate_id: candidate.candidate_id, outcome: 'embellished', action: 'reword',
              ...semanticChecks('reword'), ...(index === 1 ? { replacement: '' } : {}) }
          : { candidate_id: candidate.candidate_id, outcome: 'supported', action: 'keep',
              ...semanticChecks('keep') }) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })

    expect(result.content.summary).toBeNull()
    expect(result.review.events.filter((event) => event.candidate_id.startsWith('summary:')))
      .toEqual([
        expect.objectContaining({ candidate_id: 'summary:0', outcome: 'rejected' }),
        expect.objectContaining({ candidate_id: 'summary:1', outcome: 'rejected' }),
      ])
  })

  it('rejects a candidate with unavailable governed source evidence even if the model keeps it', async () => {
    const page = content()
    const candidates = objectWikiSemanticReviewCandidates(page)
    const evidence = evidenceFor(page).map((entry) => entry.candidate_id === 'item:wi_a'
      ? { ...entry, units: entry.units.map((unit) => ({ ...unit,
          source_refs: [`email_message:${UNIT_A}`],
          sources: [{ source_ref: `email_message:${UNIT_A}`, status: 'unavailable' as const,
            reason: 'source_unavailable' as const }] })) }
      : entry)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate) => ({ candidate_id: candidate.candidate_id,
          outcome: 'supported', action: 'keep', ...semanticChecks('keep') })) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence,
    })

    expect(result.content.sections.find((section) => section.key === 'current')?.items
      .some((entry) => entry.item_key === 'wi_a')).toBe(false)
    expect(result.review.events).toContainEqual(expect.objectContaining({
      candidate_id: 'item:wi_a', outcome: 'rejected', verdict: 'source_unavailable',
      source_refs: [`email_message:${UNIT_A}`],
    }))
  })

  it('keeps an owner correction verbatim even when its inherited source is unavailable and the model rejects it', async () => {
    const page = content()
    const corrected = { ...item('wi_a', 'Lea leads sales.', UNIT_A), limitations: ['OWNER_CORRECTION'] }
    page.sections = page.sections.map((section) => section.key === 'current'
      ? { ...section, items: [corrected, ...section.items.filter((entry) => entry.item_key !== 'wi_a')] }
      : section)
    const candidates = objectWikiSemanticReviewCandidates(page)
    const evidence = evidenceFor(page).map((entry) => entry.candidate_id === 'item:wi_a'
      ? { ...entry, units: entry.units.map((unit) => ({ ...unit,
          source_refs: [`email_message:${UNIT_A}`],
          sources: [{ source_ref: `email_message:${UNIT_A}`, status: 'unavailable' as const,
            reason: 'source_unavailable' as const }] })) }
      : entry)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate) => candidate.candidate_id === 'item:wi_a'
          ? { candidate_id: candidate.candidate_id, outcome: 'embellished', action: 'reject',
              ...semanticChecks('reject'), work_state: 'completed' }
          : { candidate_id: candidate.candidate_id, outcome: 'supported', action: 'keep',
              ...semanticChecks('keep') }) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence,
    })

    const kept = result.content.sections.find((section) => section.key === 'current')?.items
      .find((entry) => entry.item_key === 'wi_a')
    expect(kept?.statement).toBe('Lea leads sales.')
    expect(kept?.work_state).toBe('unknown')
    expect(result.review.events.some((event) => event.candidate_id === 'item:wi_a')).toBe(false)
  })

  it('reviews a summary against its available support subset and persists only that lineage', async () => {
    const original = content()
    const page: ObjectWikiPersistedContent = {
      ...original,
      summary: { statement: 'Lea leads sales.', unit_ids: [UNIT_A, UNIT_B] },
    }
    const candidates = objectWikiSemanticReviewCandidates(page)
    const evidence = evidenceFor(page).map((entry) => entry.candidate_id === 'summary:0'
      ? {
          ...entry,
          units: entry.units.filter((unit) => unit.unit_id === UNIT_A),
          omitted_summary_support: [{
            unit_id: UNIT_B,
            reasons: [{ source_ref: `chat_message:${UNIT_B}`, reason: 'source_unavailable' }],
          }],
        }
      : entry)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate) => ({ candidate_id: candidate.candidate_id,
          outcome: 'supported', action: 'keep', ...semanticChecks('keep') })) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence,
    })

    const reviewData = JSON.parse(complete.mock.calls[0][0].user)
    expect(reviewData.candidates.find((candidate: { candidate_id: string }) =>
      candidate.candidate_id === 'c1')).toMatchObject({
      unit_ids: [UNIT_A, UNIT_B],
      evidence: [{ unit_id: UNIT_A }],
      omitted_summary_support: [{
        unit_id: UNIT_B,
        reasons: [{ source_ref: `chat_message:${UNIT_B}`, reason: 'source_unavailable' }],
      }],
    })
    expect(result.content.summary?.unit_ids).toEqual([UNIT_A])
    expect(complete).toHaveBeenCalledOnce()
  })

  it('normalizes an explicit identical German deterministic reword to keep without fake history', async () => {
    const original = content()
    const page: ObjectWikiPersistedContent = {
      ...original,
      language: 'de',
      summary: null,
      sections: original.sections.map((section) => section.key === 'current'
        ? {
            ...section,
            items: [{ ...item('wi_a', 'Lea leitet den Vertrieb.', UNIT_A), rendering: 'deterministic' }],
          }
        : { ...section, items: [] }),
    }
    const candidates = objectWikiSemanticReviewCandidates(page)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate) => ({ candidate_id: candidate.candidate_id,
          outcome: 'supported', action: 'reword', replacement: candidate.statement,
          ...semanticChecks('reword', 'de') })) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })

    expect(result.content.sections.find((section) => section.key === 'current')?.items)
      .toEqual([expect.objectContaining({ statement: 'Lea leitet den Vertrieb.', rendering: 'deterministic' })])
    expect(result.review.events).toEqual([])
    expect(result.audit?.verdict_actions).toEqual([
      { candidate_id: 'item:wi_a', action: 'reword' },
    ])
    expect(result.audit?.effective_actions).toEqual([
      { candidate_id: 'item:wi_a', action: 'keep' },
    ])
    const reviewUser = complete.mock.calls[0][0].user
    const reviewData = JSON.parse(reviewUser)
    expect(reviewData.output_contract.deterministic_candidate_ids).toEqual(['c1'])
    expect(Object.keys(reviewData.output_contract).at(-1)).toBe('deterministic_candidate_ids')
    expect(reviewData.output_contract.deterministic_rendering).toContain('may use keep in its original language')
  })

  it('keeps deterministic original-language facts even when the verdict claims the target language', async () => {
    const original = content()
    const page: ObjectWikiPersistedContent = {
      ...original,
      language: 'de',
      summary: null,
      sections: original.sections.map((section) => section.key === 'current'
        ? {
            ...section,
            items: [{ ...item('wi_a', 'Lea leads sales.', UNIT_A), rendering: 'deterministic',
              original_statements: [{ unit_id: UNIT_A, statement: 'Lea leads sales.' }] }],
          }
        : { ...section, items: [] }),
    }
    const candidates = objectWikiSemanticReviewCandidates(page)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate) => ({ candidate_id: candidate.candidate_id,
          outcome: 'supported', action: 'keep', ...semanticChecks('keep', 'de') })) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })

    expect(result.content.sections.find((section) => section.key === 'current')?.items)
      .toEqual([expect.objectContaining({ statement: 'Lea leads sales.', rendering: 'deterministic', original_statements: [{ unit_id: UNIT_A, statement: 'Lea leads sales.' }],
        limitations: ['Originalsprache; Belege unverändert.'] })])
    expect(result.review.events).toEqual([])
    expect(result.audit?.diagnostics.deterministic_candidate_ids).toEqual(['item:wi_a'])
  })

  it.each([undefined, null, 42, { invalid: true }])('retains a supported original with unusable optional display translation %j', async (replacement) => {
    const page = content()
    page.language = 'de'
    page.summary = null
    page.sections = [{ key: 'current', items: [{ ...item('wi_a', 'Lea leads sales.', UNIT_A),
      rendering: 'deterministic', original_statements: [{ unit_id: UNIT_A, statement: 'Lea leads sales.' }],
    }] }] as ObjectWikiPersistedContent['sections']
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts: [{
        candidate_id: 'item:wi_a', outcome: 'supported', action: 'reword', replacement, ...semanticChecks('reword', 'en'),
      }] }) })
    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })
    expect(result.content.sections[0].items[0]).toMatchObject({
      statement: 'Lea leads sales.', original_statements: [{ unit_id: UNIT_A, statement: 'Lea leads sales.' }],
      limitations: ['Originalsprache; Belege unverändert.'],
    })
    expect(result.review.events).toEqual([])
    expect(result.audit?.effective_actions).toEqual([{ candidate_id: 'item:wi_a', action: 'keep' }])
  })

  it('rejects keep when the verdict exposes missing context or unsupported current state', async () => {
    const original = content()
    const page: ObjectWikiPersistedContent = {
      ...original,
      language: 'de',
      summary: { statement: 'Die Zusammenarbeit weist noch offene Punkte auf.', unit_ids: [UNIT_A] },
      sections: original.sections.map((section) => section.key === 'current'
        ? { ...section, items: [item('wi_a', 'Lea freut sich über den Adminbereich.', UNIT_A)] }
        : { ...section, items: [] }),
    }
    const candidates = objectWikiSemanticReviewCandidates(page)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate) => candidate.kind === 'summary_sentence'
          ? { candidate_id: candidate.candidate_id, outcome: 'supported', action: 'keep',
              ...semanticChecks('keep', 'de'), current_state_support: 'not_established' }
          : { candidate_id: candidate.candidate_id, outcome: 'supported', action: 'keep',
              ...semanticChecks('keep', 'de'), context_faithfulness: 'missing_material_context' }) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })

    expect(complete).toHaveBeenCalledOnce()
    expect(result.content.summary).toBeNull()
    expect(result.content.sections.find((section) => section.key === 'current')?.items).toEqual([])
    expect(result.review.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ candidate_id: 'summary:0', verdict: 'current_state_unverified' }),
      expect.objectContaining({ candidate_id: 'item:wi_a', verdict: 'missing_material_context' }),
    ]))
  })

  it('rejects an unsupported reputation or frequency generalization', async () => {
    const original = content()
    const page: ObjectWikiPersistedContent = {
      ...original,
      language: 'de',
      summary: null,
      sections: original.sections.map((section) => section.key === 'current'
        ? { ...section, items: [item('wi_a',
            'Lea ist bekannt für ihren informellen Stil und verwendet oft Übertreibungen.', UNIT_A)] }
        : { ...section, items: [] }),
    }
    const candidates = objectWikiSemanticReviewCandidates(page)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate) => ({ candidate_id: candidate.candidate_id,
          outcome: 'supported', action: 'keep', ...semanticChecks('keep', 'de'),
          current_state_support: 'not_established' })) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })

    expect(complete).toHaveBeenCalledOnce()
    expect(result.content.sections.find((section) => section.key === 'current')?.items).toEqual([])
    expect(result.review.events).toContainEqual(expect.objectContaining({
      candidate_id: 'item:wi_a', verdict: 'current_state_unverified', outcome: 'rejected',
    }))
  })

  it('rewords supported content into the target language and retains the canonical original', async () => {
    const original = content()
    const page: ObjectWikiPersistedContent = {
      ...original,
      language: 'de',
      summary: null,
      sections: original.sections.map((section) => section.key === 'current'
        ? {
            ...section,
            items: [{
              ...item('wi_a', 'Lea leads sales.', UNIT_A),
              rendering: 'deterministic',
              original_statements: [{ unit_id: UNIT_A, statement: 'Lea leads sales.' }],
            }],
          }
        : { ...section, items: [] }),
    }
    const candidates = objectWikiSemanticReviewCandidates(page)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate) => ({ candidate_id: candidate.candidate_id,
          outcome: 'supported', action: 'reword', replacement: 'Lea leitet den Vertrieb.',
          ...semanticChecks('reword', 'de') })) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })

    expect(result.content.sections.find((section) => section.key === 'current')?.items[0])
      .toMatchObject({
        statement: 'Lea leitet den Vertrieb.',
        original_statements: [{ unit_id: UNIT_A, statement: 'Lea leads sales.' }],
        limitations: ['Anzeigeformulierung; Originalaussagen unverändert.'],
      })
    expect(page.sections.find((section) => section.key === 'current')?.items[0].statement).toBe('Lea leads sales.')
    expect(result.review.events).toContainEqual(expect.objectContaining({
      candidate_id: 'item:wi_a', outcome: 'reworded', verdict: 'supported',
    }))
  })

  it('removes recent-change statements without an exact reviewed home statement and lineage', async () => {
    const original = content()
    const page: ObjectWikiPersistedContent = {
      ...original,
      summary: null,
      sections: original.sections.map((section) => section.key === 'recent_changes'
        ? {
            ...section,
            items: [
              { ...item('wi_recent_a', 'Lea leads sales.', UNIT_A), section: 'recent_changes' },
              { ...item('wi_recent_old', 'Lea used to own finance.', UNIT_B), section: 'recent_changes' },
            ],
          }
        : section),
    }
    const candidates = objectWikiSemanticReviewCandidates(page)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate) => candidate.candidate_id === 'item:wi_a'
          ? { candidate_id: candidate.candidate_id, outcome: 'supported', action: 'reword',
              replacement: 'Lea leads the sales team.', ...semanticChecks('reword') }
          : { candidate_id: candidate.candidate_id, outcome: 'supported', action: 'keep',
              ...semanticChecks('keep') }) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })

    expect(result.content.sections.find((section) => section.key === 'recent_changes')?.items)
      .toEqual([expect.objectContaining({ statement: 'Lea leads the sales team.', unit_ids: [UNIT_A] })])
  })

  it('audits direct candidates, exact recent mirrors and technical source rows without content', async () => {
    const identityKey = 'wi_845afc7c30b33611a23e1c36'
    const recentKey = 'wi_5870730937121fa7e12d8621'
    const sourceKey = 'wi_source_email_a'
    const original = content()
    const statement = 'Nora freut sich über den Adminbereich.'
    const page: ObjectWikiPersistedContent = {
      ...original,
      summary: null,
      sections: [
        { key: 'identity', items: [{ ...item(identityKey, statement, UNIT_A), section: 'identity' }] },
        { key: 'recent_changes', items: [{
          ...item(recentKey, statement, UNIT_A), section: 'recent_changes',
        }] },
        { key: 'sources', items: [{
          ...item(sourceKey, 'Email · 22. Juni 2026', UNIT_A), section: 'sources',
        }] },
      ],
    }
    const candidates = objectWikiSemanticReviewCandidates(page)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts:
        candidates.map((candidate) => ({ candidate_id: candidate.candidate_id,
          outcome: 'supported', action: 'keep', ...semanticChecks('keep') })) }) })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })

    expect(result.audit).toEqual({
      diagnostics: {
        candidate_ids: [`item:${identityKey}`], candidate_aliases: { [`item:${identityKey}`]: 'c1' }, deterministic_candidate_ids: [],
        raw_verdict_fields: [{ candidate_id: `item:${identityKey}`, outcome: 'supported', action: 'keep',
          supporting_item_ids: { missing: true }, context_faithfulness: 'faithful', current_state_support: 'not_claimed', rendered_language: 'en' }],
      },
      candidate_ids: [`item:${identityKey}`],
      verdict_actions: [{ candidate_id: `item:${identityKey}`, action: 'keep' }],
      effective_actions: [{ candidate_id: `item:${identityKey}`, action: 'keep' }],
      visible_item_bindings: [
        { item_key: identityKey, candidate_id: `item:${identityKey}`, action: 'keep' },
        { item_key: recentKey, candidate_id: `item:${identityKey}`, action: 'keep' },
      ],
      technical_source_item_ids: [sourceKey],
    })
    expect(result.review.events).toEqual([])
    expect(JSON.stringify(result.audit)).not.toContain(statement)
    expect(result.content.sections.find((section) => section.key === 'recent_changes')?.items)
      .toHaveLength(1)
  })

  it('records rejection when a project opinion is put in a person-style section', async () => {
    const original = content()
    const page: ObjectWikiPersistedContent = {
      ...original,
      summary: null,
      sections: original.sections.map((section) => section.key === 'current'
        ? {
            ...section,
            key: 'identity',
            items: [item('wi_project_style', 'Lea likes Project Nova, so she writes formally.', UNIT_A)],
          }
        : section),
    }
    const candidates = objectWikiSemanticReviewCandidates(page)
    const complete = vi.fn().mockResolvedValue({
      status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({
        schema: 'object_wiki.semantic_review.v1',
        verdicts: candidates.map((candidate) => ({
          candidate_id: candidate.candidate_id,
          outcome: candidate.candidate_id === 'item:wi_project_style'
            ? 'wrongly_combined'
            : 'supported',
          action: candidate.candidate_id === 'item:wi_project_style' ? 'reject' : 'keep',
          ...semanticChecks(candidate.candidate_id === 'item:wi_project_style' ? 'reject' : 'keep'),
        })),
      }),
    })

    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page),
    })

    expect(result.content.sections.find((section) => section.key === 'identity')?.items).toEqual([])
    expect(result.review.events).toContainEqual(expect.objectContaining({
      candidate_id: 'item:wi_project_style',
      outcome: 'rejected',
      verdict: 'wrongly_combined',
      original_statement: 'Lea likes Project Nova, so she writes formally.',
      unit_ids: [UNIT_A],
    }))
  })
})

describe('summary consistency with retained profile facts', () => {
  function pageWithQuestionAndFact() {
    const page = content()
    return { ...page,
      summary: { statement: 'Welches Werkzeug Lea verwendet, ist offen.', unit_ids: [UNIT_A] },
      sections: [
        { key: 'questions' as const, items: [{ ...item('wi_a', 'Wem gehört der Nimbus-Account?', UNIT_A), section: 'questions' as const }] },
        { key: 'commitments' as const, items: [{ ...item('wi_b', 'Lea tested Nimbus in October.', UNIT_B), section: 'commitments' as const }] },
      ],
    } as ObjectWikiPersistedContent
  }
  function response(page: ObjectWikiPersistedContent, summary: Record<string, unknown>) {
    return { status: 'ok' as const, provider: 'test', model: 'reviewer', content: JSON.stringify({
      schema: 'object_wiki.semantic_review.v1', verdicts: objectWikiSemanticReviewCandidates(page).map(candidate => ({
        candidate_id: candidate.candidate_id, outcome: 'supported', action: 'keep',
        ...semanticChecks('keep', 'de'), ...(candidate.kind === 'summary_sentence' ? summary : {}),
      })),
    }) }
  }
  function reviewEvidence(page: ObjectWikiPersistedContent) {
    return evidenceFor(page).map(entry => ({ ...entry, units: entry.units.map(unit => unit.unit_id === UNIT_B
      ? { ...unit, value: 'Lea tested Nimbus in October 2026.', sources: unit.sources.map(source => source.status === 'ok'
          ? { ...source, passage: 'Lea tested Nimbus in October 2026.' } : source) } : unit) }))
  }

  it('corrects an unknown-topic summary with the retained dated fact and its actual lineage', async () => {
    const page = pageWithQuestionAndFact()
    const complete = vi.fn().mockResolvedValue(response(page, {
      outcome: 'embellished', action: 'reword', replacement: 'Lea testete Nimbus (Stand Oktober 2026).',
      supporting_item_ids: ['item:wi_b'],
    }))
    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'owner', now: NOW, content: page, evidence: reviewEvidence(page),
    })
    expect(result.content.summary).toEqual({ statement: 'Lea testete Nimbus (Stand Oktober 2026).', unit_ids: [UNIT_B] })
    const event = result.review.events.find(event => event.candidate_id === 'summary:0')!
    expect(event.unit_ids).toEqual([UNIT_B])
    expect(event.source_refs).toEqual([`chat_message:${UNIT_B}`])
    expect(result.content.sections[1]!.items[0]!.unit_ids).toEqual([UNIT_B])
    const payload = JSON.parse(complete.mock.calls[0]![0].user)
    expect(payload.output_contract.summary_consistency).toContain('ownership versus use')
    expect(payload.candidates.find((candidate: { candidate_id: string }) => candidate.candidate_id === 'c3')).toBeDefined()
  })

  it.each(['item:unknown', 'item:wi_a'])('refuses summary support from an unknown item or a question: %s', async id => {
    const page = pageWithQuestionAndFact()
    const complete = vi.fn().mockResolvedValue(response(page, { outcome: 'embellished', action: 'reword',
      replacement: 'Lea testete Nimbus.', supporting_item_ids: [id] }))
    await expect(new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'owner', now: NOW, content: page, evidence: reviewEvidence(page),
    })).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' })
  })

  it('refuses a correction backed by a fact the same review rejected', async () => {
    const page = pageWithQuestionAndFact()
    const result = response(page, { outcome: 'embellished', action: 'reword',
      replacement: 'Lea testete Nimbus.', supporting_item_ids: ['item:wi_b'] })
    const raw = JSON.parse(result.content)
    Object.assign(raw.verdicts.find((verdict: { candidate_id: string }) => verdict.candidate_id === 'item:wi_b'),
      { action: 'reject', outcome: 'embellished' })
    const complete = vi.fn().mockResolvedValue({ ...result, content: JSON.stringify(raw) })
    await expect(new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'owner', now: NOW, content: page, evidence: reviewEvidence(page),
    })).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' })
  })

  it('refuses a correction that invents a date absent from all supporting evidence', async () => {
    const page = pageWithQuestionAndFact()
    const complete = vi.fn().mockResolvedValue(response(page, { outcome: 'embellished', action: 'reword',
      replacement: 'Lea testete Nimbus im Jahr 2099.', supporting_item_ids: ['item:wi_b'] }))
    await expect(new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'owner', now: NOW, content: page, evidence: reviewEvidence(page),
    })).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' })
  })

  it('retains a genuinely different unresolved question despite a fact about using the same tool', async () => {
    const page = { ...pageWithQuestionAndFact(), summary: { statement: 'Die Eigentümerschaft des Nimbus-Accounts ist offen.', unit_ids: [UNIT_A] } }
    const complete = vi.fn().mockResolvedValue(response(page, {}))
    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'owner', now: NOW, content: page, evidence: reviewEvidence(page),
    })
    expect(result.content.summary).toEqual(page.summary)
  })

  it('does not keep a summary that the reviewer marks as contradicting the complete profile context', async () => {
    const page = pageWithQuestionAndFact()
    const complete = vi.fn().mockResolvedValue(response(page, { context_faithfulness: 'missing_material_context' }))
    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'owner', now: NOW, content: page, evidence: reviewEvidence(page),
    })
    expect(result.content.summary).toBeNull()
    expect(result.content.sections[1]!.items).toHaveLength(1)
  })
})


describe('model-only review candidate aliases', () => {
  const verdict = (candidate_id: string) => ({ candidate_id, outcome: 'supported', action: 'keep', ...semanticChecks('keep') })
  function completion(verdicts: unknown[]) {
    return { status: 'ok' as const, provider: 'test', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts }) }
  }

  it('round-trips summary support to exact original IDs and keeps raw aliases auditable', async () => {
    const page = content()
    const complete = vi.fn(async (request: { user: string }) => {
      const data = JSON.parse(request.user)
      expect(data.candidates.map((candidate: { candidate_id: string }) => candidate.candidate_id))
        .toEqual(['c1', 'c2', 'c3', 'c4'])
      expect(data.candidates.every((candidate: Record<string, unknown>) => !Object.hasOwn(candidate, 'item_key'))).toBe(true)
      const replies = data.candidates.map((candidate: { candidate_id: string }) => verdict(candidate.candidate_id))
      replies[1] = { ...verdict('c2'), action: 'reword', replacement: 'Lea supports finance.', supporting_item_ids: ['c4'] }
      return completion(replies)
    })
    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'owner', now: NOW, content: page, evidence: evidenceFor(page),
    })
    expect(result.content.summary?.statement).toBe('Lea leads sales. Lea supports finance.')
    expect(result.review.events.find(event => event.candidate_id === 'summary:1')).toMatchObject({
      unit_ids: [UNIT_B], source_refs: [`chat_message:${UNIT_B}`],
    })
    expect(result.audit?.candidate_ids).toEqual(objectWikiSemanticReviewCandidates(page).map(candidate => candidate.candidate_id))
    expect(result.audit?.diagnostics.candidate_aliases).toMatchObject({ 'summary:1': 'c2', 'item:wi_b': 'c4' })
    expect(result.audit?.diagnostics.raw_verdict_fields).toContainEqual(expect.objectContaining({
      candidate_id: 'c2', supporting_item_ids: ['c4'],
    }))
  })

  it('repairs a rejected reference only against facts that survived the review', async () => {
    const page = content()
    const replies: unknown[] = ['c1', 'c2', 'c3', 'c4'].map(verdict)
    replies[1] = { ...verdict('c2'), action: 'reword', replacement: 'Lea supports finance.', supporting_item_ids: ['c3'] }
    replies[2] = { ...verdict('c3'), action: 'reject', outcome: 'embellished' }
    const complete = vi.fn().mockResolvedValueOnce(completion(replies)).mockResolvedValueOnce({
      status: 'ok', provider: 'test', model: 'reviewer', content: JSON.stringify({
        schema: 'object_wiki.summary_support_reference_repair.v1',
        repairs: [{ candidate_id: 'c2', supporting_item_ids: ['c4'] }],
      }),
    })
    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'owner', now: NOW, content: page, evidence: evidenceFor(page),
    })
    expect(JSON.parse(complete.mock.calls[1]![0].user).retained_facts).toEqual([
      { candidate_id: 'c4', statement: 'Lea owns all finance.' },
    ])
    expect(result.review.events.find(event => event.candidate_id === 'summary:1')?.unit_ids).toEqual([UNIT_B])
  })

  it('repairs only unknown summary support references once with the full original evidence', async () => {
    const page = content()
    const replies: unknown[] = ['c1', 'c2', 'c3', 'c4'].map(verdict)
    replies[1] = { ...verdict('c2'), action: 'reword', replacement: 'Lea supports finance.',
      supporting_item_ids: ['c22222222'] } // Live 389 shape: invented evidence-unit abbreviation.
    const complete = vi.fn().mockResolvedValueOnce(completion(replies)).mockResolvedValueOnce({
      status: 'ok', provider: 'test', model: 'reviewer', content: JSON.stringify({
        schema: 'object_wiki.summary_support_reference_repair.v1',
        repairs: [{ candidate_id: 'c2', supporting_item_ids: ['c4'] }],
      }),
    })
    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'owner', now: NOW, content: page, evidence: evidenceFor(page),
    })
    expect(complete).toHaveBeenCalledTimes(2)
    const originalInput = JSON.parse(complete.mock.calls[0]![0].user)
    const repairInput = JSON.parse(complete.mock.calls[1]![0].user)
    expect(repairInput.original_review_input).toEqual(originalInput)
    expect(repairInput.original_review_output.verdicts).toEqual(replies)
    expect(repairInput.repair_candidate_ids).toEqual(['c2'])
    expect(result.content.summary?.statement).toBe('Lea leads sales. Lea supports finance.')
    expect(result.review.events.find(event => event.candidate_id === 'summary:1')).toMatchObject({
      unit_ids: [UNIT_B], source_refs: [`chat_message:${UNIT_B}`],
    })
    expect(result.audit?.diagnostics.raw_verdict_fields).toContainEqual(expect.objectContaining({
      candidate_id: 'c2', supporting_item_ids: ['c22222222'],
    }))
    expect(result.audit?.diagnostics.reference_repair).toEqual({
      status: 'applied', candidate_ids: ['summary:1'],
      repaired_support: [{ candidate_id: 'summary:1', supporting_item_ids: ['item:wi_b'] }],
    })
  })

  it.each(['unknown', 'summary', 'duplicate', 'extra_field', 'different_route', 'rejected_fact', 'ungrounded'])
    ('keeps validation closed after a reference repair: %s', async mode => {
      const page = content()
      const replies: Record<string, unknown>[] = ['c1', 'c2', 'c3', 'c4'].map(verdict)
      replies[1] = { ...verdict('c2'), action: 'reword',
        replacement: mode === 'ungrounded' ? 'Lea supports finance in 2099.' : 'Lea supports finance.',
        supporting_item_ids: ['c22222222'] }
      if (mode === 'rejected_fact') replies[3] = { ...verdict('c4'), action: 'reject', outcome: 'embellished' }
      const support = mode === 'unknown' ? ['c999'] : mode === 'summary' ? ['c1']
        : mode === 'duplicate' ? ['c4', 'c4'] : ['c4']
      const repair = { candidate_id: 'c2', supporting_item_ids: support,
        ...(mode === 'extra_field' ? { replacement: 'A different claim.' } : {}) }
      const complete = vi.fn().mockResolvedValueOnce(completion(replies)).mockResolvedValueOnce({
        status: 'ok', provider: mode === 'different_route' ? 'other' : 'test', model: 'reviewer',
        content: JSON.stringify({ schema: 'object_wiki.summary_support_reference_repair.v1', repairs: [repair] }),
      })
      await expect(new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
        tenantId: 'tenant', userId: 'owner', now: NOW, content: page, evidence: evidenceFor(page),
      })).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' })
      expect(complete).toHaveBeenCalledTimes(2)
    })

  it('leaves unknown summary support on other object types on the existing failure path', async () => {
    const page = { ...content(), subject: { object_type: 'company', object_id: 'company', display_name: 'Lea' } } as ObjectWikiPersistedContent
    const replies: unknown[] = ['c1', 'c2', 'c3', 'c4'].map(verdict)
    replies[1] = { ...verdict('c2'), action: 'reword', replacement: 'Lea supports finance.',
      supporting_item_ids: ['c22222222'] }
    const complete = vi.fn().mockResolvedValue(completion(replies))
    await expect(new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'owner', now: NOW, content: page, evidence: evidenceFor(page),
    })).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' })
    expect(complete).toHaveBeenCalledTimes(1)
  })

  it.each(['unknown', 'mixed_duplicate'])('keeps exact coverage closed for %s references', async mode => {
    const page = content()
    const replies = ['c1', 'c2', 'c3', 'c4'].map(verdict)
    if (mode === 'unknown') replies[0] = verdict('c999')
    else replies.push(verdict('summary:0')) // The canonical form and c1 resolve to the same candidate.
    const complete = vi.fn().mockResolvedValue(completion(replies))
    await expect(new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'owner', now: NOW, content: page, evidence: evidenceFor(page),
    })).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' })
  })

  it.each([`item:wi_${UNIT_B}`, 'c999', 'c1'])('never guesses lineage for invalid summary support %s', async support => {
    const page = content()
    const replies: unknown[] = ['c1', 'c2', 'c3', 'c4'].map(verdict)
    replies[1] = { ...verdict('c2'), action: 'reword', replacement: 'Lea supports finance.', supporting_item_ids: [support] }
    const complete = vi.fn().mockResolvedValue(completion(replies))
    await expect(new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'owner', now: NOW, content: page, evidence: evidenceFor(page),
    })).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' })
  })
})


describe('5.62 source-backed work state', () => {
  function workPage(statement: string) {
    const original = content()
    const home = { ...item('wi_delivery', statement, UNIT_A), section: 'commitments' as const }
    return { ...original, summary: null, sections: [
      { key: 'commitments' as const, items: [home] },
      { key: 'recent_changes' as const, items: [{ ...home, item_key: 'wi_delivery_recent', section: 'recent_changes' as const }] },
      { key: 'sources' as const, items: [] },
    ] } as ObjectWikiPersistedContent
  }
  it.each([
    { state: 'completed', statement: 'Owner sends the designs.', passage: 'Here are the two promised designs, attached.' },
    { state: 'pending', statement: 'Owner will send the designs tomorrow.', passage: 'I will send the promised designs tomorrow.' },
    { state: 'mixed', statement: 'Owner sent the invoice; the recipient still needs to confirm the adjustment.',
      passage: 'Attached is the invoice. Please confirm whether you agree with the adjustment.' },
  ] as const)('persists $state independently of KEEP/not_claimed, with exact original lineage and matching views', async ({ state, statement, passage }) => {
    const page = workPage(statement)
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts: [
        { candidate_id: 'c1', outcome: 'supported', action: 'keep', ...semanticChecks('keep'), work_state: state,
          current_state_support: state === 'completed' ? 'not_claimed' : 'established' },
      ] }) })
    const evidence = evidenceFor(page).map(candidate => ({ ...candidate,
      units: candidate.units.map(unit => ({ ...unit, sources: unit.sources.map(source => source.status === 'ok'
        ? { ...source, passage } : source) })) }))
    const result = await new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX).review({
      tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence,
    })
    expect(complete).toHaveBeenCalledOnce()
    expect(JSON.parse(complete.mock.calls[0][0].user).output_contract.work_state).toContain('A sent-message flag or future promise alone never proves completion')
    expect(JSON.parse(complete.mock.calls[0][0].user).output_contract.work_state).toContain('separate recipient feedback, approval')
    for (const section of result.content.sections.filter(section => section.key !== 'sources')) {
      expect(section.items[0]).toMatchObject({ statement, work_state: state, unit_ids: [UNIT_A] })
      expect(section.items[0].original_statements).toEqual([{ unit_id: UNIT_A, statement: evidence[0].units[0].value }])
    }
    expect(page.sections[0].items[0]).not.toHaveProperty('work_state')
  })
  it('uses unknown for a legacy verdict without a work state and rejects an undeclared enum value', async () => {
    const page = workPage('Owner sends the designs.')
    const verdict = { candidate_id: 'c1', outcome: 'supported', action: 'keep', ...semanticChecks('keep') }
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts: [verdict] }) })
    const reviewer = new ObjectWikiSemanticReviewer({ complete }, SYSTEM_PREFIX)
    const request = { tenantId: 'tenant', userId: 'user', now: NOW, content: page, evidence: evidenceFor(page) }
    expect((await reviewer.review(request)).content.sections[0].items[0].work_state).toBe('unknown')
    complete.mockResolvedValueOnce({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts: [{ ...verdict, work_state: 'pending' }] }) })
    expect((await reviewer.review(request)).content.sections[0].items[0].work_state).toBe('unknown')
    complete.mockResolvedValueOnce({ status: 'ok', provider: 'openai', model: 'reviewer',
      content: JSON.stringify({ schema: 'object_wiki.semantic_review.v1', verdicts: [{ ...verdict, work_state: 'fulfilled' }] }) })
    await expect(reviewer.review(request)).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' })
  })
})
