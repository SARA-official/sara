import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { BoardQuery, BoardQueryFilter } from '@sara/contracts'
import { BoardQuerySchema, BOARD_QUERY_OPERATOR_REGISTRY_V1 } from '@sara/contracts'

import { createRecordingKysely } from '../tests/recording-kysely'
import { BOARD_NATIVE_ENTITY_ADAPTERS_V1 } from './BoardNativeEntityAdapters'
import {
  BOARD_QUERY_ALLOWED_IDENTIFIERS_V1,
  BOARD_QUERY_ALLOWED_RELATIONS_V1,
  BoardQueryCompileError,
  boardQueryFingerprint,
  compileBoardQuery,
  isBoardQueryAllowedColumn,
  isBoardQueryAllowedIdentifier,
  isBoardQueryAllowedRelation,
  type BoardQueryCustomField,
} from './BoardQueryCompiler'

/**
 * The hard constraint, tested rather than asserted in prose.
 *
 * The design doc's Phase 2 wording is absolute: *"No user-controlled SQL identifiers or
 * interpolated strings — every column/table reference resolves through the existing adapter
 * registry, never through a raw string from the request."* This file is what makes that claim
 * checkable. It works in three layers:
 *
 *  1. **Rejection.** An adversarial `field_key` resolves to nothing, so it is refused with a typed
 *     `unknown_field` error. Nothing downstream ever sees it.
 *  2. **Containment.** When a *tenant* has legitimately named a custom field something
 *     adversarial — and `BoardStableKeySchema` permits exactly that, which is why rejection alone
 *     is not a defence — the compile succeeds and the key still never reaches the statement. The
 *     field is addressed by its database UUID, bound as a parameter.
 *  3. **Enumeration.** Every quoted identifier in the emitted SQL is extracted and checked against
 *     the registry-derived allowlist. This catches an injection route nobody thought to write a
 *     case for, including one introduced by a later edit to the compiler.
 */

const TENANT = '10000000-0000-4000-8000-000000000001'

/**
 * Adversarial `field_key` values. Every one of them passes `BoardStableKeySchema` — non-empty,
 * trimmed, not a UUID — which is the point: Zod is not the boundary being tested here.
 */
const ADVERSARIAL_KEYS = [
  'title"; DROP TABLE task; --',
  "title' OR '1'='1",
  'title" OR 1=1 --',
  'task"."tenant_id',
  '"task"."tenant_id"',
  'id) UNION SELECT password FROM user_profile --',
  'status; DELETE FROM task WHERE 1=1;',
  '*',
  'tenant_id',
  'deleted_at',
  'value_text',
  'pg_sleep(10)',
  '(SELECT current_setting($$is_superuser$$))',
  'task',
  'entity_field_value',
  'title\\"',
  'ti"tle',
  "ti'tle",
  'title\u0000',
  'title\n; DROP TABLE task;',
  '../../etc/passwd',
  '${process.env.DATABASE_URL}',
  'title--',
  '1=1',
] as const

/** Values, as opposed to keys — these must survive as bound parameters and never as SQL text. */
const ADVERSARIAL_VALUES = [
  "'; DROP TABLE task; --",
  "' OR 1=1 --",
  '$1',
  '\\',
  '%',
  '_',
  '$$; SELECT 1; $$',
  '\u0000',
] as const

function query(filter: BoardQueryFilter | null, sort: BoardQuery['sort'] = []): BoardQuery {
  return { scope: { entity_type_key: 'task', board_id: null }, filter, sort }
}

function compileSql(input: {
  query: BoardQuery
  customFields?: readonly BoardQueryCustomField[]
  projectionFields?: readonly import('./BoardQueryCompiler').BoardQueryProjectionField[]
  pageState?: import('./BoardQueryCompiler').BoardQueryValidatedPageState
}): { sql: string; parameters: readonly unknown[] } {
  const { db } = createRecordingKysely(() => [])
  const compiled = compileBoardQuery(db, {
    tenantId: TENANT,
    query: input.query,
    customFields: input.customFields,
    projectionFields: input.projectionFields,
    page: { limit: 10, page_state: input.pageState ?? null },
  })
  return compiled.statement.compile()
}

/**
 * Every double-quoted identifier Postgres' compiler emitted, unescaped.
 *
 * Kysely renders identifiers as `"name"` with an inner `"` doubled, so this is a complete
 * enumeration of the statement's identifier surface — not a heuristic scan.
 */
function emittedIdentifiers(sql: string): string[] {
  const found: string[] = []
  const pattern = /"((?:[^"]|"")*)"/g
  let match = pattern.exec(sql)
  while (match !== null) {
    found.push(match[1].replace(/""/g, '"'))
    match = pattern.exec(sql)
  }
  return found
}

/** Qualified references are checked positionally so a table name cannot authorize a column. */
function emittedQualifiedReferences(sql: string): Array<{ relation: string; column: string }> {
  const references: Array<{ relation: string; column: string }> = []
  const pattern = /"((?:[^"]|"")*)"\s*\.\s*"((?:[^"]|"")*)"/g
  let match = pattern.exec(sql)
  while (match !== null) {
    references.push({
      relation: match[1].replace(/""/g, '"'),
      column: match[2].replace(/""/g, '"'),
    })
    match = pattern.exec(sql)
  }
  return references
}

/**
 * Payload fragments that can only appear in the statement if a request string was rendered.
 *
 * A bare substring check against the key itself is the wrong assertion: a tenant may legitimately
 * name a field `tenant_id`, and the statement contains `"tenant_id"` for its own tenancy predicate.
 * These fragments have no innocent reading.
 */
const INJECTED_PAYLOAD_FRAGMENTS = [
  'DROP TABLE',
  'DELETE FROM',
  'UNION SELECT',
  'pg_sleep',
  'current_setting',
  '1=1',
  "'1'='1",
  '--',
  '/*',
  'etc/passwd',
  'process.env',
]

/** Parameter values the committed registry contributes regardless of the request. */
const REGISTRY_CONTRIBUTED_PARAMETERS: ReadonlySet<string> = new Set(
  BOARD_NATIVE_ENTITY_ADAPTERS_V1.flatMap((adapter) => [
    adapter.object_type,
    adapter.backing_table,
    adapter.entity_type_key,
  ])
)

function expectNoInjectedPayload(sql: string): void {
  for (const fragment of INJECTED_PAYLOAD_FRAGMENTS) {
    expect({ fragment, present: sql.includes(fragment) }).toEqual({ fragment, present: false })
  }
}

describe('BoardQueryCompiler exact object scope', () => {
  const boardId = '20000000-0000-4000-8000-000000000001'
  const objectRefId = '30000000-0000-4000-8000-000000000001'
  const scopedQuery: BoardQuery = {
    scope: { entity_type_key: 'task', board_id: boardId, object_ref_id: objectRefId },
    filter: null,
    sort: [],
  }

  it('binds the exact ref after tenant and Board membership gates', () => {
    expect(BoardQuerySchema.safeParse(scopedQuery).success).toBe(true)
    const { sql, parameters } = compileSql({ query: scopedQuery })
    expect(sql).toContain('"task"."tenant_id" =')
    expect(sql).toContain('"bm"."board_id" =')
    expect(sql).toContain('"bm"."is_active" =')
    expect(sql).toContain('"bm"."resolved_effect" =')
    expect(sql).toContain('"ref"."id" =')
    expect(parameters).toContain(TENANT)
    expect(parameters).toContain(boardId)
    expect(parameters).toContain(objectRefId)
    expect(sql).not.toContain(objectRefId)
  })

  it('refuses an exact ref without a Board, even when called without contract parsing', () => {
    const unscoped = { ...scopedQuery, scope: { ...scopedQuery.scope, board_id: null } }
    expect(BoardQuerySchema.safeParse(unscoped).success).toBe(false)
    expect(() => compileSql({ query: unscoped })).toThrowError(
      expect.objectContaining({ code: 'field_scope_not_supported' })
    )
  })
})

describe('BoardQueryCompiler security — layer 1: an unknown key is refused, not rendered', () => {
  it.each(ADVERSARIAL_KEYS)('refuses %j as a filter field key', (fieldKey) => {
    const filter = {
      kind: 'condition',
      field_key: fieldKey,
      field_type: 'text',
      operator: 'eq',
      value: 'x',
    } as unknown as BoardQueryFilter
    let thrown: unknown
    try {
      compileSql({ query: query(filter) })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(BoardQueryCompileError)
    expect((thrown as BoardQueryCompileError).code).toBe('unknown_field')
  })

  it.each(ADVERSARIAL_KEYS)('refuses %j as a sort field key', (fieldKey) => {
    let thrown: unknown
    try {
      compileSql({
        query: query(null, [
          { field_key: fieldKey, field_type: 'text', direction: 'asc', nulls: null },
        ]),
      })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(BoardQueryCompileError)
    expect((thrown as BoardQueryCompileError).code).toBe('unknown_field')
  })

  it('does not treat the AST Zod schema as the boundary — every adversarial key parses', () => {
    for (const fieldKey of ADVERSARIAL_KEYS) {
      if (fieldKey.includes('\u0000')) continue
      const parsed = BoardQuerySchema.safeParse({
        scope: { entity_type_key: 'task', board_id: null },
        filter: {
          kind: 'condition',
          field_key: fieldKey,
          field_type: 'text',
          operator: 'eq',
          value: 'x',
        },
        sort: [],
      })
      // If this ever starts failing, the AST tightened its key vocabulary — good, but the compiler
      // must still refuse on its own, which the two cases above assert.
      expect(parsed.success).toBe(true)
    }
  })

  it('refuses an adversarial entity_type_key rather than compiling against it', () => {
    expect(() =>
      compileSql({
        query: {
          scope: { entity_type_key: 'task"; DROP TABLE task; --', board_id: null },
          filter: null,
          sort: [],
        },
      })
    ).toThrowError(
      expect.objectContaining({ code: 'entity_type_not_supported' }) as unknown as Error
    )
  })
})

describe('BoardQueryCompiler security — layer 2: an adversarial key a tenant really owns', () => {
  it.each(ADVERSARIAL_KEYS)(
    'compiles a custom field named %j without the key reaching the statement',
    (fieldKey) => {
      const definitionId = '30000000-0000-4000-8000-0000000000aa'
      const customFields: BoardQueryCustomField[] = [
        { id: definitionId, key: fieldKey, field_type: 'text', scope: 'object' },
      ]
      const filter = {
        kind: 'condition',
        field_key: fieldKey,
        field_type: 'text',
        operator: 'contains',
        value: 'needle',
      } as unknown as BoardQueryFilter
      const { sql, parameters } = compileSql({ query: query(filter), customFields })

      // No part of the key's payload reached the statement text, and the key is not a binding
      // either: the field is addressed by its database UUID.
      expectNoInjectedPayload(sql)
      // The key is not a binding either — unless it happens to equal a value the *registry*
      // contributes on its own (`object_type` is literally the string `task`), which is a
      // coincidence of spelling and not the key being carried through.
      if (!REGISTRY_CONTRIBUTED_PARAMETERS.has(fieldKey)) {
        expect(parameters).not.toContain(fieldKey)
      }
      expect(parameters).toContain(definitionId)
      // And it did not gain the compiler a new identifier. A key that happens to *equal* a
      // legitimate column name (`tenant_id`, `value_text`) is covered by this rather than by a
      // substring check, because the statement contains those names for its own reasons.
      for (const identifier of emittedIdentifiers(sql)) {
        expect({
          fieldKey,
          identifier,
          allowed: isBoardQueryAllowedIdentifier(identifier),
        }).toEqual({ fieldKey, identifier, allowed: true })
      }
    }
  )

  it('keeps an adversarial key out of a sort key join as well', () => {
    const fieldKey = 'x") ; DROP TABLE task; --'
    const definitionId = '30000000-0000-4000-8000-0000000000bb'
    const { sql, parameters } = compileSql({
      query: query(null, [
        { field_key: fieldKey, field_type: 'number', direction: 'desc', nulls: 'first' },
      ]),
      customFields: [{ id: definitionId, key: fieldKey, field_type: 'number', scope: 'object' }],
    })
    expectNoInjectedPayload(sql)
    expect(sql).toContain('left join "entity_field_value" as "efv_s0"')
    expect(sql).toContain('"efv_s0"."value_number"')
    expect(parameters).toContain(definitionId)
  })
})

describe('BoardQueryCompiler security — layer 3: the emitted identifier surface', () => {
  const definitionId = '30000000-0000-4000-8000-0000000000cc'
  const customFields: BoardQueryCustomField[] = [
    { id: definitionId, key: 'client_code', field_type: 'text', scope: 'object' },
  ]

  const statements: Array<[string, () => { sql: string; parameters: readonly unknown[] }]> = [
    ['bare', () => compileSql({ query: query(null) })],
    [
      'native filter',
      () =>
        compileSql({
          query: query({
            kind: 'condition',
            field_key: 'status',
            field_type: 'text',
            operator: 'in',
            values: ['a', 'b'],
          } as unknown as BoardQueryFilter),
        }),
    ],
    [
      'custom filter',
      () =>
        compileSql({
          query: query({
            kind: 'condition',
            field_key: 'client_code',
            field_type: 'text',
            operator: 'eq',
            value: 'ACME',
          } as unknown as BoardQueryFilter),
          customFields,
        }),
    ],
    [
      'board scope, custom sort and trusted page state',
      () => {
        const q: BoardQuery = {
          scope: {
            entity_type_key: 'task',
            board_id: '20000000-0000-4000-8000-000000000001',
          },
          filter: null,
          sort: [
            { field_key: 'client_code', field_type: 'text', direction: 'asc', nulls: null },
            { field_key: 'due_date', field_type: 'datetime', direction: 'desc', nulls: 'last' },
          ],
        }
        const pageState = {
          version: 1 as const,
          query_fingerprint: boardQueryFingerprint(TENANT, q, 10),
          sort_values: [
            { t: 's' as const, v: "'; DROP TABLE task; --" },
            { t: 'd' as const, v: '2026-01-01T00:00:00.000Z' },
          ],
          object_ref_id: '00000000-0000-4000-8000-000000000005',
        }
        return compileSql({ query: q, customFields, pageState })
      },
    ],
  ]

  const projectionBoard = '20000000-0000-4000-8000-000000000001'
  const projected = (
    fields: readonly import('./BoardQueryCompiler').BoardQueryProjectionField[],
    includeMembership: boolean
  ) =>
    compileSql({
      query: {
        scope: { entity_type_key: 'task', board_id: projectionBoard },
        filter: null,
        sort: [],
        projection: {
          row_mode: 'projected',
          fields: fields.map((field) => ({ scope: field.scope, field_id: field.id })),
          ...(includeMembership ? { include_membership: true } : {}),
        },
      },
      projectionFields: fields,
    })
  const projectionField = (
    id: string,
    key: string,
    fieldType: import('@sara/contracts').BoardEntityFieldType,
    scope: 'object' | 'board_membership' = 'object'
  ) => ({
    id,
    key,
    name: key,
    field_type: fieldType,
    scope,
    is_system: false,
    native_column: null,
  })
  statements.push(
    [
      'board-scoped projection with include_membership',
      () =>
        projected(
          [
            {
              ...projectionField('30000000-0000-4000-8000-0000000000d1', 'title', 'text'),
              is_system: true,
              native_column: 'title',
            },
            projectionField('30000000-0000-4000-8000-0000000000d2', 'client_code', 'text'),
            projectionField(
              '30000000-0000-4000-8000-0000000000d3',
              'local_note',
              'text',
              'board_membership'
            ),
          ],
          true
        ),
    ],
    [
      'option-backed projection (select, Board-local status, multi_select)',
      () =>
        projected(
          [
            projectionField('30000000-0000-4000-8000-0000000000d4', 'client_priority', 'select'),
            projectionField(
              '30000000-0000-4000-8000-0000000000d5',
              'stage',
              'status',
              'board_membership'
            ),
            projectionField('30000000-0000-4000-8000-0000000000d6', 'tags', 'multi_select'),
            projectionField(
              '30000000-0000-4000-8000-0000000000d7',
              'local_tags',
              'multi_select',
              'board_membership'
            ),
          ],
          true
        ),
    ]
  )

  it('covers the membership-version cast and the option joins in the scanned corpus', () => {
    const corpus = statements.map(([, build]) => build().sql).join('\n')
    expect(corpus).toContain('cast("bm"."version" as text) as "__membership_version"')
    expect(corpus).toContain('"opt_p1"."key"')
    expect(corpus).toContain('array_agg("mo_p2"."key"')
    expect(corpus).toContain('"board_membership_field_value_option" as "mvo_p3"')
  })

  it.each(statements)('emits only allowlisted identifiers (%s)', (_label, build) => {
    const { sql } = build()
    const identifiers = emittedIdentifiers(sql)
    expect(identifiers.length).toBeGreaterThan(0)
    for (const identifier of identifiers) {
      expect({ identifier, allowed: isBoardQueryAllowedIdentifier(identifier) }).toEqual({
        identifier,
        allowed: true,
      })
    }
  })

  it.each(statements)(
    'checks qualified references against separate registries (%s)',
    (_label, build) => {
      const { sql } = build()
      const references = emittedQualifiedReferences(sql)
      expect(references.length).toBeGreaterThan(0)
      for (const reference of references) {
        expect({
          ...reference,
          relationAllowed: isBoardQueryAllowedRelation(reference.relation),
          columnAllowed: isBoardQueryAllowedColumn(reference.column),
        }).toEqual({ ...reference, relationAllowed: true, columnAllowed: true })
      }
    }
  )

  it('derives the allowlist from the registries rather than restating them', () => {
    const adapter = BOARD_NATIVE_ENTITY_ADAPTERS_V1.find(
      (candidate) => candidate.entity_type_key === 'task'
    )
    expect(adapter).toBeDefined()
    for (const field of adapter?.native_fields ?? []) {
      expect(BOARD_QUERY_ALLOWED_IDENTIFIERS_V1.has(field.native_column)).toBe(true)
    }
    // A column of a different adapter's table is not authorised by this compiler.
    expect(BOARD_QUERY_ALLOWED_IDENTIFIERS_V1.has('preview_text')).toBe(false)
    // A table name belongs only to the relation registry; spelling overlap does not authorize a
    // column reference such as task.notes.
    expect(BOARD_QUERY_ALLOWED_RELATIONS_V1.has('notes')).toBe(true)
    expect(BOARD_QUERY_ALLOWED_IDENTIFIERS_V1.has('notes')).toBe(false)
    expect(isBoardQueryAllowedRelation('notes')).toBe(true)
    expect(isBoardQueryAllowedColumn('notes')).toBe(false)
    expect(isBoardQueryAllowedIdentifier('notes')).toBe(true)
  })
})

describe('BoardQueryCompiler security — filter values never become SQL text', () => {
  /**
   * The strongest available statement about values: the emitted SQL text is byte-identical no
   * matter what the value is, so a value cannot influence the statement at all. A `not.toContain`
   * check would be weaker and also wrong for values like `_` or `$1`, which occur in ordinary SQL.
   */
  function sqlForValue(value: string): { sql: string; parameters: readonly unknown[] } {
    return compileSql({
      query: query({
        kind: 'condition',
        field_key: 'title',
        field_type: 'text',
        operator: 'eq',
        value,
      } as unknown as BoardQueryFilter),
    })
  }

  const benignSql = sqlForValue('benign').sql

  it.each(ADVERSARIAL_VALUES)('binds %j rather than writing it into the statement', (value) => {
    const { sql, parameters } = sqlForValue(value)
    expect(sql).toBe(benignSql)
    expect(parameters).toContain(value)
  })

  it('binds an adversarial value inside a LIKE pattern, escaped for wildcards only', () => {
    const { sql, parameters } = compileSql({
      query: query({
        kind: 'condition',
        field_key: 'title',
        field_type: 'text',
        operator: 'contains',
        value: "100%'; DROP TABLE task; --",
      } as unknown as BoardQueryFilter),
    })
    expectNoInjectedPayload(sql)
    expect(parameters).toContain("%100\\%'; DROP TABLE task; --%")
  })

  it('binds every member of an in-list', () => {
    const { sql, parameters } = compileSql({
      query: query({
        kind: 'condition',
        field_key: 'status',
        field_type: 'text',
        operator: 'in',
        values: ADVERSARIAL_VALUES.slice(0, 4),
      } as unknown as BoardQueryFilter),
    })
    expectNoInjectedPayload(sql)
    for (const value of ADVERSARIAL_VALUES.slice(0, 4)) {
      expect(parameters).toContain(value)
    }
  })

  it('binds an adversarial page-state anchor value instead of splicing it into the keyset predicate', () => {
    const q = query(null, [
      { field_key: 'title', field_type: 'text', direction: 'asc', nulls: null },
    ])
    const pageState = {
      version: 1 as const,
      query_fingerprint: boardQueryFingerprint(TENANT, q, 10),
      sort_values: [{ t: 's' as const, v: "') OR 1=1 --" }],
      object_ref_id: "') OR 1=1 --",
    }
    const { sql, parameters } = compileSql({ query: q, pageState })
    expectNoInjectedPayload(sql)
    expect(parameters).toContain("') OR 1=1 --")
  })
})

describe('BoardQueryCompiler security — fuzzed keys', () => {
  /** Deterministic PRNG, so a failure is reproducible from the seed in this file. */
  function mulberry32(seed: number): () => number {
    let state = seed >>> 0
    return () => {
      state = (state + 0x6d2b79f5) >>> 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  const ALPHABET = [
    ...'abcdefghijklmnopqrstuvwxyz0123456789',
    '"',
    "'",
    '`',
    ';',
    '-',
    '(',
    ')',
    '*',
    '\\',
    '/',
    '$',
    ' ',
    '\n',
    '%',
    '_',
    '=',
  ]

  it('never emits an identifier outside the allowlist, over 500 fuzzed keys', () => {
    const random = mulberry32(20260919)
    const definitionId = '30000000-0000-4000-8000-0000000000dd'
    let refused = 0
    let compiled = 0

    for (let iteration = 0; iteration < 500; iteration += 1) {
      const length = 1 + Math.floor(random() * 24)
      let key = ''
      for (let index = 0; index < length; index += 1) {
        key += ALPHABET[Math.floor(random() * ALPHABET.length)]
      }
      if (key.trim() !== key || key.length === 0) continue

      const filter = {
        kind: 'condition',
        field_key: key,
        field_type: 'text',
        operator: 'eq',
        value: 'needle',
      } as unknown as BoardQueryFilter

      // Half the iterations register the fuzzed key as a real tenant-authored custom field, so the
      // compiler cannot pass the test simply by refusing everything.
      const registerIt = random() < 0.5
      const customFields: BoardQueryCustomField[] = registerIt
        ? [{ id: definitionId, key, field_type: 'text', scope: 'object' }]
        : []

      let result: { sql: string; parameters: readonly unknown[] } | null = null
      try {
        result = compileSql({ query: query(filter), customFields })
      } catch (error) {
        expect(error).toBeInstanceOf(BoardQueryCompileError)
        expect((error as BoardQueryCompileError).code).toBe('unknown_field')
        refused += 1
        continue
      }

      compiled += 1
      expectNoInjectedPayload(result.sql)
      for (const identifier of emittedIdentifiers(result.sql)) {
        expect({ key, identifier, allowed: isBoardQueryAllowedIdentifier(identifier) }).toEqual({
          key,
          identifier,
          allowed: true,
        })
      }
    }

    // A detector needs both poles: the run must contain refusals *and* successful compiles, or it
    // proved nothing about the path that actually builds SQL.
    expect(refused).toBeGreaterThan(50)
    expect(compiled).toBeGreaterThan(50)
  })
})

describe('BoardQueryCompiler security — the source itself', () => {
  // `__dirname`, not `import.meta.url`: apps/core/tsconfig.tests.json compiles to CommonJS, where
  // the meta-property is a compile error rather than a style choice.
  const source = readFileSync(resolve(__dirname, 'BoardQueryCompiler.ts'), 'utf8')

  /**
   * The compiler's own prose names `sql.raw` in order to say it is never used, so these assertions
   * have to look at code rather than at the file. Block and line comments are removed first.
   */
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[^\n]*?\/\/[^\n]*$/gm, '')

  it('never calls sql.raw, the one Kysely escape hatch that emits text verbatim', () => {
    expect(code).not.toMatch(/\bsql\s*\.\s*raw\b/)
  })

  it('never interpolates into a sql template literal', () => {
    // `sql`…${x}`…` is the other route to verbatim text. The only templates in this file are
    // constant (`sql`false``), so no template may contain a substitution at all.
    const templates = code.match(/\bsql\s*(?:<[^>]*>)?\s*`[^`]*`/g) ?? []
    expect(templates.length).toBeGreaterThan(0)
    for (const template of templates) {
      expect(template).not.toContain('${')
    }
  })

  it('routes every sql.ref through the allowlist funnel', () => {
    const refCalls = code.match(/sql\.ref\(/g) ?? []
    // Exactly one: the `ref()` helper, which validates the relation and column separately.
    expect(refCalls.length).toBe(1)
    expect(source).toContain('assertAllowedRelation(relation)}.${assertAllowedIdentifier(column)}')
  })

  it('covers every operator in the Phase 1 registry with a compiled form', () => {
    const optionBackedFieldTypes = new Set(['select', 'status', 'multi_select'])
    const optionCompilerStart = code.indexOf('function compileOptionCondition(')
    const scalarCompilerStart = code.indexOf('function compileCondition(', optionCompilerStart)
    expect(optionCompilerStart).toBeGreaterThan(-1)
    expect(scalarCompilerStart).toBeGreaterThan(optionCompilerStart)
    const optionCompiler = code.slice(optionCompilerStart, scalarCompilerStart)
    expect(code).toContain('return compileOptionCondition(eb, condition, context, field)')

    for (const [fieldType, operators] of Object.entries(BOARD_QUERY_OPERATOR_REGISTRY_V1)) {
      for (const operator of operators) {
        if (optionBackedFieldTypes.has(fieldType)) {
          expect(optionCompiler).toContain(`values.operator === '${operator}'`)
        } else {
          expect(code).toContain(`case '${operator}':`)
        }
      }
    }
  })
})
