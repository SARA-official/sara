/**
 * Performance budgets for the contacts reads (W09-A1, C072).
 *
 * Two numbers per read, and they come from two different places on purpose.
 *
 * `statements` is the number of SQL round trips one request costs. Every value here was produced
 * by running the real reader against a recording Kysely and counting with
 * `measureDbStatements` — never estimated. `read-statement-budgets.spec.ts` re-measures each one
 * on every test run and fails when a read exceeds its number, so an N+1 arrives as a failing
 * count instead of as latency somebody notices in production months later. The same spec proves
 * the count does not grow with the page size, which is the property the plan actually asks for
 * ("Für Listengröße 50/100 bleibt die Zahl der SQL-Abfragen konstant (Ziel höchstens 8), nicht
 * linear pro Kontakt", `20-backend/16-workers-performance.md`).
 *
 * `p95Ms` is a latency budget and is NOT measured here: a statement count is deterministic, a
 * latency is not, and a unit test on a fake driver cannot produce one. It is the plan's own
 * target for the reference load of 10,000 contacts and 1,000,000 messages (warm list p95 ≤ 500 ms,
 * detail and overview p95 ≤ 1000 ms; same file). `contacts-perf-rig.ts` measures against it on an
 * isolated Schema V1 database and reports pass/fail per read.
 *
 * Changing a number here is a decision, not a fix. Raising `statements` means a read now costs
 * more round trips than it did — say why in the commit. The plan is explicit that assertions must
 * not be quietly relaxed when a measurement disappoints.
 */

export type ContactReadGroup =
  | 'list'
  | 'detail'
  | 'communication'
  | 'activity'
  | 'relations'
  | 'review'

export interface ContactReadBudget {
  /** Stable key, used by the spec, the rig and the JSON report. */
  readonly id: string
  /** The HTTP surface this read serves, for the rig's report and for docs. */
  readonly endpoint: string
  readonly group: ContactReadGroup
  /**
   * Maximum SQL statements for one request under `scenario`. Measured, not estimated: see the
   * module comment and `read-statement-budgets.spec.ts`, which re-derives it on every run.
   */
  readonly statements: number
  /** The fixture the count was measured under — the count is only meaningful with it. */
  readonly scenario: string
  /**
   * Additional statements per extra source/filter element, where a read is not flat. `0` means the
   * cost does not grow with the data. Anything above 0 is a known fan-out and is named in `note`.
   */
  readonly statementsPerExtraSource: number
  /** Latency budget at the plan's reference load. `null` where the plan states no target. */
  readonly p95Ms: number | null
  readonly note: string
}

const PLAN = '20-backend/16-workers-performance.md'

export const CONTACT_READ_BUDGETS: readonly ContactReadBudget[] = [
  {
    id: 'list.page',
    endpoint: 'GET /api/contacts',
    group: 'list',
    statements: 8,
    scenario: 'page 1, page_size 50 or 100, view=all, one active mail account',
    statementsPerExtraSource: 0,
    p95Ms: 500,
    note:
      'The plan names 8 as the target and the read meets it exactly. 5 of the 8 are the list ' +
      'context (accounts, schema probe, mail window, waiting probe, view preference, own ' +
      'addresses); the page, its counts, the rail facets and the groups are one statement.',
  },
  {
    id: 'list.page.filtered',
    endpoint: 'GET /api/contacts?view=label&label_ids=…',
    group: 'list',
    statements: 9,
    scenario: 'page 20, page_size 100, search term, view=label with one label id',
    statementsPerExtraSource: 0,
    p95Ms: 500,
    note:
      'One more than list.page: the label ids are checked against the tenant catalogue before the ' +
      'read, in one statement for the whole filter, not one per label. Neither the page number nor ' +
      'the number of label ids adds a statement.',
  },
  {
    id: 'list.facets',
    endpoint: 'GET /api/contacts/facets',
    group: 'list',
    statements: 6,
    scenario: 'facet=label, no filters',
    statementsPerExtraSource: 0,
    p95Ms: 500,
    note: 'Catalogue and counts are two statements over the same candidate CTE.',
  },
  {
    id: 'list.selection',
    endpoint: 'POST /api/contacts/selection (whole view)',
    group: 'list',
    statements: 8,
    scenario: 'view=all, 10,000 matching contacts',
    statementsPerExtraSource: 0,
    p95Ms: 1500,
    note:
      'Selecting a whole view costs the same 8 statements at 10,000 ids as at 10 — the ids come ' +
      'back in one statement. The plan gives no target for this read; the cold-list 1500 ms is ' +
      'used because it reads the same candidate set without paging.',
  },
  {
    id: 'detail.identity',
    endpoint: 'GET /api/contacts/:id/details',
    group: 'detail',
    statements: 13,
    scenario: 'a contact with canonical channels, labels, a company and a source link',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note:
      'Thirteen sequential round trips: identity, relation summary, labels, company, origin facts, ' +
      'the seven of the canonical channel load, and the merge redirect. None of them depends on ' +
      'another except the first, so this is the read with the most room left (see docs).',
  },
  {
    id: 'detail.overview',
    endpoint: 'GET /api/contacts/:id/overview',
    group: 'detail',
    statements: 13,
    scenario:
      'drafts, tasks, proposals, attention and traffic all present; the object-wiki projection ' +
      'read is NOT included (it is a separate store and is budgeted where it is implemented)',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note:
      'The highest count of any contacts read, and 8 of the 21 are redundant: the overview ' +
      'resolves the authorized contact scope three times (its own, the attention reader’s and the ' +
      'traffic reader’s), so person, integration_account, contact_channel_link and contact_point ' +
      'are each read three times per request. Passing the resolved scope down would take this to ' +
      '13. Until that change lands the budget states the truth.',
  },
  {
    id: 'communication.page',
    endpoint: 'GET /api/contacts/:id/communication?section=messages|threads',
    group: 'communication',
    statements: 9,
    scenario: 'limit 25, every row carrying a latest_message_id, so reply contexts are built',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note:
      'Count and page share one snapshot; the reply contexts for the whole page are two ' +
      'statements (messages by id, then their accounts by id), not two per row.',
  },
  {
    id: 'communication.derived',
    endpoint: 'GET /api/contacts/:id/communication?section=workstreams|cohorts',
    group: 'communication',
    statements: 7,
    scenario: 'limit 25, one page of derived rows',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note: 'Derived collections are not a reply target, so the two reply statements are not issued.',
  },
  {
    id: 'communication.connections',
    endpoint: 'GET /api/contacts/:id/communication?section=connections',
    group: 'communication',
    statements: 8,
    scenario: 'limit 25, one page of connections',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note:
      'One more than the other derived sections: the principal’s own mailbox addresses are read ' +
      'first so they are not offered as the contact’s connections.',
  },
  {
    id: 'communication.metrics',
    endpoint: 'GET /api/contacts/:id/communication/metrics',
    group: 'communication',
    statements: 6,
    scenario: 'default window, one mail account, contact with one address',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note:
      'Five of the six are the authorized scope; the metrics themselves are one statement whose ' +
      'rows are reduced in Core, not in the browser.',
  },
  {
    id: 'relations.relationships',
    endpoint: 'GET /api/contacts/:id/relationships',
    group: 'relations',
    statements: 9,
    scenario: 'limit 30, one page over the person/graph/company union',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note:
      'Count, page, the contact’s lifecycle state and the initiative-stakeholder readability probe ' +
      'run in parallel over one union; the union does not grow a statement per relation kind.',
  },
  {
    id: 'relations.documents',
    endpoint: 'GET /api/contacts/:id/documents',
    group: 'relations',
    statements: 8,
    scenario: 'scope=all, no linked initiative (5 scope + initiative lookup + 2 asset lists)',
    statementsPerExtraSource: 1,
    p95Ms: 1000,
    note:
      'The only contacts read whose cost grows with the data: the asset store is asked once per ' +
      'source, and every linked initiative is a source. Measured at 11 statements for a contact ' +
      'with 3 linked initiatives. A contact on many initiatives pays one round trip each; the fix ' +
      'is a single asset list over all entity ids, which the asset store does not offer today.',
  },
  {
    id: 'relations.email_documents',
    endpoint: 'GET /api/contacts/:id/email-documents',
    group: 'relations',
    statements: 7,
    scenario: 'limit 25, one page of attachments',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note: 'Totals and page share one repeatable-read snapshot over the attachment CTE.',
  },
  {
    id: 'activity.timeline',
    endpoint: 'GET /api/contacts/:id/timeline',
    group: 'activity',
    statements: 8,
    scenario: 'limit 25, one page of events',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note: 'Count, the omitted-telemetry count and the page: three statements over the same CTE.',
  },
  {
    id: 'activity.calendar',
    endpoint: 'GET /api/contacts/:id/calendar',
    group: 'activity',
    statements: 8,
    scenario: 'when=past, limit 25, the contact has at least one address',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note:
      'Provider probe, count and page. Without an address the read stops after the probe and ' +
      'answers "unknown" rather than 0 — fewer statements, and that is a different scenario.',
  },
  {
    id: 'activity.linked_notes',
    endpoint: 'GET /api/contacts/:id/linked-notes',
    group: 'activity',
    statements: 7,
    scenario: 'limit 25, one page of linked notes',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note: 'Count and page.',
  },
  {
    id: 'activity.linked_records',
    endpoint: 'GET /api/contacts/:id/linked-records',
    group: 'activity',
    statements: 8,
    scenario: 'limit 25, one page of linked records',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note:
      'Three statements over the object_ref CTE: the count, the resolvable-type page and the ' +
      'unresolvable remainder, all from the same refs.',
  },
  {
    id: 'activity.closed_tasks',
    endpoint: 'GET /api/contacts/:id/closed-tasks',
    group: 'activity',
    statements: 7,
    scenario: 'limit 25, one page of closed tasks',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note: 'The cheapest detail read: count and page over one indexed predicate.',
  },
  {
    id: 'detail.history',
    endpoint: 'GET /api/contacts/:id/history',
    group: 'detail',
    statements: 7,
    scenario: 'limit 30, one page over the observation/merge-redirect union',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note: 'Count and page over the same union, in parallel; the page size changes nothing.',
  },
  {
    id: 'review.unmatched',
    endpoint: 'GET /api/contacts/unmatched',
    group: 'review',
    statements: 2,
    scenario: 'status=pending, page 1, page_size 50, measured at 0, 1 and 50 candidate rows',
    statementsPerExtraSource: 0,
    p95Ms: 1000,
    note:
      'Was the one measured N+1 in the contacts reads: the page in one statement (it carries its ' +
      'own total through count(*) OVER()), then the evidence sources one statement per candidate ' +
      '— 51 round trips for a page of 50, each a join across thread_participant, email_thread ' +
      'and integration_account. Fixed on 2026-09-20 by reading the whole page’s addresses in one ' +
      'grouped statement, so a page of 50 costs the same 2 as a page of 1, and the slope is 0. ' +
      'An empty queue costs the same 2 (page plus the separate total).',
  },
]

export const CONTACT_READ_BUDGET_BY_ID: ReadonlyMap<string, ContactReadBudget> = new Map(
  CONTACT_READ_BUDGETS.map((budget) => [budget.id, budget])
)

/** The reference load the latency budgets are stated for (`20-backend/16-workers-performance.md`). */
export const CONTACT_PERF_REFERENCE_LOAD = {
  contacts: 10_000,
  messages: 1_000_000,
  accounts: 3,
  tenants: 2,
  source: PLAN,
} as const

/** The second scale the rig runs, to show how each read grows beyond the reference load. */
export const CONTACT_PERF_LARGE_LOAD = {
  contacts: 100_000,
  messages: 1_000_000,
  accounts: 3,
  tenants: 2,
  source: 'PKG-G1 item 2',
} as const
