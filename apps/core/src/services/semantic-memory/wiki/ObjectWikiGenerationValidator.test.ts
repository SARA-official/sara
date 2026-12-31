import { describe, expect, it, vi } from 'vitest'

import { isGrounded, validateObjectWikiGeneration } from './ObjectWikiGenerationValidator'
import type { ObjectWikiInput, ObjectWikiInputUnit } from './ObjectWikiProjectionContracts'
import { ObjectWikiProjectionGenerator } from './ObjectWikiProjectionGenerator'
import { contactWikiProjection } from './ContactWikiProjection'

const UNIT_A = '10000000-0000-4000-8000-00000000000a'
const UNIT_B = '10000000-0000-4000-8000-00000000000b'

function unit(overrides: Partial<ObjectWikiInputUnit> & { alias: string }): ObjectWikiInputUnit {
  const valueText = overrides.value_text ?? 'value'
  const citations = overrides.citations ?? [
    {
      source_ref: 'chat_thread:20000000-0000-4000-8000-000000000001',
      object_type: 'chat_thread',
      label: 'Chat · Nora Sonntag follow-up · 29 Jul 2026 16:00',
      observed_at: '2026-07-29T14:00:00.000Z',
      href: null,
    },
  ]
  return {
    unit_id: UNIT_A,
    unit_type: 'decision',
    label_key: 'chat.confirmed_decision',
    value_text: valueText,
    qualifiers_text: '',
    about_subject: null,
    observed_at: '2026-07-29T14:00:00.000Z',
    valid_from: null,
    valid_until: null,
    support_state: 'supported',
    confirmation_state: 'system_confirmed',
    assessment_id: '30000000-0000-4000-8000-000000000001',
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
    citations,
    grounding_text: [
      valueText,
      overrides.qualifiers_text ?? '',
      overrides.label_key ?? 'chat.confirmed_decision',
      'Nora Sonntag',
      ...citations.map((citation) => citation.label),
    ].join('\n'),
    ...overrides,
  }
}

const units: ObjectWikiInputUnit[] = [
  unit({
    alias: 'u1',
    unit_id: UNIT_A,
    unit_type: 'decision',
    value_text: 'Go with vendor Acme at 1.500 EUR per month',
  }),
  unit({
    alias: 'u2',
    unit_id: UNIT_B,
    unit_type: 'commitment',
    label_key: 'chat.commitment',
    value_text: 'Send the offer to m.mueller@example.com by 2026-08-03',
    assessment_id: '30000000-0000-4000-8000-000000000002',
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
    omitted: [],
    context_limitations: [],
    participation: null,
    unit_set_hash: 'cd'.repeat(32),
    assessment_ids: units.map((entry) => entry.assessment_id).sort(),
    heads: units.flatMap((entry) =>
      entry.head ? [[entry.head.head_key_hash, entry.head.head_version] as const] : []
    ),
    contradiction_groups: [],
  }
}

function output(items: unknown[], summary: unknown = { statement: '', unit_ids: [] }) {
  return { schema: 'sara.object-wiki-generation.v1', summary, items }
}

describe('ObjectWikiGenerationValidator', () => {
  it('repairs a 61-group response once with exact feedback and the unchanged complete input', async () => {
    const candidates = Array.from({ length: 61 }, (_, index) => unit({
      alias: `g${index}`, unit_id: `10000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`,
      value_text: 'Eine belegte Entscheidung.',
    }))
    const candidateInput = { ...input(), units: candidates }
    const items = candidates.map(entry => ({ section: 'decisions',
      statement: entry.value_text, unit_ids: [entry.alias] }))
    const invalid = output(items)
    const feedback = validateObjectWikiGeneration(invalid, candidateInput)
    expect(feedback.status).toBe('rejected')
    if (feedback.status !== 'rejected') throw new Error('Expected validator rejection')
    const complete = vi.fn()
      .mockResolvedValueOnce({ status: 'ok', provider: 'deepseek', model: 'deepseek-flash',
        content: JSON.stringify(invalid) })
      .mockResolvedValueOnce({ status: 'ok', provider: 'deepseek', model: 'deepseek-flash',
        content: JSON.stringify(output(items.slice(0, 60))) })
    const result = await new ObjectWikiProjectionGenerator({ complete }).generate(
      candidateInput, contactWikiProjection, { tenantId: 'tenant', userId: 'owner' })
    expect(complete).toHaveBeenCalledTimes(2)
    expect(complete.mock.calls[1]![0].system).toContain(JSON.stringify({
      reason: feedback.reason, detail: feedback.detail }))
    expect(complete.mock.calls[1]![0].user).toBe(complete.mock.calls[0]![0].user)
    expect(JSON.parse(complete.mock.calls[1]![0].user).units).toHaveLength(61)
    expect(result.status === 'ok' && validateObjectWikiGeneration(result.raw, candidateInput).status)
      .toBe('accepted')
  })

  it('stops after one unsuccessful repair while the validator still rejects the result', async () => {
    const complete = vi.fn().mockResolvedValue({ status: 'ok', provider: 'deepseek',
      model: 'deepseek-flash', content: JSON.stringify({ invalid: true }) })
    const result = await new ObjectWikiProjectionGenerator({ complete }).generate(
      input(), contactWikiProjection, { tenantId: 'tenant', userId: 'owner' })
    expect(complete).toHaveBeenCalledTimes(2)
    expect(result.status === 'ok' && validateObjectWikiGeneration(result.raw, input()).status)
      .toBe('rejected')
  })

  it('bounds detailed items to sixty equivalent groups while preserving full summary scope', () => {
    const representatives = Array.from({ length: 61 }, (_, index) => unit({
      alias: `g${index}`, unit_id: `10000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`,
      value_text: 'Eine belegte Entscheidung.',
    }))
    const equivalents = representatives.map((entry, index) => unit({ ...entry,
      alias: `e${index}`, unit_id: `10000000-0000-4000-8000-${String(index + 200).padStart(12, '0')}`,
    }))
    const candidateInput = { ...input(), units: [...representatives, ...equivalents],
      unit_groups: representatives.map((entry, index) => [entry.unit_id, equivalents[index]!.unit_id]),
    }
    // Sixty detailed-item groups: 120 members. The summary can also cite a later group.
    const items = representatives.slice(0, 60).map(entry => ({ section: 'decisions',
      statement: entry.value_text, unit_ids: [entry.alias],
    }))
    const summary = { statement: 'Eine belegte Entscheidung.', unit_ids: ['e0', 'g60'] }
    const accepted = validateObjectWikiGeneration(output(items, summary), candidateInput)
    expect(accepted.status).toBe('accepted')
    expect(accepted.items).toHaveLength(60)
    expect(new Set(accepted.items.flatMap(item => item.unit_ids)).size).toBe(120)
    expect(accepted.summary?.unit_ids).toEqual([
      representatives[0]!.unit_id, equivalents[0]!.unit_id,
      representatives[60]!.unit_id, equivalents[60]!.unit_id,
    ].sort())
    const overflow = output([...items, { section: 'decisions',
      statement: 'Eine belegte Entscheidung.', unit_ids: ['e60'] }], summary)
    const rejected = validateObjectWikiGeneration(overflow, candidateInput)
    expect(rejected).toMatchObject({ status: 'rejected', reason: 'NARRATIVE_GROUP_BUDGET_EXCEEDED',
      items: [], summary: null })
    expect(rejected.status === 'rejected' && rejected.detail).toContain('61 distinct assertion groups')
    // The contact budget does not change validation for other object families.
    expect(validateObjectWikiGeneration(overflow, { ...candidateInput,
      subject: { ...candidateInput.subject, object_type: 'initiative' },
      family_schema: 'object_wiki.initiative.v1',
    }).status).toBe('accepted')
  })

  it('rejects another person as summary support while retaining that cited statement', () => {
    const foreignUnit = unit({
      alias: 'u3',
      unit_id: '10000000-0000-4000-8000-000000000003',
      label_key: 'person.attribute',
      unit_type: 'fact',
      value_text: 'Fabian ist Geschäftsführer.',
      about_subject: {
        binding: 'author',
        subject_name: 'Fabian',
        subject_object_ref_id: '50000000-0000-4000-8000-000000000009',
      },
    })
    const result = validateObjectWikiGeneration(output([
      { section: 'identity', statement: 'Fabian ist Geschäftsführer.', unit_ids: ['u3'] },
    ], { statement: 'Nora ist Geschäftsführerin.', unit_ids: ['u3'] }), {
      ...input(), units: [...units, foreignUnit],
    })
    expect(result.status).toBe('accepted')
    expect(result.summary).toBeNull()
    expect(result.dropped).toEqual({ summary_other_subject: 1 })
    expect(result.items).toHaveLength(1)
    // The renderer keeps this item in environment, so evidence is not lost with the overview.
    expect(result.items[0]?.unit_ids).toEqual([foreignUnit.unit_id])
  })

  it('keeps a contact overview supported by the contact own statement', () => {
    const ownUnit = unit({ alias: 'u1', label_key: 'person.attribute',
      value_text: 'Nora betreibt ein Lektorat.',
      about_subject: { binding: 'participant', subject_name: 'Nora Sonntag',
        subject_object_ref_id: input().subject.object_ref_id },
    })
    const result = validateObjectWikiGeneration(output([], {
      statement: 'Nora betreibt ein Lektorat. Offene Aufgaben sind nicht belegt.', unit_ids: ['u1'],
    }), { ...input(), units: [ownUnit] })
    expect(result.summary?.unit_ids).toEqual([ownUnit.unit_id])
    expect(result.dropped).toEqual({})
  })

  it('rejects an item citing no unit and one citing a foreign unit id', () => {
    const result = validateObjectWikiGeneration(
      output([
        { section: 'decisions', statement: 'Acme was chosen.', unit_ids: [] },
        { section: 'decisions', statement: 'Acme was chosen.', unit_ids: ['u9'] },
        { section: 'decisions', statement: 'Acme was chosen.', unit_ids: [UNIT_A] },
      ]),
      input()
    )
    expect(result.status).toBe('accepted')
    expect(result.items).toEqual([])
    expect(result.dropped).toEqual({ uncited: 1, foreign_unit: 2 })
  })

  it('accepts a grounded item and resolves aliases to real unit ids', () => {
    const result = validateObjectWikiGeneration(
      output([
        {
          section: 'decisions',
          statement: 'Nora decided on vendor Acme at 1,500 EUR per month.',
          unit_ids: ['u1'],
        },
      ]),
      input()
    )
    expect(result.status).toBe('accepted')
    expect(result.items).toEqual([
      {
        section: 'decisions',
        statement: 'Nora decided on vendor Acme at 1,500 EUR per month.',
        unit_ids: [UNIT_A],
      },
    ])
    expect(result.dropped).toEqual({})
  })

  it('drops an ungrounded number and an ungrounded e-mail address', () => {
    const result = validateObjectWikiGeneration(
      output([
        { section: 'decisions', statement: 'Acme costs 2.000 EUR per month.', unit_ids: ['u1'] },
        {
          section: 'commitments',
          statement: 'Send the offer to other@example.com.',
          unit_ids: ['u2'],
        },
        { section: 'commitments', statement: 'Send the offer by 03.08.2026.', unit_ids: ['u2'] },
      ]),
      input()
    )
    expect(result.status).toBe('accepted')
    expect(result.dropped).toEqual({ ungrounded_token: 2 })
    expect(result.items.map((item) => item.statement)).toEqual(['Send the offer by 03.08.2026.'])
  })

  it('re-files an item the model put in the wrong section instead of dropping it (issue 0855)', () => {
    // Renderer v6: the cited unit has one declared home, so the server assigns it and the model's
    // prose survives. Dropping it discarded writing over a filing disagreement the server can
    // settle — measured live as `llm_dropped={"section_mismatch":9}` on the owner's page.
    const result = validateObjectWikiGeneration(
      output([{ section: 'risks', statement: 'Acme was chosen.', unit_ids: ['u1'] }]),
      input()
    )
    expect(result.items.map((item) => item.section)).toEqual(['decisions'])
    expect(result.items.map((item) => item.statement)).toEqual(['Acme was chosen.'])
    expect(result.dropped).toEqual({})
  })

  it("still drops a merged item whose units have several homes and none is the model's", () => {
    const merged: ObjectWikiInput = {
      ...input(),
      units: [
        ...units,
        unit({
          alias: 'u3',
          unit_id: '10000000-0000-4000-8000-00000000000c',
          unit_type: 'fact',
          label_key: 'person.attribute',
          value_text: 'Her cat is called Minka',
          assessment_id: '30000000-0000-4000-8000-000000000003',
        }),
      ],
    }
    // u1 -> decisions, u3 -> identity: two homes, so there is no single right answer and the
    // model's own choice has to be one of them.
    const result = validateObjectWikiGeneration(
      output([{ section: 'risks', statement: 'Acme was chosen.', unit_ids: ['u1', 'u3'] }]),
      merged
    )
    expect(result.items).toEqual([])
    expect(result.dropped).toEqual({ section_mismatch: 1 })
  })

  it('maps a person.* unit to identity: accepted there, a mismatch elsewhere (issue 0842)', () => {
    const withContact: ObjectWikiInput = {
      ...input(),
      units: [
        ...units,
        unit({
          alias: 'u3',
          unit_id: '10000000-0000-4000-8000-00000000000c',
          unit_type: 'fact',
          label_key: 'person.attribute',
          value_text: 'Her cat is called Minka',
          assessment_id: '30000000-0000-4000-8000-000000000003',
        }),
      ],
    }
    const accepted = validateObjectWikiGeneration(
      output([{ section: 'identity', statement: 'Her cat is called Minka.', unit_ids: ['u3'] }]),
      withContact
    )
    expect(accepted.items.map((item) => item.section)).toEqual(['identity'])
    // The same unit offered as `current` is re-filed to identity, its declared home (issue 0855):
    // the model's section is a proposal, the label's home is the answer.
    const refiled = validateObjectWikiGeneration(
      output([{ section: 'current', statement: 'Her cat is called Minka.', unit_ids: ['u3'] }]),
      withContact
    )
    expect(refiled.items.map((item) => item.section)).toEqual(['identity'])
    expect(refiled.dropped).toEqual({})
  })

  it('rejects the whole output on an unknown field or an invalid section', () => {
    const unknownField = validateObjectWikiGeneration({ ...output([]), confidence: 0.9 }, input())
    expect(unknownField.status).toBe('rejected')
    const badSection = validateObjectWikiGeneration(
      output([{ section: 'sources', statement: 'x', unit_ids: ['u1'] }]),
      input()
    )
    expect(badSection.status).toBe('rejected')
    expect(badSection.items).toEqual([])
  })

  it('drops an ungrounded summary without dropping grounded items', () => {
    const result = validateObjectWikiGeneration(
      output([{ section: 'decisions', statement: 'Acme was chosen.', unit_ids: ['u1'] }], {
        statement: 'Nora runs a 12 person team.',
        unit_ids: ['u1'],
      }),
      input()
    )
    expect(result.status).toBe('accepted')
    expect(result.summary).toBeNull()
    expect(result.items).toHaveLength(1)
    expect(result.dropped).toEqual({ summary_ungrounded_token: 1 })
  })

  it('enforces the statement bound and the item budget per item', () => {
    const long = 'x'.repeat(401)
    const result = validateObjectWikiGeneration(
      output([{ section: 'decisions', statement: long, unit_ids: ['u1'] }]),
      input()
    )
    expect(result.dropped).toEqual({ statement_too_long: 1 })
  })

  it('grounds digit runs against the cited units, normalising separators', () => {
    const [decision] = units
    expect(isGrounded('1500 EUR', [decision!], 'nora sonntag')).toBe(true)
    expect(isGrounded('1 500 EUR', [decision!], 'nora sonntag')).toBe(true)
    expect(isGrounded('29 Jul 2026 at 16:00', [decision!], 'nora sonntag')).toBe(true)
    expect(isGrounded('42 people', [decision!], 'nora sonntag')).toBe(false)
  })
})
