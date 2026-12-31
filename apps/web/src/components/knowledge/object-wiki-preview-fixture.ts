/**
 * Sample object wiki pages for the design-system catalogue and the Playwright fixture.
 *
 * It lives outside `__tests__` on purpose: the catalogue route at /design-system/object-wiki is
 * ordinary app code and must typecheck with `typecheck:src`, and the Playwright harness imports the
 * same builder so the catalogue and the responsive fixture never drift apart.
 */

import {
  OBJECT_WIKI_PAGE_SCHEMA,
  WIKI_SECTION_KEYS,
  type ObjectWikiPage,
  type WikiItem,
  type WikiSectionKey,
} from '@sara/contracts'

function id(suffix: number): string {
  return `10000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`
}

function itemKey(suffix: number): string {
  return `wi_${String(suffix).padStart(24, '0')}`
}

function headHash(suffix: number): string {
  return String(suffix).padStart(64, 'a')
}

export function objectWikiItemFixture(overrides: Partial<WikiItem> = {}): WikiItem {
  const unitId = overrides.unit_ids?.[0] ?? id(1)
  return {
    item_key: itemKey(1),
    section: 'current',
    statement: 'Nora runs procurement at Northstar and signs off anything above 25,000 euro.',
    rendering: 'llm',
    unit_ids: [unitId],
    unit_heads: [{ unit_id: unitId, head_key_hash: headHash(1), head_version: 3 }],
    support_state: 'supported',
    confirmation_state: 'unreviewed',
    contested: false,
    observed_at: '2026-07-29T14:00:00.000Z',
    valid_from: '2026-07-29T14:00:00.000Z',
    valid_until: null,
    limitations: [],
    sources: [
      {
        source_ref: `chat_thread:${id(21)}`,
        object_type: 'chat_thread',
        label: 'Chat · Nora Sonntag follow-up · 29 Jul 2026 16:00',
        observed_at: '2026-07-29T14:00:00.000Z',
        href: `/chat/${id(21)}`,
      },
    ],
    last_revision_id: null,
    ...overrides,
  }
}

function sectionsFrom(items: WikiItem[]): ObjectWikiPage['sections'] {
  return WIKI_SECTION_KEYS.map((key: WikiSectionKey) => ({
    key,
    items: items.filter((item) => item.section === key),
  }))
}

export function objectWikiPageFixture(overrides: Partial<ObjectWikiPage> = {}): ObjectWikiPage {
  const items: WikiItem[] = [
    objectWikiItemFixture(),
    objectWikiItemFixture({
      item_key: itemKey(2),
      section: 'decisions',
      statement: 'You chose the annual plan over the monthly one to keep the discount.',
      support_state: 'partially_supported',
      confirmation_state: 'user_confirmed',
      unit_ids: [id(2), id(3)],
      unit_heads: [
        { unit_id: id(2), head_key_hash: headHash(2), head_version: 1 },
        { unit_id: id(3), head_key_hash: headHash(3), head_version: 2 },
      ],
      observed_at: '2026-08-03T09:30:00.000Z',
      valid_from: '2026-08-03T09:30:00.000Z',
      sources: [
        {
          source_ref: `email_message:${id(22)}`,
          object_type: 'email_message',
          label: 'Email · Re: Angebot · m.mueller@northstar.example · 3 Aug 2026',
          observed_at: '2026-08-03T09:30:00.000Z',
          href: null,
        },
      ],
    }),
    objectWikiItemFixture({
      item_key: itemKey(3),
      section: 'commitments',
      statement:
        'Northstar expects the migration plan by 15 September, and a second reading of the same thread puts it at 30 September.',
      support_state: 'contradicted',
      confirmation_state: 'review_required',
      contested: true,
      unit_ids: [id(4), id(5)],
      unit_heads: [
        { unit_id: id(4), head_key_hash: headHash(4), head_version: 5 },
        { unit_id: id(5), head_key_hash: headHash(5), head_version: 5 },
      ],
      observed_at: '2026-08-12T11:15:00.000Z',
      valid_until: '2026-09-30T00:00:00.000Z',
      limitations: ['CONTRADICTION_UNRESOLVED'],
      sources: [
        {
          source_ref: `chat_thread:${id(23)}`,
          object_type: 'chat_thread',
          label: 'Chat · Migration timing · 12 Aug 2026 13:15',
          observed_at: '2026-08-12T11:15:00.000Z',
          href: `/chat/${id(23)}`,
        },
      ],
    }),
    objectWikiItemFixture({
      item_key: itemKey(4),
      section: 'risks',
      statement: 'Budget sign-off sits with a person who is on leave until 8 September.',
      rendering: 'deterministic',
      support_state: 'unknown',
      unit_ids: [id(6)],
      unit_heads: [{ unit_id: id(6), head_key_hash: headHash(6), head_version: 1 }],
      observed_at: null,
      valid_from: null,
      sources: [],
    }),
  ]

  return {
    schema: OBJECT_WIKI_PAGE_SCHEMA,
    subject: {
      object_type: 'contact',
      object_id: id(11),
      object_ref_id: id(12),
      display_name: 'Nora Sonntag',
    },
    language: 'en',
    projection: { projection_id: id(13), head_version: 7, unit_set_hash: headHash(9) },
    summary: {
      statement:
        'Nora owns procurement at Northstar. The annual plan is decided, the migration date is not: two readings of the same thread disagree.',
      unit_ids: [id(1), id(2)],
    },
    sections: sectionsFrom(items),
    coverage: {
      unit_count: 12,
      source_count: 3,
      contested_count: 1,
      omitted: [{ reason: 'policy_filtered', count: 2 }],
      // Every statement recorded as the subject's own: the page that must NOT carry a caveat
      //.
      attribution: { total: 12, subject: 12, other: 0, unresolved: 0, unattributed: 0 },
      complete: false,
    },
    generation: {
      state: 'current',
      in_progress: false,
      reason: null,
      generated_at: new Date(Date.now() - 6 * 60 * 1000).toISOString(),
      fingerprint: headHash(7),
      prompt_version: 'object-wiki.v1',
      renderer_version: '1.0.0',
      model: { provider: 'deepseek', name: 'deepseek-v4-flash' },
      llm_items_accepted: 3,
      llm_items_dropped: { ungrounded_token: 1 },
      deterministic_items: 1,
      regeneration: {
        status: 'none',
        units_newer_than_page: 0,
        queued_at: null,
        started_at: null,
        last_error_at: null,
        last_error_reason: null,
      },
    },
    actions: { enabled: true, reason: null },
    limitations: [],
    ...overrides,
  }
}

/** Every unit rendered verbatim because the assistant workload is off: complete, not summarised. */
export function objectWikiDeterministicPageFixture(): ObjectWikiPage {
  const page = objectWikiPageFixture()
  return {
    ...page,
    summary: null,
    // Spread the section rather than rebuilding it from `key` and `items` (the
    // same correction `ObjectWikiProjectionService.withRevisionIds` needed): since renderer v6 a
    // section can carry `more`, the paged rest of a bounded view, and a rebuild drops it. A
    // fixture that quietly loses the disclosure cannot show the catalogue what the page discloses.
    sections: page.sections.map((section) => ({
      ...section,
      items: section.items.map((item) => ({ ...item, rendering: 'deterministic' as const })),
    })),
    generation: {
      ...page.generation,
      state: 'deterministic',
      reason: 'WORKLOAD_DISABLED',
      model: null,
      llm_items_accepted: 0,
      llm_items_dropped: {},
      deterministic_items: 4,
    },
  }
}

/**
 * The projection is behind its units and NOBODY is rewriting it: the last background job failed.
 * A page in this state must say so rather than sit there looking merely old (owner: rather too much
 * in the UI than any black box).
 */
export function objectWikiStalePageFixture(): ObjectWikiPage {
  const page = objectWikiPageFixture()
  return {
    ...page,
    generation: {
      ...page.generation,
      state: 'stale',
      in_progress: false,
      reason: 'UNITS_CHANGED',
      regeneration: {
        status: 'failed',
        units_newer_than_page: 4,
        queued_at: new Date(Date.now() - 9 * 60 * 1000).toISOString(),
        started_at: null,
        last_error_at: new Date(Date.now() - 4 * 60 * 1000).toISOString(),
        last_error_reason: 'MODEL_FAILED: the page writer returned no content',
      },
    },
    actions: { enabled: false, reason: 'PAGE_STALE' },
  }
}

/** The previous rendering, served instantly while the background job rewrites it. */
export function objectWikiRegeneratingPageFixture(): ObjectWikiPage {
  const page = objectWikiPageFixture()
  return {
    ...page,
    generation: {
      ...page.generation,
      state: 'regenerating',
      in_progress: true,
      reason: 'UNITS_CHANGED',
      regeneration: {
        status: 'running',
        units_newer_than_page: 12,
        queued_at: new Date(Date.now() - 3 * 60 * 1000).toISOString(),
        started_at: new Date(Date.now() - 90 * 1000).toISOString(),
        last_error_at: null,
        last_error_reason: null,
      },
    },
    actions: { enabled: false, reason: 'PAGE_REGENERATING' },
  }
}

/** The route served the page but item actions are switched off, and it says why. */
export function objectWikiActionsDisabledPageFixture(): ObjectWikiPage {
  return {
    ...objectWikiPageFixture(),
    actions: { enabled: false, reason: 'ROLLOUT_DECISION_MISSING' },
  }
}

/** Nothing has reached the page yet: all ten sections present, all empty. */
export function objectWikiEmptyPageFixture(): ObjectWikiPage {
  const page = objectWikiPageFixture()
  return {
    ...page,
    summary: null,
    sections: WIKI_SECTION_KEYS.map((key) => ({ key, items: [] })),
    coverage: {
      unit_count: 0,
      source_count: 0,
      contested_count: 0,
      omitted: [],
      complete: true,
    },
    generation: {
      ...page.generation,
      llm_items_accepted: 0,
      deterministic_items: 0,
      llm_items_dropped: {},
    },
  }
}

/**
 * A page that CUT something and says so: a bounded view with a paged rest, omissions named by id,
 * and a summary that does not speak for every unit it renders (ledger issues 0855, 0872).
 *
 * The catalogue needs this state on its own, because it is the one the panel used to drop: the
 * payload carried `sections[].more`, `WikiOmission.unit_ids` and `coverage.narrative_excluded`, and
 * the surface rendered none of them. A fixture without it cannot show that the disclosure arrived.
 */
export function objectWikiDisclosingPageFixture(): ObjectWikiPage {
  const page = objectWikiPageFixture()
  return {
    ...page,
    sections: page.sections.map((section) =>
      section.key === 'recent_changes'
        ? {
            ...section,
            // Units 2 and 6 render elsewhere on this page, so the continuation names their
            // statements; unit 99 is not on the page, so it can only be named by its id.
            more: { count: 3, unit_ids: [id(2), id(6), id(99)] },
          }
        : section
    ),
    coverage: {
      ...page.coverage,
      omitted: [
        {
          reason: 'unit_budget_exceeded',
          count: 2,
          unit_ids: [id(31), id(32)],
        },
        {
          // The reason a producer actually emits (`ObjectWikiInputAssembler.ts:371`), not a
          // plausible invention: this fixture used to name a near-miss variant of it that no code
          // path in the repository has ever written, so the preview showed an omission class that
          // cannot occur. `wikiOmission` takes `WikiOmissionReason` now, so the producer side of
          // that mistake is a type error; this is the reader side of it.
          reason: 'participant_thread_unreadable',
          count: 4,
          unit_ids: [id(33)],
          unit_ids_truncated: true,
          thread_ids: [`chat_thread:${id(41)}`],
        },
      ],
      narrative_excluded: { count: 2, unit_ids: [id(4), id(6)] },
      // The live shape: most of what reaches a contact's page carries no
      // record of who said it, and a couple of statements were recorded against somebody else.
      attribution: { total: 12, subject: 3, other: 2, unresolved: 1, unattributed: 6 },
      complete: false,
    },
  }
}
