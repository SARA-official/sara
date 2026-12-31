import { WIKI_PAGE_LIMITATION_CODES, WIKI_SECTION_KEYS } from '@sara/contracts'
import { describe, expect, it, vi } from 'vitest'

import { CONTACT_PROFILE_INSTRUCTIONS, contactWikiProjection } from './ContactWikiProjection'
import { validateObjectWikiGeneration, type ObjectWikiValidationResult } from './ObjectWikiGenerationValidator'
import { initiativeWikiProjection } from './InitiativeWikiProjection'
import {
  OBJECT_WIKI_MAX_GENERATION_UNITS,
  OBJECT_WIKI_MAX_ITEM_LIMITATIONS,
  OBJECT_WIKI_MAX_PAGE_LIMITATIONS,
  OBJECT_WIKI_MAX_STATEMENT_CHARS,
  WIKI_SECTION_BY_LABEL_KEY,
  sectionForUnit,
  typedValueToText,
  type ObjectWikiInput,
  type ObjectWikiInputUnit,
} from './ObjectWikiProjectionContracts'
import { buildObjectWikiPrompt, narratedUnits } from './ObjectWikiProjectionGenerator'
import { renderObjectWikiContent, renderObjectWikiMarkdown } from './ObjectWikiRenderer'
import {
  ObjectWikiSemanticReviewer,
  objectWikiSemanticReviewCandidates,
  type ObjectWikiSemanticReviewEvidence,
} from './ObjectWikiSemanticReview'

const NOW = new Date('2026-08-29T10:00:00.000Z')
const UNIT_A = '10000000-0000-4000-8000-00000000000a'
const UNIT_B = '10000000-0000-4000-8000-00000000000b'
const UNIT_C = '10000000-0000-4000-8000-00000000000c'

const chatCitation = {
  source_ref: 'chat_thread:20000000-0000-4000-8000-000000000001',
  object_type: 'chat_thread',
  label: 'Chat · Nora Sonntag follow-up · 29 Jul 2026 16:00',
  observed_at: '2026-07-29T14:00:00.000Z',
  href: '/chat?conversation=20000000-0000-4000-8000-000000000001',
}
const mailCitation = {
  source_ref: 'email_message:20000000-0000-4000-8000-000000000002',
  object_type: 'email_message',
  label: 'E-Mail · Re: Angebot · m.mueller@example.com · 3 Aug 2026 09:12',
  observed_at: '2026-08-03T07:12:00.000Z',
  href: null,
}

function unit(overrides: Partial<ObjectWikiInputUnit> & { alias: string; unit_id: string }) {
  const base: ObjectWikiInputUnit = {
    unit_id: overrides.unit_id,
    alias: overrides.alias,
    unit_type: 'fact',
    label_key: 'contact.role',
    value_text: 'Head of Procurement',
    qualifiers_text: '',
    about_subject: null,
    observed_at: '2026-07-29T14:00:00.000Z',
    valid_from: null,
    valid_until: null,
    support_state: 'supported',
    confirmation_state: 'user_confirmed',
    assessment_id: `30000000-0000-4000-8000-${overrides.unit_id.slice(-12)}`,
    assessment_limitations: [],
    contested: false,
    contradiction_group_id: null,
    head: {
      head_key_hash: 'ab'.repeat(32),
      head_version: 1,
      updated_at: '2026-07-29T14:00:00.000Z',
    },
    semantic_fingerprint: 'a1'.repeat(32),
    source_set_hash: 'a2'.repeat(32),
    evidence_set_hash: 'a3'.repeat(32),
    sources: [],
    citations: [chatCitation],
    grounding_text: '',
  }
  return { ...base, ...overrides }
}

const units: ObjectWikiInputUnit[] = [
  unit({ alias: 'u1', unit_id: UNIT_A, unit_type: 'fact', value_text: 'Head of Procurement' }),
  unit({
    alias: 'u2',
    unit_id: UNIT_B,
    unit_type: 'decision',
    label_key: 'chat.confirmed_decision',
    value_text: 'Go with vendor Acme',
    support_state: 'partially_supported',
    confirmation_state: 'unreviewed',
    contested: true,
    contradiction_group_id: '60000000-0000-4000-8000-000000000001',
    citations: [mailCitation],
    head: {
      head_key_hash: 'cd'.repeat(32),
      head_version: 3,
      updated_at: '2026-08-20T09:00:00.000Z',
    },
    observed_at: '2026-08-03T07:12:00.000Z',
    valid_until: '2026-12-31T00:00:00.000Z',
  }),
  unit({
    alias: 'u3',
    unit_id: UNIT_C,
    unit_type: 'commitment',
    label_key: 'chat.commitment',
    value_text: 'Send the offer by 2026-08-03',
    head: {
      head_key_hash: 'ef'.repeat(32),
      head_version: 1,
      updated_at: '2026-06-01T09:00:00.000Z',
    },
    observed_at: '2026-06-01T09:00:00.000Z',
  }),
]

function input(): ObjectWikiInput {
  return {
    schema: 'sara.object-wiki-input.v1',
    subject: {
      object_type: 'contact',
      object_id: '40000000-0000-4000-8000-000000000001',
      object_ref_id: '50000000-0000-4000-8000-000000000001',
      display_name: 'Nora Sonntag',
    },
    language: 'en',
    family_schema: 'object_wiki.contact.v1',
    units,
    omitted: [{ reason: 'policy_filtered', count: 2 }],
    context_limitations: ['PREPARED_GENERATION_MISSING'],
    participation: null,
    unit_set_hash: 'cd'.repeat(32),
    assessment_ids: units.map((entry) => entry.assessment_id).sort(),
    heads: units.flatMap((entry) =>
      entry.head ? [[entry.head.head_key_hash, entry.head.head_version] as const] : []
    ),
    contradiction_groups: ['60000000-0000-4000-8000-000000000001'],
  }
}

const accepted: ObjectWikiValidationResult = {
  status: 'accepted',
  summary: { statement: 'Nora leads procurement and chose Acme.', unit_ids: [UNIT_A, UNIT_B] },
  items: [
    {
      section: 'decisions',
      statement: 'Nora chose vendor Acme.',
      unit_ids: [UNIT_A, UNIT_B],
    },
  ],
  dropped: { ungrounded_token: 1 },
}

function render(validation: ObjectWikiValidationResult | null) {
  return renderObjectWikiContent({
    input: input(),
    validation,
    vocabulary: contactWikiProjection,
    now: NOW,
    fingerprint: 'ff'.repeat(32),
    generation: {
      state: validation ? 'current' : 'deterministic',
      reason: validation ? null : 'WORKLOAD_DISABLED',
      model: validation ? { provider: 'deepseek', name: 'deepseek-v4-flash' } : null,
      prompt_version: validation ? 'object-wiki-generation.v1' : null,
    },
  })
}

describe('ObjectWikiRenderer', () => {
  it('keeps merged profile lineage, dates and weakest support while retaining unmerged facts', () => {
    const content = renderObjectWikiContent({
      input: input(),
      validation: { status: 'accepted', summary: null, dropped: {}, items: [{
        section: 'decisions', statement: 'Acme: entschieden und Angebot zugesagt.',
        unit_ids: [UNIT_A, UNIT_B],
      }] },
      vocabulary: contactWikiProjection, now: NOW, fingerprint: 'ff'.repeat(32),
      generation: { state: 'current', reason: null, model: null, prompt_version: null },
    })
    const line = content.sections.find((section) => section.key === 'decisions')!.items[0]!
    expect(line.unit_ids).toEqual([UNIT_A, UNIT_B])
    expect(line.sources.map((source) => source.source_ref).sort()).toEqual(
      [chatCitation.source_ref, mailCitation.source_ref].sort()
    )
    expect(line.observed_at).toBe('2026-08-03T07:12:00.000Z')
    expect(line.support_state).toBe('partially_supported')
    expect(line.contested).toBe(true)
    const home = content.sections.filter((section) => !['sources', 'recent_changes'].includes(section.key))
    expect(new Set(home.flatMap((section) => section.items.flatMap((item) => item.unit_ids))))
      .toEqual(new Set(units.map((entry) => entry.unit_id)))
  })

  it('appends contact profile requirements after the reusable writer prefix', () => {
    const contact = buildObjectWikiPrompt(input(), contactWikiProjection, NOW)
    expect(contact.system.endsWith(`\n${CONTACT_PROFILE_INSTRUCTIONS}`)).toBe(true)
    expect(contact.system.indexOf(CONTACT_PROFILE_INSTRUCTIONS)).toBeGreaterThan(
      contact.system.indexOf('Return ONLY a JSON object')
    )
    // Topic/subject data stays in the user message; the same family/language reuses the prefix.
    const next = buildObjectWikiPrompt({ ...input(), subject: {
      ...input().subject, display_name: 'Gert Ebrunner',
    } }, contactWikiProjection, new Date('2026-10-24T12:00:00Z'))
    expect(next.system).toBe(contact.system)
    expect(next.user).not.toBe(contact.user)
    const initiative = buildObjectWikiPrompt({ ...input(), subject: {
      ...input().subject, object_type: 'initiative',
    } }, initiativeWikiProjection, NOW)
    expect(initiative.system).not.toContain(CONTACT_PROFILE_INSTRUCTIONS)
  })

  it('keeps a headless source literal complete when an accepted mixed LLM item paraphrases it', () => {
    const quote = `${'The source states every term exactly. '.repeat(260)}End.`
    const citation = {
      ...chatCitation,
      source_ref: 'chat_message:20000000-0000-4000-8000-000000000009',
      object_type: 'chat_message',
    }
    const sourceFact = unit({
      alias: 'u1',
      unit_id: UNIT_A,
      unit_type: 'observation',
      label_key: 'chat.source_fact',
      value_text: quote,
      citations: [citation],
      head: null,
    })
    const other = unit({ alias: 'u2', unit_id: UNIT_B, value_text: 'Another fact.' })
    const content = renderObjectWikiContent({
      input: { ...input(), units: [sourceFact, other] },
      validation: {
        status: 'accepted',
        summary: null,
        items: [
          { section: 'current', statement: 'A shorter paraphrase.', unit_ids: [UNIT_A, UNIT_B] },
        ],
        dropped: {},
      },
      vocabulary: contactWikiProjection,
      now: NOW,
      fingerprint: 'ff'.repeat(32),
      generation: { state: 'current', reason: null, model: null, prompt_version: null },
    })
    const topic = content.sections.find((section) => section.key === 'current')!
    expect(topic.items).toHaveLength(2)
    expect(topic.items.every((item) => item.rendering === 'deterministic')).toBe(true)
    const literal = topic.items.find((item) => item.unit_ids.includes(UNIT_A))!
    expect(literal.statement).toContain(quote)
    expect(literal.statement.endsWith('End.')).toBe(true)
    expect(literal.sources).toEqual([citation])
    expect(literal.unit_heads).toEqual([])
    expect(topic.items.some((item) => item.unit_ids.includes(UNIT_B))).toBe(true)
  })

  it('renders byte-identical content and markdown for identical input', () => {
    const first = render(accepted)
    const second = render(accepted)
    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
    expect(renderObjectWikiMarkdown(first)).toBe(renderObjectWikiMarkdown(second))
    expect(renderObjectWikiMarkdown(first)).toContain('# Nora Sonntag')
  })

  it('keeps the exact admitted unit values behind every rendered item', () => {
    const content = render(accepted)
    const decision = content.sections.find((section) => section.key === 'decisions')!.items[0]!

    expect(decision.unit_ids).toEqual([UNIT_A, UNIT_B])
    expect(decision.original_statements).toEqual([
      { unit_id: UNIT_A, statement: 'Head of Procurement' },
      { unit_id: UNIT_B, statement: 'Go with vendor Acme' },
    ])
    expect(decision.original_statements?.map((entry) => entry.unit_id)).toEqual(decision.unit_ids)
  })

  it('reviews renderer-owned deterministic text in German while retaining exact originals', async () => {
    const recentHead = {
      head_key_hash: 'ab'.repeat(32),
      head_version: 2,
      updated_at: '2026-08-28T09:00:00.000Z',
    }
    const english = unit({
      alias: 'english',
      unit_id: UNIT_A,
      value_text: 'Lea leads sales.',
      observed_at: '2026-08-28T09:00:00.000Z',
      head: recentHead,
    })
    const german = unit({
      alias: 'german',
      unit_id: UNIT_B,
      value_text: 'Lea leitet den Einkauf.',
      observed_at: '2026-08-28T08:00:00.000Z',
      head: { ...recentHead, head_key_hash: 'cd'.repeat(32) },
    })
    const page = renderObjectWikiContent({
      input: {
        ...input(),
        language: 'de',
        units: [english, german],
        omitted: [],
        context_limitations: [],
        unit_set_hash: 'de'.repeat(32),
        assessment_ids: [english.assessment_id, german.assessment_id].sort(),
        heads: [english, german].map((entry) => [
          entry.head!.head_key_hash,
          entry.head!.head_version,
        ] as const),
        contradiction_groups: [],
      },
      validation: null,
      vocabulary: contactWikiProjection,
      now: NOW,
      fingerprint: 'ff'.repeat(32),
      generation: {
        state: 'deterministic',
        reason: 'WORKLOAD_DISABLED',
        model: null,
        prompt_version: null,
      },
    })
    const candidates = objectWikiSemanticReviewCandidates(page)
    const candidateByUnit = new Map(
      candidates.flatMap((candidate) => candidate.unit_ids.map((id) => [id, candidate] as const))
    )
    const beforeByUnit = new Map(
      page.sections
        .filter((section) => section.key !== 'recent_changes' && section.key !== 'sources')
        .flatMap((section) => section.items)
        .flatMap((item) => item.unit_ids.map((id) => [id, item] as const))
    )
    const evidence: ObjectWikiSemanticReviewEvidence[] = candidates.map((candidate) => ({
      candidate_id: candidate.candidate_id,
      units: candidate.unit_ids.map((unitId) => {
        const sourceUnit = unitId === UNIT_A ? english : german
        const sourceRefs = sourceUnit.citations.map((citation) => citation.source_ref)
        return {
          unit_id: unitId,
          value: sourceUnit.value_text,
          qualifiers: sourceUnit.qualifiers_text,
          observed_at: sourceUnit.observed_at,
          valid_from: sourceUnit.valid_from,
          valid_until: sourceUnit.valid_until,
          source_refs: sourceRefs,
          sources: sourceRefs.map((sourceRef) => ({
            source_ref: sourceRef,
            status: 'ok' as const,
            passage: sourceUnit.value_text,
            source_context: null,
            observed_at: sourceUnit.observed_at,
            content_hash: `hash-${unitId}`,
          })),
        }
      }),
    }))
    const complete = vi.fn().mockImplementation(async ({ user }: { user: string }) => {
      const data = JSON.parse(user)
      expect(Object.keys(data.output_contract).at(-1)).toBe('deterministic_candidate_ids')
      expect(data.output_contract.deterministic_candidate_ids).toEqual(
        candidates.map((candidate) => candidate.candidate_id)
      )
      return {
        status: 'ok' as const,
        provider: 'openai',
        model: 'reviewer',
        content: JSON.stringify({
          schema: 'object_wiki.semantic_review.v1',
          verdicts: candidates.map((candidate) => ({
            candidate_id: candidate.candidate_id,
            outcome: 'supported',
            action: 'reword',
            replacement: candidate.unit_ids.includes(UNIT_A)
              ? 'Lea leitet den Vertrieb.'
              : candidate.statement,
            context_faithfulness: 'faithful',
            current_state_support: 'not_claimed',
            rendered_language: 'de',
          })),
        }),
      }
    })

    const result = await new ObjectWikiSemanticReviewer(
      { complete },
      'shared SARA voice'
    ).review({
      tenantId: 'tenant',
      userId: 'user',
      now: NOW.toISOString(),
      content: page,
      evidence,
    })

    const homeItems = result.content.sections
      .filter((section) => section.key !== 'recent_changes' && section.key !== 'sources')
      .flatMap((section) => section.items)
    const afterByUnit = new Map(
      homeItems.flatMap((item) => item.unit_ids.map((id) => [id, item] as const))
    )
    expect(afterByUnit.get(UNIT_A)).toMatchObject({
      statement: 'Lea leitet den Vertrieb.',
      rendering: 'llm',
      original_statements: beforeByUnit.get(UNIT_A)!.original_statements,
    })
    expect(afterByUnit.get(UNIT_B)).toMatchObject({
      statement: candidateByUnit.get(UNIT_B)!.statement,
      rendering: 'deterministic',
      original_statements: beforeByUnit.get(UNIT_B)!.original_statements,
    })
    expect(result.review.events).toEqual([
      expect.objectContaining({
        candidate_id: candidateByUnit.get(UNIT_A)!.candidate_id,
        outcome: 'reworded',
        original_statement: candidateByUnit.get(UNIT_A)!.statement,
        replacement_statement: 'Lea leitet den Vertrieb.',
      }),
    ])
    const recent = result.content.sections.find((section) => section.key === 'recent_changes')!
    const recentByUnit = new Map(
      recent.items.flatMap((item) => item.unit_ids.map((id) => [id, item] as const))
    )
    expect(recentByUnit.get(UNIT_A)?.statement).toBe('Lea leitet den Vertrieb.')
    expect(recentByUnit.get(UNIT_B)?.statement).toBe(candidateByUnit.get(UNIT_B)!.statement)
  })

  it('renders a complete page from typed values when there are zero LLM items', () => {
    const content = render(null)
    expect(content.sections.map((section) => section.key)).toEqual([...WIKI_SECTION_KEYS])
    const assignable = content.sections.filter(
      (section) => section.key !== 'recent_changes' && section.key !== 'sources'
    )
    const renderedUnitIds = assignable.flatMap((section) =>
      section.items.flatMap((item) => item.unit_ids)
    )
    expect([...renderedUnitIds].sort()).toEqual([UNIT_A, UNIT_B, UNIT_C])
    expect(
      assignable.flatMap((s) => s.items).every((item) => item.rendering === 'deterministic')
    ).toBe(true)
    expect(content.sections.find((s) => s.key === 'current')?.items[0]?.statement).toBe(
      'Head of Procurement'
    )
    expect(content.summary).toBeNull()
    expect(content.generation).toMatchObject({
      state: 'deterministic',
      reason: 'WORKLOAD_DISABLED',
      llm_items_accepted: 0,
      deterministic_items: 3,
      model: null,
    })
    expect(content.coverage).toEqual({
      unit_count: 3,
      source_count: 2,
      contested_count: 1,
      omitted: [{ reason: 'policy_filtered', count: 2 }],
      // No narrative was written, so the page makes no claim the summary could fall short of.
      narrative_excluded: null,
      // The fixture subject has no thread census; a page that cannot count its material says so
      // with `null` rather than with a 0-of-0 ratio.
      participation: null,
      // Three work-state/contact units, none carrying an about-subject marker: the page says so
      // rather than letting them read as things the subject said.
      attribution: { total: 3, subject: 0, other: 0, unresolved: 0, unattributed: 3 },
      complete: false,
    })
  })

  it('binds LLM items to machine state: weakest support and confirmation, contested, sources union', () => {
    const content = render(accepted)
    const decisions = content.sections.find((section) => section.key === 'decisions')!
    expect(decisions.items).toHaveLength(1)
    const [item] = decisions.items
    expect(item).toMatchObject({
      rendering: 'llm',
      statement: 'Nora chose vendor Acme.',
      unit_ids: [UNIT_A, UNIT_B],
      support_state: 'partially_supported',
      confirmation_state: 'unreviewed',
      contested: true,
      observed_at: '2026-08-03T07:12:00.000Z',
      valid_until: '2026-12-31T00:00:00.000Z',
      limitations: ['CONTESTED'],
    })
    expect(item!.sources.map((source) => source.source_ref).sort()).toEqual(
      [chatCitation.source_ref, mailCitation.source_ref].sort()
    )
    expect(item!.item_key).toMatch(/^wi_[a-f0-9]{24}$/)
    // The uncited unit is still on the page, deterministically.
    const commitments = content.sections.find((section) => section.key === 'commitments')!
    expect(commitments.items.map((entry) => [entry.rendering, entry.unit_ids])).toEqual([
      ['deterministic', [UNIT_C]],
    ])
    expect(content.generation).toMatchObject({
      llm_items_accepted: 1,
      llm_items_dropped: { ungrounded_token: 1 },
      deterministic_items: 1,
    })
  })

  it('lists items whose cited head changed within 30 days under recent changes', () => {
    const content = render(accepted)
    const recent = content.sections.find((section) => section.key === 'recent_changes')!
    expect(recent.items.map((item) => item.unit_ids)).toEqual([[UNIT_A, UNIT_B]])
    expect(recent.items[0]!.section).toBe('recent_changes')
  })

  it('renders one sources item per distinct citation with the citing units, newest first', () => {
    const content = render(null)
    const sources = content.sections.find((section) => section.key === 'sources')!
    // Sources are ordered newest-first by observed_at like every other section (renderer v4,
    //): the mail (3 Aug) sorts above the chat (29 Jul).
    expect(sources.items.map((item) => [item.statement, item.unit_ids])).toEqual([
      [mailCitation.label, [UNIT_B]],
      [chatCitation.label, [UNIT_A, UNIT_C]],
    ])
  })

  it('renders person knowledge in identity and orders the rest strictly newest-first', () => {
    const PERSON = '10000000-0000-4000-8000-00000000000d'
    const MAIL_A = '10000000-0000-4000-8000-00000000000e'
    const CHAT_B = '10000000-0000-4000-8000-00000000000f'
    const MAIL_C = '10000000-0000-4000-8000-000000000010'
    const mailCitationLater = {
      ...mailCitation,
      source_ref: 'email_message:20000000-0000-4000-8000-000000000003',
      label: 'E-Mail · Re: Angebot · m.mueller@example.com · 10 Aug 2026 08:00',
      observed_at: '2026-08-10T06:00:00.000Z',
    }
    const topicUnits: ObjectWikiInputUnit[] = [
      // Oldest unit on the page; renderer v3 gives it the identity section.
      unit({
        alias: 'u1',
        unit_id: PERSON,
        label_key: 'person.attribute',
        value_text: 'Die Katze heisst Minka',
        observed_at: '2026-06-01T09:00:00.000Z',
        citations: [chatCitation],
      }),
      unit({
        alias: 'u2',
        unit_id: MAIL_A,
        label_key: 'contact.role',
        observed_at: '2026-08-10T06:00:00.000Z',
        citations: [mailCitationLater],
      }),
      // Dated between the two mail units and on a different topic; renderer v2 clustered it below
      // the older MAIL_C, renderer v4 keeps it in strict date order.
      unit({
        alias: 'u3',
        unit_id: CHAT_B,
        label_key: 'contact.role',
        observed_at: '2026-08-08T06:00:00.000Z',
        citations: [chatCitation],
      }),
      unit({
        alias: 'u4',
        unit_id: MAIL_C,
        label_key: 'contact.role',
        observed_at: '2026-08-05T06:00:00.000Z',
        citations: [mailCitation],
      }),
    ]
    const content = renderObjectWikiContent({
      input: { ...input(), units: topicUnits },
      validation: null,
      vocabulary: contactWikiProjection,
      now: NOW,
      fingerprint: 'ff'.repeat(32),
      generation: {
        state: 'deterministic',
        reason: 'WORKLOAD_DISABLED',
        model: null,
        prompt_version: null,
      },
    })
    const identity = content.sections.find((section) => section.key === 'identity')!
    expect(identity.items.map((item) => item.unit_ids[0])).toEqual([PERSON])
    const current = content.sections.find((section) => section.key === 'current')!
    expect(current.items.map((item) => item.unit_ids[0])).toEqual([MAIL_A, CHAT_B, MAIL_C])
  })

  it('keeps a lapsed validity window in date order and phrases it as history', () => {
    const CURRENT_UNIT = '10000000-0000-4000-8000-000000000011'
    const EXPIRED_UNIT = '10000000-0000-4000-8000-000000000012'
    const timeUnits: ObjectWikiInputUnit[] = [
      // Newer window, already lapsed at NOW (2026-08-29): renderer v4 keeps it in strict date
      // order (newest observed_at first) but still phrases it as history.
      unit({
        alias: 'u1',
        unit_id: EXPIRED_UNIT,
        label_key: 'email.stated_constraint',
        unit_type: 'constraint',
        value_text: 'Nur vormittags erreichbar',
        observed_at: '2026-08-20T09:00:00.000Z',
        // Vienna (CEST) whole day 24.08.2026, the shape the email compiler emits.
        valid_from: '2026-08-23T22:00:00.000Z',
        valid_until: '2026-08-24T21:59:59.999Z',
      }),
      unit({
        alias: 'u2',
        unit_id: CURRENT_UNIT,
        label_key: 'contact.role',
        observed_at: '2026-07-29T14:00:00.000Z',
      }),
    ]
    const content = renderObjectWikiContent({
      input: { ...input(), units: timeUnits },
      validation: null,
      vocabulary: contactWikiProjection,
      now: NOW,
      fingerprint: 'ff'.repeat(32),
      generation: {
        state: 'deterministic',
        reason: 'WORKLOAD_DISABLED',
        model: null,
        prompt_version: null,
      },
    })
    const current = content.sections.find((section) => section.key === 'current')!
    // Strict newest-first: the lapsed window (observed 2026-08-20) sorts ABOVE the current fact
    // (observed 2026-07-29); it is still phrased as history rather than sunk (renderer v4).
    expect(current.items.map((item) => item.unit_ids[0])).toEqual([EXPIRED_UNIT, CURRENT_UNIT])
    expect(current.items[0]?.statement).toBe(
      'was valid until 24.08.2026: Nur vormittags erreichbar'
    )
  })

  it('orders every section strictly newest-first across mixed sources, contested and lapsed items', () => {
    // Five `current` units whose observed dates interleave across topics; two carry signals the
    // renderer-v2 sort used to reorder by (a contested item and a lapsed-window item). Renderer v4
    // ignores topic, contested and expiry for ORDER and sorts strictly by observed_at descending
    // (owner decision). Regression pin for the owner's
    // report that a newer item rendered below older ones.
    const ids = [
      '10000000-0000-4000-8000-0000000000a1',
      '10000000-0000-4000-8000-0000000000a2',
      '10000000-0000-4000-8000-0000000000a3',
      '10000000-0000-4000-8000-0000000000a4',
      '10000000-0000-4000-8000-0000000000a5',
    ] as const
    const cite = (n: number, iso: string) => ({
      source_ref: `email_message:20000000-0000-4000-8000-0000000000b${n}`,
      object_type: 'email_message',
      label: `E-Mail · Thema ${n} · 0${n} · ${iso}`,
      observed_at: iso,
      href: null,
    })
    const mixed: ObjectWikiInputUnit[] = [
      // Newest overall; sits in its own topic.
      unit({
        alias: 'u1',
        unit_id: ids[0],
        observed_at: '2026-08-15T06:00:00.000Z',
        citations: [cite(1, '2026-08-15T06:00:00.000Z')],
      }),
      // Second-newest AND contested — v2 would have floated it; v4 keeps it on its date.
      unit({
        alias: 'u2',
        unit_id: ids[1],
        observed_at: '2026-08-12T06:00:00.000Z',
        contested: true,
        contradiction_group_id: '60000000-0000-4000-8000-0000000000c2',
        citations: [cite(2, '2026-08-12T06:00:00.000Z')],
      }),
      // Same topic as the newest, but older: must not cluster up under it.
      unit({
        alias: 'u3',
        unit_id: ids[2],
        observed_at: '2026-08-10T06:00:00.000Z',
        citations: [cite(1, '2026-08-10T06:00:00.000Z')],
      }),
      unit({
        alias: 'u4',
        unit_id: ids[3],
        observed_at: '2026-08-05T06:00:00.000Z',
        citations: [cite(3, '2026-08-05T06:00:00.000Z')],
      }),
      // Oldest AND lapsed — v2 would have sunk it to the very bottom anyway; v4 places it by date
      // (here it is the oldest, so bottom coincides, but the order is date-driven, not sink-driven).
      unit({
        alias: 'u5',
        unit_id: ids[4],
        unit_type: 'constraint',
        label_key: 'email.stated_constraint',
        observed_at: '2026-02-03T06:00:00.000Z',
        valid_from: '2026-02-02T22:00:00.000Z',
        valid_until: '2026-02-03T21:59:59.999Z',
        citations: [cite(4, '2026-02-03T06:00:00.000Z')],
      }),
    ]
    const content = renderObjectWikiContent({
      input: { ...input(), units: mixed },
      validation: null,
      vocabulary: contactWikiProjection,
      now: NOW,
      fingerprint: 'ff'.repeat(32),
      generation: {
        state: 'deterministic',
        reason: 'WORKLOAD_DISABLED',
        model: null,
        prompt_version: null,
      },
    })
    for (const section of content.sections) {
      const dates = section.items.map((item) => item.observed_at ?? '')
      const strictlyDescending = [...dates].sort((left, right) =>
        left < right ? 1 : left > right ? -1 : 0
      )
      expect(dates).toEqual(strictlyDescending)
    }
    const current = content.sections.find((section) => section.key === 'current')!
    expect(current.items.map((item) => item.unit_ids[0])).toEqual([
      ids[0],
      ids[1],
      ids[2],
      ids[3],
      ids[4],
    ])
  })

  it('renders every admitted unit in its home section, however many there are', () => {
    // Renderer v6 (owner rule #1): 45 fact units map to `current`, and all 45
    // render. The v3 budget of 30 kept the page short by taking 15 units off it altogether, which
    // is the silent cap the owner ruled out — visible as a count, but not reachable and not there.
    // `recent_changes` is a VIEW of those same items, so it keeps its budget and pages the rest.
    const many = Array.from({ length: 45 }, (_, index) =>
      unit({
        alias: `u${index + 1}`,
        unit_id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        value_text: `Fact number ${index + 1}`,
        observed_at: `2026-08-${String((index % 28) + 1).padStart(2, '0')}T10:00:00.000Z`,
        head: {
          head_key_hash: 'ab'.repeat(32),
          head_version: 1,
          // Within the 30-day recent window, strictly ordered so the recency cut is deterministic.
          updated_at: `2026-08-${String((index % 28) + 1).padStart(2, '0')}T10:00:00.000Z`,
        },
      })
    )
    const content = renderObjectWikiContent({
      input: { ...input(), units: many },
      validation: null,
      vocabulary: contactWikiProjection,
      now: NOW,
      fingerprint: 'ff'.repeat(32),
      generation: {
        state: 'deterministic',
        reason: 'WORKLOAD_DISABLED',
        model: null,
        prompt_version: null,
      },
    })
    const current = content.sections.find((section) => section.key === 'current')!
    expect(current.items).toHaveLength(45)
    expect(current.more).toBeUndefined()
    // N units in, N items out: every admitted unit has an item in exactly one home section.
    const homePlacements = content.sections
      .filter((section) => section.key !== 'recent_changes' && section.key !== 'sources')
      .flatMap((section) => section.items.flatMap((item) => item.unit_ids))
    expect(homePlacements).toHaveLength(many.length)
    const homeUnitIds = new Set(homePlacements)
    expect(homeUnitIds.size).toBe(many.length)
    expect([...homeUnitIds].sort()).toEqual(many.map((item) => item.unit_id).sort())

    const recent = content.sections.find((section) => section.key === 'recent_changes')!
    expect(recent.items).toHaveLength(40)
    // The recency window keeps the NEWEST changes: the five it does not list are the oldest head
    // updates (both day-1 items, both day-2 items, and one of the day-3 pair).
    const keptDays = recent.items.map((item) => item.observed_at?.slice(8, 10) ?? '')
    expect(keptDays.every((day) => Number(day) >= 3)).toBe(true)
    expect(keptDays.filter((day) => day === '03')).toHaveLength(1)
    // The view PAGES rather than drops, and names the units it does not list.
    expect(recent.more?.count).toBe(5)
    expect(recent.more?.unit_ids).toHaveLength(5)
    for (const unitId of recent.more!.unit_ids) expect(homeUnitIds.has(unitId)).toBe(true)
    // A bounded view's overflow is not an omission: nothing is missing from the page. The only
    // entry left is the read-level one the input carried in.
    expect(content.coverage.omitted).toEqual([{ reason: 'policy_filtered', count: 2 }])
  })

  it('bounds the sources index to its budget, keeping the newest citations', () => {
    const many = Array.from({ length: 65 }, (_, index) =>
      unit({
        alias: `u${index + 1}`,
        unit_id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        citations: [
          {
            ...mailCitation,
            source_ref: `email_message:20000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
            label: `E-Mail · Nr ${index + 1} · m.mueller@example.com · Aug 2026`,
            observed_at: `2026-08-01T${String(index % 24).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}:00.000Z`,
          },
        ],
      })
    )
    const content = renderObjectWikiContent({
      input: { ...input(), units: many },
      validation: null,
      vocabulary: contactWikiProjection,
      now: NOW,
      fingerprint: 'ff'.repeat(32),
      generation: {
        state: 'deterministic',
        reason: 'WORKLOAD_DISABLED',
        model: null,
        prompt_version: null,
      },
    })
    const sources = content.sections.find((section) => section.key === 'sources')!
    expect(sources.items).toHaveLength(60)
    expect(content.coverage.source_count).toBe(65)
    // Renderer v6: the citation index is a VIEW, so it pages instead of counting an omission, and
    // the five citations it does not list name the units they belong to.
    expect(sources.more?.count).toBe(5)
    expect(sources.more?.unit_ids).toHaveLength(5)
    expect(content.coverage.omitted).toEqual([{ reason: 'policy_filtered', count: 2 }])
  })

  it('keeps noncontact selection bounded and gives contacts the complete candidate pool', () => {
    const many = Array.from({ length: 70 }, (_, index) =>
      unit({
        alias: `u${index + 1}`,
        unit_id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        // Every 7th unit carries the identity layer; all of them must reach the narrative.
        label_key: index % 7 === 0 ? 'person.attribute' : 'contact.role',
      })
    )
    const narrated = narratedUnits(many)
    expect(narrated).toHaveLength(60)
    expect(narrated.slice(0, 10).every((entry) => entry.label_key === 'person.attribute')).toBe(
      true
    )
    const context = input()
    const prompt = buildObjectWikiPrompt({ ...context, units: many,
      subject: { ...context.subject, object_type: 'initiative' },
      family_schema: 'object_wiki.initiative.v1',
    }, initiativeWikiProjection)
    const user = JSON.parse(prompt.user) as {
      units: readonly { i: string; source?: string }[]
      summary_additional_units: readonly { i: string; source?: string }[]
    }
    expect(user.units).toHaveLength(60)
    expect(user.summary_additional_units).toHaveLength(10)
    expect(new Set([...user.units, ...user.summary_additional_units].map(unit => unit.i)).size).toBe(70)
    expect(user.summary_additional_units.every(unit => unit.source === chatCitation.label)).toBe(true)
    const contactPrompt = buildObjectWikiPrompt({ ...context, units: many }, contactWikiProjection)
    const contactData = JSON.parse(contactPrompt.user)
    expect(contactData.units).toHaveLength(70)
    expect(contactData.summary_additional_units).toEqual([])
    expect(contactPrompt.system).toContain('at most 60 distinct assertion groups across detailed items')
    expect(contactPrompt.system).toContain('summary may cite any group in the complete DATA.units pool')
    expect(contactPrompt.system).toContain('Any listed group may be selected regardless of its position')
    // Below the budget nothing is filtered or reordered.
    expect(narratedUnits(units)).toEqual(units)
  })

  it('puts mail facts about the contact before chat questions while preserving all sources and overflow', () => {
    const context = { ...input(), subject_addresses: ['person@example.com'] }
    const questions = Array.from({ length: 60 }, (_, index) => unit({
      alias: `q${index}`, unit_id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      label_key: 'chat.open_question',
    }))
    const mail = unit({
      alias: 'mail', unit_id: UNIT_B, label_key: 'person.attribute',
      about_subject: { binding: 'author', subject_object_ref_id: null, subject_name: 'person@example.com' },
      sources: [{ source_ref: mailCitation.source_ref, object_type: 'email_message',
        object_id: '20000000-0000-4000-8000-000000000002', object_ref_id: UNIT_C,
        observed_at: mailCitation.observed_at, role: 'support' }],
      citations: [mailCitation],
    })
    const other = unit({ ...mail, alias: 'other', unit_id: UNIT_C,
      about_subject: { binding: 'author', subject_object_ref_id: null, subject_name: 'another@example.com' } })
    const ordered = narratedUnits([...questions, other, mail], undefined, context)
    expect(ordered[0]).toBe(mail)
    expect(ordered[1]).toBe(other)
    expect(ordered).toHaveLength(62)
    const prompt = JSON.parse(buildObjectWikiPrompt({ ...context, units: [...questions, other, mail] }, contactWikiProjection).user)
    expect(prompt.units[0].i).toBe('mail')
    expect(prompt.units.length + prompt.summary_additional_units.length).toBe(62)
    expect(narratedUnits([questions[0], mail], undefined, context)).toEqual([mail, questions[0]])
    expect(narratedUnits([questions[0], mail])).toEqual([questions[0], mail])
    const grouped = narratedUnits([questions[0], mail], [[questions[0].unit_id, mail.unit_id]], context)
    expect(grouped).toEqual([mail])
    const groupedPrompt = JSON.parse(buildObjectWikiPrompt({ ...context,
      units: [questions[0], mail], unit_groups: [[questions[0].unit_id, mail.unit_id]],
    }, contactWikiProjection).user)
    expect(groupedPrompt.units).toHaveLength(1)
    expect(groupedPrompt.summary_additional_units).toHaveLength(0)
  })

  it('narrates a contact-authored mail work state without inventing a person attribution', () => {
    const context = { ...input(), subject_addresses: ['person@example.com'] }
    const personFacts = Array.from({ length: 60 }, (_, index) => unit({
      alias: `p${index}`, unit_id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      label_key: 'person.attribute',
    }))
    const workState = unit({ alias: 'authored', unit_id: UNIT_B,
      label_key: 'email.pending_action', unit_type: 'next_action', about_subject: null,
      source_author_addresses: [' PERSON@Example.Com '],
      sources: [{ source_ref: mailCitation.source_ref, object_type: 'email_message',
        object_id: '20000000-0000-4000-8000-000000000002', object_ref_id: UNIT_C,
        observed_at: mailCitation.observed_at, role: 'support' }], citations: [mailCitation] })
    const other = unit({ ...workState, alias: 'other', unit_id: UNIT_C,
      source_author_addresses: ['person@example.com.unrelated.test'] })
    const unknown = unit({ ...workState, alias: 'unknown', unit_id: UNIT_A,
      source_author_addresses: undefined })
    const foreignPerson = unit({ ...workState, alias: 'foreign', unit_id: '10000000-0000-4000-8000-00000000000d',
      label_key: 'person.attribute', about_subject: { binding: 'author',
        subject_object_ref_id: null, subject_name: 'someone-else@example.com' } })
    const all = [...personFacts, other, unknown, foreignPerson, workState]
    const selected = narratedUnits(all, undefined, context)
    expect(selected[0]).toBe(workState)
    expect(selected).toHaveLength(all.length)
    expect(selected.indexOf(other)).toBeGreaterThan(selected.indexOf(workState))
    expect(selected.indexOf(unknown)).toBeGreaterThan(selected.indexOf(workState))
    expect(selected.indexOf(foreignPerson)).toBeGreaterThan(selected.indexOf(workState))
    expect(workState.about_subject).toBeNull()
    const prompt = JSON.parse(buildObjectWikiPrompt({ ...context, units: all }, contactWikiProjection).user)
    expect(prompt.units[0].i).toBe('authored')
    expect(prompt.units.length + prompt.summary_additional_units.length).toBe(all.length)
    expect(JSON.stringify(prompt)).not.toContain('source_author_addresses')
  })

  it('lets the contact writer choose an older factual group after sixty newer mail work states', () => {
    const homeIds = (content: ReturnType<typeof renderObjectWikiContent>) => new Set(content.sections
      .filter(section => section.key !== 'recent_changes' && section.key !== 'sources')
      .flatMap(section => section.items.flatMap(item => item.unit_ids)))
    const context = { ...input(), subject_addresses: ['person@example.com'], omitted: [] }
    const mailSource = { source_ref: mailCitation.source_ref, object_type: 'email_message' as const,
      object_id: '20000000-0000-4000-8000-000000000002', object_ref_id: UNIT_C,
      observed_at: mailCitation.observed_at, role: 'support' as const }
    const newer = Array.from({ length: 65 }, (_, index) => unit({
      alias: `new${index}`, unit_id: `10000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`,
      label_key: 'email.pending_action', unit_type: 'next_action', value_text: 'Eine Freigabe steht aus.',
      observed_at: '2026-09-01T09:00:00.000Z', source_author_addresses: ['person@example.com'],
      sources: [mailSource], citations: [mailCitation],
    }))
    const older = unit({ alias: 'older', unit_id: UNIT_B, unit_type: 'decision',
      label_key: 'email.confirmed_decision', value_text: 'Nora hat die Anwendung getestet.',
      observed_at: '2026-03-01T09:00:00.000Z', source_author_addresses: ['person@example.com'],
      sources: [mailSource], citations: [mailCitation],
    })
    const equivalent = unit({ ...older, alias: 'equivalent', unit_id: UNIT_C,
      label_key: 'chat.confirmed_decision', sources: [], citations: [chatCitation] })
    const all = [...newer, equivalent, older]
    const candidateInput = { ...context, units: all, unit_groups: [[older.unit_id, equivalent.unit_id]] }
    const prompt = buildObjectWikiPrompt(candidateInput, contactWikiProjection)
    const data = JSON.parse(prompt.user)
    expect(data.units).toHaveLength(66)
    expect(data.units[65].i).toBe('older')
    expect(data.summary_additional_units).toEqual([])
    expect(prompt.user).not.toContain('source_author_addresses')
    const validation = validateObjectWikiGeneration({ schema: 'sara.object-wiki-generation.v1',
      items: [{ section: 'decisions', statement: older.value_text, unit_ids: ['older'] }],
      summary: { statement: newer[0]!.value_text, unit_ids: ['new0'] },
    }, candidateInput)
    expect(validation.status).toBe('accepted')
    expect(validation.items[0]?.unit_ids).toEqual([older.unit_id, equivalent.unit_id].sort())
    const content = renderObjectWikiContent({ input: candidateInput, validation,
      vocabulary: contactWikiProjection, now: NOW, fingerprint: 'ff'.repeat(32),
      generation: { state: 'current', reason: null, model: null, prompt_version: 'object-wiki-generation.v13' },
    })
    expect(homeIds(content).size).toBe(all.length)
    expect(content.coverage.narrative_excluded?.unit_ids).toEqual(newer.slice(1).map(entry => entry.unit_id))
    expect(content.coverage.narrative_excluded?.count).toBe(64)
    const rejected = validateObjectWikiGeneration({ schema: 'sara.object-wiki-generation.v1',
      items: [{ section: 'commitments', statement: 'Eine Freigabe steht aus.',
        unit_ids: newer.slice(0, 61).map(entry => entry.alias) }],
      summary: { statement: '', unit_ids: [] },
    }, candidateInput)
    expect(rejected).toMatchObject({ status: 'rejected', reason: 'NARRATIVE_GROUP_BUDGET_EXCEEDED' })
    const fallback = renderObjectWikiContent({ input: candidateInput, validation: rejected,
      vocabulary: contactWikiProjection, now: NOW, fingerprint: 'ff'.repeat(32),
      generation: { state: 'deterministic', reason: 'GENERATION_REJECTED', model: null,
        prompt_version: 'object-wiki-generation.v13' },
    })
    expect(homeIds(fallback).size).toBe(all.length)
    expect(fallback.summary).toBeNull()
    expect(fallback.coverage.narrative_excluded).toBeNull()
    expect(fallback.limitations.some(value => value.includes('61 distinct assertion groups'))).toBe(true)
  })

  it('teaches the three-layer composition and hands each unit its topic source', () => {
    // Prompt v2 (owner decision /).
    const prompt = buildObjectWikiPrompt(input(), contactWikiProjection)
    expect(prompt.system).toContain('first WHO the subject is')
    // Prompt v5: the section rule is generated from the renderer's own table,
    // so the writer is told exactly what the deterministic layer does.
    expect(prompt.system).toContain('person.attribute -> identity')
    expect(prompt.system).toContain('person.relation -> relationships')
    expect(prompt.system).toContain('decision, rejected_option -> decisions')
    expect(prompt.system).toContain('never filter, soften, or comment')
    expect(prompt.system).toContain(
      'Never replace a relative expression with a guessed absolute date'
    )
    expect(prompt.system).toContain('WHO waits on WHOM')
    expect(prompt.system).toContain('lies before today is history')
    const user = JSON.parse(prompt.user) as {
      today: string
      units: readonly { i: string; source?: string }[]
    }
    expect(user.today).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(user.units[0]?.source).toBe(chatCitation.label)
    expect(user.units[1]?.source).toBe(mailCitation.label)
  })
})

/**
 * Third-party person knowledge (defect A of owner decision, ledger issue
 * 0854). The page subject is Nora; every unit here is a `person.*` statement, and the only thing
 * that decides where it renders is the about-subject marker the extraction wrote.
 */
describe('ObjectWikiRenderer environment section', () => {
  const SUBJECT_REF = '50000000-0000-4000-8000-000000000001'
  const OTHER_REF = '50000000-0000-4000-8000-000000000009'

  function contactUnit(
    alias: string,
    unitId: string,
    value: string,
    about: ObjectWikiInputUnit['about_subject'],
    observedAt = '2026-07-29T14:00:00.000Z'
  ): ObjectWikiInputUnit {
    return unit({
      alias,
      unit_id: unitId,
      unit_type: 'fact',
      label_key: 'person.attribute',
      value_text: value,
      about_subject: about,
      observed_at: observedAt,
      head: { head_key_hash: 'ab'.repeat(32), head_version: 1, updated_at: observedAt },
    })
  }

  function renderUnits(
    contactUnits: readonly ObjectWikiInputUnit[],
    validation: ObjectWikiValidationResult | null = null
  ) {
    return renderObjectWikiContent({
      input: { ...input(), units: [...contactUnits], omitted: [] },
      validation,
      vocabulary: contactWikiProjection,
      now: NOW,
      fingerprint: 'ff'.repeat(32),
      generation: { state: 'deterministic', reason: null, model: null, prompt_version: null },
    })
  }

  const sectionOf = (content: ReturnType<typeof renderUnits>, key: string) =>
    content.sections.find((section) => section.key === key)!

  it('keeps a person unit about the page subject in identity', () => {
    const content = renderUnits([
      contactUnit('u1', UNIT_A, 'Nora leads procurement', {
        binding: 'author',
        subject_object_ref_id: SUBJECT_REF,
        subject_name: 'nora@example.test',
      }),
    ])
    expect(sectionOf(content, 'identity').items).toHaveLength(1)
    expect(sectionOf(content, 'environment').items).toHaveLength(0)
    expect(sectionOf(content, 'identity').items[0]?.statement).toBe(
      'Nora leads procurement'
    )
  })

  it('moves a person unit about another contact into environment', () => {
    const content = renderUnits([
      contactUnit('u1', UNIT_A, 'Nora leads procurement', {
        binding: 'author',
        subject_object_ref_id: SUBJECT_REF,
        subject_name: null,
      }),
      contactUnit('u2', UNIT_B, 'is KAM at APA', {
        binding: 'participant',
        subject_object_ref_id: OTHER_REF,
        subject_name: 'kolbrey@apa.test',
      }),
    ])
    expect(sectionOf(content, 'identity').items.map((item) => item.unit_ids)).toEqual([[UNIT_A]])
    expect(sectionOf(content, 'environment').items.map((item) => item.unit_ids)).toEqual([[UNIT_B]])
    expect(sectionOf(content, 'environment').items[0]?.statement).toBe(
      'kolbrey@apa.test: is KAM at APA'
    )
  })

  it('renders a named-but-unbound person with the recorded name and binds no contact', () => {
    const content = renderUnits([
      contactUnit('u1', UNIT_A, 'is KAM at APA', {
        binding: 'named_unbound',
        subject_object_ref_id: null,
        subject_name: 'Konstantin Kolbrey',
      }),
    ])
    const item = sectionOf(content, 'environment').items[0]!
    expect(item.statement).toBe('Konstantin Kolbrey: is KAM at APA')
    // The name stays a name: nothing here resolves to a contact, and the item still cites only
    // the unit it came from.
    expect(item.unit_ids).toEqual([UNIT_A])
    expect(JSON.stringify(item)).not.toContain('contact')
  })

  it('does not repeat a name the statement already carries', () => {
    const content = renderUnits([
      contactUnit('u1', UNIT_A, 'Konstantin Kolbrey is KAM at APA', {
        binding: 'named_unbound',
        subject_object_ref_id: null,
        subject_name: 'Konstantin Kolbrey',
      }),
    ])
    expect(sectionOf(content, 'environment').items[0]?.statement).toBe(
      'Konstantin Kolbrey is KAM at APA'
    )
  })

  it('leaves a person unit without the marker exactly where it rendered before', () => {
    const legacy = contactUnit('u1', UNIT_A, 'Nora leads procurement', null)
    const content = renderUnits([legacy])
    expect(sectionOf(content, 'environment').items).toHaveLength(0)
    expect(sectionOf(content, 'identity').items[0]?.statement).toBe(
      'Nora leads procurement'
    )
    // A marker that resolved no contact is the same "cannot tell" as no marker at all.
    const unresolved = renderUnits([
      contactUnit('u1', UNIT_A, 'Nora leads procurement', {
        binding: 'author',
        subject_object_ref_id: null,
        subject_name: null,
      }),
    ])
    expect(JSON.stringify(unresolved.sections)).toBe(JSON.stringify(content.sections))
  })

  it('orders the environment section strictly newest-first', () => {
    const content = renderUnits([
      contactUnit('u1', UNIT_A, 'oldest', third('Anna'), '2025-09-12T10:00:00.000Z'),
      contactUnit('u2', UNIT_B, 'newest', third('Bert'), '2026-02-03T10:00:00.000Z'),
      contactUnit('u3', UNIT_C, 'middle', third('Cara'), '2025-10-28T10:00:00.000Z'),
    ])
    expect(sectionOf(content, 'environment').items.map((item) => item.observed_at)).toEqual([
      '2026-02-03T10:00:00.000Z',
      '2025-10-28T10:00:00.000Z',
      '2025-09-12T10:00:00.000Z',
    ])
  })

  it('never caps the environment section, so nothing about it is omitted', () => {
    const many = Array.from({ length: 42 }, (_, index) =>
      contactUnit(
        `u${index + 1}`,
        `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        `fact ${index}`,
        third(`Person ${index}`),
        new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString()
      )
    )
    const content = renderUnits(many)
    expect(sectionOf(content, 'environment').items).toHaveLength(many.length)
    expect(content.coverage.omitted).toEqual([])
    expect(content.coverage.complete).toBe(true)
  })

  it('routes an LLM item citing a third-party unit into environment', () => {
    const units = [
      contactUnit('u1', UNIT_A, 'Nora leads procurement', {
        binding: 'author',
        subject_object_ref_id: SUBJECT_REF,
        subject_name: null,
      }),
      contactUnit('u2', UNIT_B, 'is KAM at APA', third('Konstantin Kolbrey')),
    ]
    const content = renderUnits(units, {
      status: 'accepted',
      summary: null,
      items: [
        { section: 'identity', statement: 'Nora leads procurement.', unit_ids: [UNIT_A] },
        {
          section: 'identity',
          statement: 'Konstantin Kolbrey is KAM at APA.',
          unit_ids: [UNIT_B],
        },
      ],
      dropped: {},
    })
    expect(sectionOf(content, 'identity').items.map((item) => item.statement)).toEqual([
      'Nora leads procurement.',
    ])
    expect(sectionOf(content, 'environment').items.map((item) => item.statement)).toEqual([
      'Konstantin Kolbrey is KAM at APA.',
    ])
    expect(sectionOf(content, 'environment').items[0]?.rendering).toBe('llm')
  })

  it('keeps third-party items out of the recent-changes window', () => {
    const recent = '2026-08-25T10:00:00.000Z'
    const content = renderUnits([
      contactUnit(
        'u1',
        UNIT_A,
        'Nora leads procurement',
        {
          binding: 'author',
          subject_object_ref_id: SUBJECT_REF,
          subject_name: null,
        },
        recent
      ),
      contactUnit('u2', UNIT_B, 'is KAM at APA', third('Konstantin Kolbrey'), recent),
    ])
    expect(sectionOf(content, 'recent_changes').items.map((item) => item.unit_ids)).toEqual([
      [UNIT_A],
    ])
    expect(sectionOf(content, 'environment').items.map((item) => item.unit_ids)).toEqual([[UNIT_B]])
  })

  function third(name: string): ObjectWikiInputUnit['about_subject'] {
    return { binding: 'named_unbound', subject_object_ref_id: null, subject_name: name }
  }
})

/**
 * Owner rule #1 —
 * every cap that drops items must surface what it omitted AND offer a way to page to the rest.
 */
describe('ObjectWikiRenderer completeness (issue 0855)', () => {
  function facts(count: number, labelKey = 'contact.role'): ObjectWikiInputUnit[] {
    return Array.from({ length: count }, (_, index) =>
      unit({
        alias: `u${index + 1}`,
        unit_id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        label_key: labelKey,
        value_text: `Fact number ${index + 1}`,
        // Outside the 30-day recency window, so `recent_changes` cannot mask a missing home item.
        observed_at: '2025-01-01T10:00:00.000Z',
        head: {
          head_key_hash: 'ab'.repeat(32),
          head_version: 1,
          updated_at: '2025-01-01T10:00:00.000Z',
        },
      })
    )
  }

  function renderFacts(units: readonly ObjectWikiInputUnit[]) {
    return renderObjectWikiContent({
      input: { ...input(), units, omitted: [] },
      validation: null,
      vocabulary: contactWikiProjection,
      now: NOW,
      fingerprint: 'ff'.repeat(32),
      generation: {
        state: 'deterministic',
        reason: 'WORKLOAD_DISABLED',
        model: null,
        prompt_version: null,
      },
    })
  }

  function homeUnitIds(content: ReturnType<typeof renderFacts>): Set<string> {
    return new Set(
      content.sections
        .filter((section) => section.key !== 'recent_changes' && section.key !== 'sources')
        .flatMap((section) => section.items.flatMap((item) => item.unit_ids))
    )
  }

  // Every size the old 30-item budget would have cut, including one an order of magnitude past it.
  for (const size of [31, 45, 90, 150]) {
    it(`renders all ${size} admitted units as items, one home section each`, () => {
      const units = facts(size)
      const content = renderFacts(units)
      expect(homeUnitIds(content).size).toBe(size)
      expect(content.sections.find((section) => section.key === 'current')!.items).toHaveLength(
        size
      )
      // Exactly one home: no unit is rendered twice to fake completeness.
      const homePlacements = content.sections
        .filter((section) => section.key !== 'recent_changes' && section.key !== 'sources')
        .flatMap((section) => section.items.flatMap((item) => item.unit_ids))
      expect(homePlacements).toHaveLength(size)
      expect(content.coverage.omitted).toEqual([])
      expect(content.coverage.complete).toBe(true)
    })
  }

  it('sends each label key to its one declared home section', () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      // [label_key, unit_type, expected section] — the table, asserted through the renderer.
      ['person.attribute', 'fact', 'identity'],
      ['person.biography_event', 'observation', 'identity'],
      ['person.style_note', 'observation', 'identity'],
      // The 0855 correction: a relation is how the subject relates to others, not who she is.
      ['person.relation', 'relationship', 'relationships'],
      ['email.confirmed_decision', 'decision', 'decisions'],
      ['chat.confirmed_decision', 'decision', 'decisions'],
      ['email.commitment', 'commitment', 'commitments'],
      ['email.pending_action', 'next_action', 'commitments'],
      ['email.open_question', 'open_question', 'questions'],
      ['email.risk_or_blocker', 'risk', 'risks'],
      ['email.requirement', 'requirement', 'current'],
      ['email.stated_constraint', 'constraint', 'current'],
      ['email.correction', 'correction', 'current'],
      ['contact.role', 'fact', 'current'],
      ['initiative.opportunity', 'opportunity', 'open_loops'],
      // An unregistered label remains a reachable unit and follows its existing type fallback.
      ['some.future_label', 'decision', 'decisions'],
    ]
    const units = cases.map(([labelKey, unitType], index) =>
      unit({
        alias: `u${index + 1}`,
        unit_id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        label_key: labelKey,
        unit_type: unitType,
        value_text: `value ${index + 1}`,
        observed_at: '2025-01-01T10:00:00.000Z',
        head: {
          head_key_hash: 'ab'.repeat(32),
          head_version: 1,
          updated_at: '2025-01-01T10:00:00.000Z',
        },
      })
    )
    const content = renderFacts(units)
    const sectionOfUnit = new Map(
      content.sections.flatMap((section) =>
        section.key === 'recent_changes' || section.key === 'sources'
          ? []
          : section.items.map((item) => [item.unit_ids[0]!, section.key] as const)
      )
    )
    expect(cases.map(([, , expected]) => expected)).toEqual(
      units.map((entry) => sectionOfUnit.get(entry.unit_id))
    )
    // And the table itself, read directly, agrees with what the renderer did.
    for (const [labelKey, unitType, expected] of cases) {
      expect(sectionForUnit(unitType, labelKey)).toBe(expected)
    }
    // An unlisted label falls back to its unit_type and remains in the rendered output.
    const futureUnit = units.at(-1)!
    expect(sectionOfUnit.get(futureUnit.unit_id)).toBe('decisions')
    expect(
      content.sections
        .find((section) => section.key === 'decisions')!
        .items.some((item) => item.unit_ids.includes(futureUnit.unit_id))
    ).toBe(true)
    expect(sectionForUnit('decision', 'some.future_label')).toBe('decisions')
    expect(WIKI_SECTION_BY_LABEL_KEY['person.relation']).toBe('relationships')
  })

  it('names contact units outside the actual validated item and summary choices', () => {
    const units = facts(OBJECT_WIKI_MAX_GENERATION_UNITS + 4)
    const cited = units[0]!.unit_id
    const content = renderObjectWikiContent({
      input: { ...input(), units, omitted: [] },
      validation: {
        status: 'accepted',
        summary: { statement: 'A summary.', unit_ids: [cited] },
        items: [{ section: 'current', statement: 'One fact.', unit_ids: [cited] }],
        dropped: {},
      },
      vocabulary: contactWikiProjection,
      now: NOW,
      fingerprint: 'ff'.repeat(32),
      generation: { state: 'current', reason: null, model: null, prompt_version: 'v5' },
    })
    // The units still RENDER — this is not an omission, it is the page saying which of its own
    // contents the narrative does not speak for.
    expect(homeUnitIds(content).size).toBe(units.length)
    expect(content.coverage.complete).toBe(true)
    expect(content.coverage.narrative_excluded?.count).toBe(units.length - 1)
    expect(content.coverage.narrative_excluded?.unit_ids).toEqual(
      units.slice(1).map((entry) => entry.unit_id)
    )
  })

  it('makes no narrative claim on a deterministic page', () => {
    expect(
      renderFacts(facts(OBJECT_WIKI_MAX_GENERATION_UNITS + 4)).coverage.narrative_excluded
    ).toBeNull()
  })
})

/**
 * The page renders the units that have NO `atomic_unit_head` row, which is
 * every unit of a `historical_event` label by construction (AtomicUnitReconciler.ts:704,725).
 */
describe('ObjectWikiRenderer historical units', () => {
  const HIST_A = '11000000-0000-4000-8000-00000000000a'
  const HIST_B = '11000000-0000-4000-8000-00000000000b'
  const HIST_C = '11000000-0000-4000-8000-00000000000c'
  const HIST_D = '11000000-0000-4000-8000-00000000000d'

  function historical(
    alias: string,
    unitId: string,
    unitType: string,
    labelKey: string,
    observedAt: string
  ): ObjectWikiInputUnit {
    return unit({
      alias,
      unit_id: unitId,
      unit_type: unitType,
      label_key: labelKey,
      value_text: 'Acme was chosen',
      observed_at: observedAt,
      head: null,
    })
  }

  function renderOnly(units: readonly ObjectWikiInputUnit[], now = NOW) {
    return renderObjectWikiContent({
      input: { ...input(), units: [...units], omitted: [], heads: [] },
      validation: null,
      vocabulary: contactWikiProjection,
      now,
      fingerprint: 'ff'.repeat(32),
      generation: { state: 'deterministic', reason: null, model: null, prompt_version: null },
    })
  }

  const sectionItems = (content: ReturnType<typeof renderOnly>, key: string) =>
    content.sections.find((section) => section.key === key)!.items

  it('files each of the four measured historical labels in its declared section', () => {
    const content = renderOnly([
      historical('u1', HIST_A, 'decision', 'email.confirmed_decision', '2026-08-01T09:00:00.000Z'),
      historical('u2', HIST_B, 'commitment', 'email.commitment', '2026-07-01T09:00:00.000Z'),
      historical('u3', HIST_C, 'observation', 'person.biography_event', '2026-06-01T09:00:00.000Z'),
      historical('u4', HIST_D, 'correction', 'email.correction', '2026-05-01T09:00:00.000Z'),
    ])
    expect(sectionItems(content, 'decisions').map((item) => item.unit_ids)).toEqual([[HIST_A]])
    expect(sectionItems(content, 'commitments').map((item) => item.unit_ids)).toEqual([[HIST_B]])
    expect(sectionItems(content, 'identity').map((item) => item.unit_ids)).toEqual([[HIST_C]])
    expect(sectionItems(content, 'current').map((item) => item.unit_ids)).toEqual([[HIST_D]])
    // Every admitted unit is counted, exactly as a head-backed one is.
    expect(content.coverage.unit_count).toBe(4)
    expect(content.coverage.omitted).toEqual([])
  })

  it('publishes no unit_head for a head-less unit, so its actions cannot be mis-fenced', () => {
    const content = renderOnly([
      historical('u1', HIST_A, 'decision', 'email.confirmed_decision', '2026-08-01T09:00:00.000Z'),
    ])
    const item_ = sectionItems(content, 'decisions')[0]!
    expect(item_.unit_ids).toEqual([HIST_A])
    expect(item_.unit_heads).toEqual([])
    // The statement itself is rendered from the typed value like any other unit.
    expect(item_.statement).toBe('Acme was chosen')
    expect(item_.observed_at).toBe('2026-08-01T09:00:00.000Z')
  })

  it('orders a mixed section strictly newest-first by observed_at across both kinds', () => {
    const content = renderOnly([
      historical('u1', HIST_A, 'decision', 'email.confirmed_decision', '2026-06-01T09:00:00.000Z'),
      unit({
        alias: 'u2',
        unit_id: HIST_B,
        unit_type: 'decision',
        label_key: 'chat.confirmed_decision',
        observed_at: '2026-08-01T09:00:00.000Z',
        head: {
          head_key_hash: 'cd'.repeat(32),
          head_version: 1,
          updated_at: '2026-01-01T00:00:00.000Z',
        },
      }),
    ])
    expect(sectionItems(content, 'decisions').map((item) => item.unit_ids)).toEqual([
      [HIST_B],
      [HIST_A],
    ])
  })

  it('dates a head-less unit in recent_changes by observed_at, since it has no head write', () => {
    // Inside the 30-day window: it is a recent change.
    const recent = renderOnly([
      historical('u1', HIST_A, 'decision', 'email.confirmed_decision', '2026-08-28T09:00:00.000Z'),
    ])
    expect(sectionItems(recent, 'recent_changes').map((item) => item.unit_ids)).toEqual([[HIST_A]])
    // Outside it: a decision from months ago is not a recent change merely because it was read.
    const old = renderOnly([
      historical('u1', HIST_A, 'decision', 'email.confirmed_decision', '2026-01-05T09:00:00.000Z'),
    ])
    expect(sectionItems(old, 'recent_changes')).toEqual([])
    // …and it is still on the page, in its home section.
    expect(sectionItems(old, 'decisions').map((item) => item.unit_ids)).toEqual([[HIST_A]])
  })
})

/**
 * The completeness verdict needs a denominator.
 *
 * `complete` used to mean "the accounting was told about no exclusion", which is a statement about
 * the accounting rather than about the subject: a filter one query upstream removed 193 of a
 * contact's 194 threads before any omission could be written, and the page said `complete: true`
 * over 7 units read from the one survivor (measured 2026-09-08, owner tenant). The census is
 * derived independently of the omission list, so it is the pole the verdict cannot slip past.
 */
describe('ObjectWikiRenderer participation census (issue 0952)', () => {
  function renderWith(participation: ObjectWikiInput['participation']) {
    return renderObjectWikiContent({
      input: { ...input(), omitted: [], participation },
      validation: null,
      vocabulary: contactWikiProjection,
      now: NOW,
      fingerprint: 'ff'.repeat(32),
      generation: {
        state: 'deterministic',
        reason: 'WORKLOAD_DISABLED',
        model: null,
        prompt_version: null,
      },
    })
  }

  it('cannot report a complete page over material it never looked at', () => {
    const content = renderWith({ considered: 194, covered: 1, omitted: 193 })
    // The verdict first: this is the sentence the page used to get wrong, on exactly these numbers.
    expect(content.coverage.complete).toBe(false)
    expect(content.coverage.participation).toEqual({
      considered: 194,
      covered: 1,
      omitted: 193,
    })
  })

  it('still reports complete when every thread was covered — the control case', () => {
    const content = renderWith({ considered: 12, covered: 12, omitted: 0 })
    expect(content.coverage.participation).toEqual({ considered: 12, covered: 12, omitted: 0 })
    expect(content.coverage.complete).toBe(true)
  })

  it('carries the census even on a page that is complete, so the ratio is always readable', () => {
    // `not.toBeNull()` would pass against a build that has no such field at all (`undefined`), so
    // the assertion is the value: an assertion that cannot fail is not testing anything.
    expect(renderWith({ considered: 3, covered: 3, omitted: 0 }).coverage.participation).toEqual({
      considered: 3,
      covered: 3,
      omitted: 0,
    })
  })

  it('claims no ratio for a subject that has no threads to count', () => {
    const content = renderWith(null)
    expect(content.coverage.participation).toBeNull()
    expect(content.coverage.complete).toBe(true)
  })
})

/**
 * — who the statements on a contact's page are recorded as belonging to.
 *
 * The page is assembled from every thread the contact took part in, with no author filter (owner
 * decision). Under the heading "What SARA knows about X"
 * that put three different kinds of statement on one screen, rendered identically: what the
 * producer recorded as the subject's, what it recorded as somebody else's, and what carries no
 * record at all. Measured in the owner tenant 2026-09-08: 692 of 858 statements on the main test
 * contact's page are the third kind, and 18 are the second — recorded against a participant who
 * is not the page subject, and rendered under her own headings all the same.
 *
 * Neutral placeholder identities throughout: the defect is about attribution over real
 * correspondence, so no real address or name belongs in a fixture.
 */
describe('ObjectWikiRenderer attribution census (issue 0949)', () => {
  const SUBJECT_REF = '50000000-0000-4000-8000-000000000001'
  const OTHER_REF = '50000000-0000-4000-8000-000000000009'
  const SUBJECT_ADDRESS = 'subject@example.test'
  const SUBJECT_SECOND_ADDRESS = 'subject.alias@example.test'
  const OTHER_ADDRESS = 'other-participant@example.test'

  const UNIT_1 = '10000000-0000-4000-8000-000000000101'
  const UNIT_2 = '10000000-0000-4000-8000-000000000102'
  const UNIT_3 = '10000000-0000-4000-8000-000000000103'
  const UNIT_4 = '10000000-0000-4000-8000-000000000104'

  function contactUnit(
    alias: string,
    unitId: string,
    value: string,
    about: ObjectWikiInputUnit['about_subject']
  ): ObjectWikiInputUnit {
    return unit({
      alias,
      unit_id: unitId,
      unit_type: 'fact',
      label_key: 'person.attribute',
      value_text: value,
      about_subject: about,
    })
  }

  /** A work-state unit: the compiler stores no about-subject marker for these at all. */
  function workStateUnit(alias: string, unitId: string, value: string): ObjectWikiInputUnit {
    return unit({
      alias,
      unit_id: unitId,
      unit_type: 'decision',
      label_key: 'email.confirmed_decision',
      value_text: value,
      about_subject: null,
    })
  }

  function render(
    pageUnits: readonly ObjectWikiInputUnit[],
    options: {
      readonly addresses?: readonly string[]
      readonly subject?: Partial<ObjectWikiInput['subject']>
      readonly vocabulary?: typeof contactWikiProjection
      readonly validation?: ObjectWikiValidationResult | null
    } = {}
  ) {
    const base = input()
    return renderObjectWikiContent({
      input: {
        ...base,
        subject: { ...base.subject, ...options.subject },
        units: [...pageUnits],
        omitted: [],
        ...(options.addresses ? { subject_addresses: [...options.addresses] } : {}),
      },
      validation: options.validation ?? null,
      vocabulary: options.vocabulary ?? contactWikiProjection,
      now: NOW,
      fingerprint: 'ff'.repeat(32),
      generation: { state: 'deterministic', reason: null, model: null, prompt_version: null },
    })
  }

  const sectionOf = (content: ReturnType<typeof render>, key: string) =>
    content.sections.find((section) => section.key === key)!

  it('separates what the subject is recorded as saying from what merely reached their page', () => {
    const content = render(
      [
        contactUnit('u1', UNIT_1, 'runs procurement', {
          binding: 'author',
          subject_object_ref_id: null,
          subject_name: SUBJECT_ADDRESS,
        }),
        contactUnit('u2', UNIT_2, 'is the new account manager', {
          binding: 'participant',
          subject_object_ref_id: null,
          subject_name: OTHER_ADDRESS,
        }),
        contactUnit('u3', UNIT_3, 'joined the steering group', {
          binding: 'participant',
          subject_object_ref_id: null,
          subject_name: 'A Recorded Name',
        }),
        workStateUnit('u4', UNIT_4, 'Ship the pilot before the end of the quarter'),
      ],
      { addresses: [SUBJECT_ADDRESS, SUBJECT_SECOND_ADDRESS] }
    )
    expect(content.coverage.attribution).toEqual({
      total: 4,
      subject: 1,
      other: 1,
      unresolved: 1,
      unattributed: 1,
    })
  })

  it('does not present a statement recorded against another participant as the subject own', () => {
    const content = render(
      [
        contactUnit('u1', UNIT_1, 'runs procurement', {
          binding: 'author',
          subject_object_ref_id: null,
          subject_name: SUBJECT_ADDRESS,
        }),
        contactUnit('u2', UNIT_2, 'is the new account manager', {
          binding: 'participant',
          subject_object_ref_id: null,
          subject_name: OTHER_ADDRESS,
        }),
      ],
      { addresses: [SUBJECT_ADDRESS] }
    )
    // The subject's own statement stays where it was, unlabelled: a fix that moved everything
    // would be as useless as one that moved nothing.
    expect(sectionOf(content, 'identity').items.map((item) => item.unit_ids)).toEqual([[UNIT_1]])
    expect(sectionOf(content, 'identity').items[0]?.statement).toBe('runs procurement')
    // The other participant's statement leaves the subject's headings and names whom it is about.
    expect(sectionOf(content, 'environment').items.map((item) => item.unit_ids)).toEqual([[UNIT_2]])
    expect(sectionOf(content, 'environment').items[0]?.statement).toBe(
      `${OTHER_ADDRESS}: is the new account manager`
    )
  })

  it('keeps a page whose statements really are the subject own free of any caveat', () => {
    const content = render(
      [
        contactUnit('u1', UNIT_1, 'runs procurement', {
          binding: 'author',
          subject_object_ref_id: null,
          subject_name: SUBJECT_ADDRESS,
        }),
        contactUnit('u2', UNIT_2, 'signs off the budget', {
          binding: 'author',
          subject_object_ref_id: SUBJECT_REF,
          subject_name: null,
        }),
        contactUnit('u3', UNIT_3, 'reports to the board', {
          binding: 'participant',
          subject_object_ref_id: null,
          subject_name: SUBJECT_SECOND_ADDRESS,
        }),
      ],
      { addresses: [SUBJECT_ADDRESS, SUBJECT_SECOND_ADDRESS] }
    )
    expect(content.coverage.attribution).toEqual({
      total: 3,
      subject: 3,
      other: 0,
      unresolved: 0,
      unattributed: 0,
    })
    expect(sectionOf(content, 'environment').items).toHaveLength(0)
  })

  it('reports a recorded person it cannot identify as unresolved, and leaves the statement alone', () => {
    // The page could not look up the subject's addresses at all. Deciding "not the subject" from
    // that would re-attribute on a guess, in the direction that hides the defect.
    const withoutAddresses = render([
      contactUnit('u1', UNIT_1, 'is the new account manager', {
        binding: 'participant',
        subject_object_ref_id: null,
        subject_name: OTHER_ADDRESS,
      }),
    ])
    expect(withoutAddresses.coverage.attribution).toEqual({
      total: 1,
      subject: 0,
      other: 0,
      unresolved: 1,
      unattributed: 0,
    })
    expect(sectionOf(withoutAddresses, 'environment').items).toHaveLength(0)
    // The same unit, on a page that DOES know them, is decided.
    const withAddresses = render(
      [
        contactUnit('u1', UNIT_1, 'is the new account manager', {
          binding: 'participant',
          subject_object_ref_id: null,
          subject_name: OTHER_ADDRESS,
        }),
      ],
      { addresses: [SUBJECT_ADDRESS] }
    )
    expect(withAddresses.coverage.attribution?.other).toBe(1)
    expect(sectionOf(withAddresses, 'environment').items).toHaveLength(1)
  })

  it('moves an LLM item that cites another participant statement out of the subject sections', () => {
    const validation: ObjectWikiValidationResult = {
      status: 'accepted',
      summary: null,
      items: [
        {
          section: 'identity',
          statement: 'Leads the account together with the new manager.',
          unit_ids: [UNIT_1, UNIT_2],
        },
      ],
      dropped: {},
    }
    const content = render(
      [
        contactUnit('u1', UNIT_1, 'runs procurement', {
          binding: 'author',
          subject_object_ref_id: null,
          subject_name: SUBJECT_ADDRESS,
        }),
        contactUnit('u2', UNIT_2, 'is the new account manager', {
          binding: 'participant',
          subject_object_ref_id: null,
          subject_name: OTHER_ADDRESS,
        }),
      ],
      { addresses: [SUBJECT_ADDRESS], validation }
    )
    expect(sectionOf(content, 'identity').items).toHaveLength(0)
    expect(sectionOf(content, 'environment').items.map((item) => item.unit_ids)).toEqual([
      [UNIT_1, UNIT_2],
    ])
  })

  it('asks the question only where it has an answer: a contact page, never an initiative record', () => {
    const contact = render([workStateUnit('u1', UNIT_1, 'Ship the pilot')])
    expect(contact.coverage.attribution).toEqual({
      total: 1,
      subject: 0,
      other: 0,
      unresolved: 0,
      unattributed: 1,
    })
    // An initiative page reads a canonical record, not somebody's correspondence: "who said this"
    // is not a question it can raise, and a census of all-unattributed there would be a false alarm.
    const initiative = render([workStateUnit('u1', UNIT_1, 'Ship the pilot')], {
      subject: { object_type: 'initiative', object_ref_id: OTHER_REF },
      vocabulary: initiativeWikiProjection,
    })
    expect(initiative.coverage.attribution).toBeUndefined()
  })
})

/**
 * The three caps that used to cut without saying so (an internal task sweep, item 5). Each test
 * asserts BOTH halves of the disclosure — the value really is cut, and the page says it is cut —
 * because a flag on an uncut value would be as wrong as silence on a cut one.
 */
describe('ObjectWikiRenderer complete statements and caveats', () => {
  function renderWith(overrides: Partial<ObjectWikiInput>) {
    return renderObjectWikiContent({
      input: { ...input(), ...overrides },
      validation: null,
      vocabulary: contactWikiProjection,
      now: NOW,
      fingerprint: 'ff'.repeat(32),
      generation: {
        state: 'deterministic',
        reason: 'WORKLOAD_DISABLED',
        model: null,
        prompt_version: null,
      },
    })
  }

  function onlyItem(content: ReturnType<typeof renderWith>) {
    const items = content.sections.flatMap((section) =>
      section.key === 'recent_changes' || section.key === 'sources' ? [] : section.items
    )
    expect(items).toHaveLength(1)
    return items[0]!
  }

  it('preserves every page caveat beyond the legacy threshold', () => {
    // Real codes, not filler: `WIKI_PAGE_LIMITATION_CODES` is longer than the cap, so a badly
    // covered read can genuinely produce more caveats than the page has room for.
    const codes = WIKI_PAGE_LIMITATION_CODES.slice(0, OBJECT_WIKI_MAX_PAGE_LIMITATIONS + 8)
    expect(codes.length).toBeGreaterThan(OBJECT_WIKI_MAX_PAGE_LIMITATIONS)

    const content = renderWith({ context_limitations: [...codes] })

    expect(content.limitations).toEqual([...codes])
    expect(content.limitations_truncated).toBeUndefined()
  })

  it('leaves the flag off a page whose caveats all fit — the control case', () => {
    const codes = WIKI_PAGE_LIMITATION_CODES.slice(0, OBJECT_WIKI_MAX_PAGE_LIMITATIONS)
    const content = renderWith({ context_limitations: [...codes] })

    expect(content.limitations).toHaveLength(OBJECT_WIKI_MAX_PAGE_LIMITATIONS)
    expect(content.limitations_truncated).toBeUndefined()
    expect('limitations_truncated' in content).toBe(false)
  })

  it('preserves every item caveat beyond the legacy threshold', () => {
    const assessmentLimitations = Array.from(
      { length: OBJECT_WIKI_MAX_ITEM_LIMITATIONS + 4 },
      (_, index) => `LIMITATION_${String(index).padStart(2, '0')}`
    )
    const content = renderWith({
      units: [
        unit({ alias: 'u1', unit_id: UNIT_A, assessment_limitations: assessmentLimitations }),
      ],
    })
    const item = onlyItem(content)

    expect(item.limitations).toEqual(assessmentLimitations)
    expect(item.limitations_truncated).toBeUndefined()
  })

  it('leaves the flag off an item whose caveats all fit — the control case', () => {
    const assessmentLimitations = Array.from(
      { length: OBJECT_WIKI_MAX_ITEM_LIMITATIONS },
      (_, index) => `LIMITATION_${String(index).padStart(2, '0')}`
    )
    const content = renderWith({
      units: [
        unit({ alias: 'u1', unit_id: UNIT_A, assessment_limitations: assessmentLimitations }),
      ],
    })
    const item = onlyItem(content)

    expect(item.limitations).toHaveLength(OBJECT_WIKI_MAX_ITEM_LIMITATIONS)
    expect(item.limitations_truncated).toBeUndefined()
    expect('limitations_truncated' in item).toBe(false)
  })

  it('preserves the complete deterministic statement beyond 400 characters', () => {
    // The reachable half of the statement cap: the validator drops an over-long LLM item
    // (`statement_too_long`), but a deterministic statement is the unit's own `value_text` and
    // passes no such gate, so this is the case a reader could not tell from a fact that just ends.
    const valueText = `${'Rahmenvertrag über Beschaffung, '.repeat(20)}Ende.`
    expect(valueText.length).toBeGreaterThan(OBJECT_WIKI_MAX_STATEMENT_CHARS)

    const content = renderWith({
      units: [unit({ alias: 'u1', unit_id: UNIT_A, value_text: valueText })],
    })
    const item = onlyItem(content)

    expect(item.statement).toContain(valueText)
    expect(item.statement.endsWith('Ende.')).toBe(true)
    expect(item.statement_truncated).toBeUndefined()
  })

  it('leaves the flag off a statement that fits whole — the control case', () => {
    const content = renderWith({
      units: [unit({ alias: 'u1', unit_id: UNIT_A, value_text: 'Head of Procurement' })],
    })
    const item = onlyItem(content)

    expect(item.statement.length).toBeLessThan(OBJECT_WIKI_MAX_STATEMENT_CHARS)
    expect(item.statement_truncated).toBeUndefined()
    expect('statement_truncated' in item).toBe(false)
  })

  it('carries no truncation flag anywhere on the ordinary page', () => {
    expect(JSON.stringify(render(null))).not.toContain('_truncated')
  })
})

it('retains the complete JSON for an unsupported typed-value rendering fallback', () => {
  const value = { unsupported_type: 'x', detail: 'Full 🧠 source content. '.repeat(100) }
  expect(JSON.parse(typedValueToText(value, 'en'))).toEqual(value)
})

it('renders a SARA working note as its complete advisory note text', () => {
  expect(typedValueToText({
    type: 'structured',
    schema_id: 'working_note.v1',
    fields: {
      note: 'Read the binding brief before editing.',
      reason: 'It prevents scope drift.',
      judgment: 'working_method_only',
    },
  }, 'en')).toBe('Read the binding brief before editing.')
})

describe('equivalent assertion groups', () => {
  function groupedInput(): ObjectWikiInput {
    const a = unit({
      alias: 'u1',
      unit_id: UNIT_A,
      label_key: 'person.attribute',
      value_text: 'Head of Procurement',
      citations: [chatCitation],
    })
    const b = unit({
      alias: 'u2',
      unit_id: UNIT_B,
      label_key: 'person.attribute',
      value_text: 'Head of Procurement',
      citations: [mailCitation],
      head: { head_key_hash: 'cd'.repeat(32), head_version: 4, updated_at: NOW.toISOString() },
    })
    return { ...input(), units: [a, b], unit_groups: [[UNIT_A, UNIT_B]], omitted: [] }
  }

  it.each([false, true])(
    'renders one group with every original and source (generated=%s)',
    (generated) => {
      const grouped = groupedInput()
      const validation = generated
        ? validateObjectWikiGeneration(
            {
              schema: 'sara.object-wiki-generation.v1',
              summary: { statement: '', unit_ids: [] },
              items: [{ section: 'identity', statement: 'Head of Procurement', unit_ids: ['u1'] }],
            },
            grouped
          )
        : null
      const content = renderObjectWikiContent({
        input: grouped,
        validation,
        vocabulary: contactWikiProjection,
        now: NOW,
        fingerprint: 'ff'.repeat(32),
        generation: {
          state: generated ? 'current' : 'deterministic',
          reason: null,
          model: null,
          prompt_version: null,
        },
      })
      const home = content.sections.find((section) => section.key === 'identity')!.items
      expect(home).toHaveLength(1)
      expect(home[0]!.unit_ids).toEqual([UNIT_A, UNIT_B])
      expect(home[0]!.original_statements).toHaveLength(2)
      expect(home[0]!.unit_heads.map((head) => head.head_version)).toEqual([1, 4])
      expect(home[0]!.sources.map((source) => source.source_ref).sort()).toEqual(
        [chatCitation.source_ref, mailCitation.source_ref].sort()
      )
      expect(home[0]!.rendering).toBe(generated ? 'llm' : 'deterministic')
      expect(content.coverage.unit_count).toBe(2)
    }
  )

  it('uses one writer slot for equivalent members while retaining independent assertions', () => {
    const grouped = groupedInput()
    const separate = unit({
      alias: 'u3',
      unit_id: UNIT_C,
      label_key: 'person.attribute',
      value_text: 'Independent fact',
    })
    expect(
      narratedUnits([...grouped.units, separate], grouped.unit_groups).map((u) => u.unit_id)
    ).toEqual([UNIT_A, UNIT_C])
    const prompt = JSON.parse(buildObjectWikiPrompt(grouped, contactWikiProjection, NOW).user)
    expect(prompt.units).toHaveLength(1)
  })

  it('checks correction restrictions on every member before accepting a paraphrase', () => {
    const grouped = groupedInput()
    const restricted = {
      ...grouped,
      units: grouped.units.map((unit) =>
        unit.unit_id === UNIT_B ? { ...unit, assessment_limitations: ['OWNER_CORRECTION'] } : unit
      ),
    }
    const content = renderObjectWikiContent({
      input: restricted,
      validation: {
        status: 'accepted',
        summary: null,
        dropped: {},
        items: [{ section: 'identity', statement: 'Paraphrased role', unit_ids: [UNIT_A] }],
      },
      vocabulary: contactWikiProjection,
      now: NOW,
      fingerprint: 'ff'.repeat(32),
      generation: { state: 'current', reason: null, model: null, prompt_version: null },
    })
    const home = content.sections.find((section) => section.key === 'identity')!.items
    expect(home).toHaveLength(1)
    expect(home[0]!.rendering).toBe('deterministic')
    expect(home[0]!.unit_ids).toEqual([UNIT_A, UNIT_B])
    expect(home[0]!.statement).not.toContain('Paraphrased')
  })
})
