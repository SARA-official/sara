import { describe, expect, it } from 'vitest'

import {
  BoardFormulaError,
  boardFormulaDependencyOrder,
  compileBoardFormula,
  evaluateBoardFormula,
  type FormulaInput,
  type FormulaSchema,
  type FormulaType,
} from './BoardFormulaEvaluator'

const scalar = { kind: 'scalar' } as const
const hours = { kind: 'hours' } as const
const bps = { kind: 'basis_points' } as const
const eur = { kind: 'minor_units', currency: 'EUR', scale: 2 } as const
const usd = { kind: 'minor_units', currency: 'USD', scale: 2 } as const
const bool = { kind: 'boolean' } as const
const text = { kind: 'text' } as const
const date = { kind: 'date' } as const

const lit = (type: FormulaType, value: string | boolean | null) => ({
  kind: 'literal',
  literal: { type, value },
})
const field = (key: string) => ({ kind: 'field', key })
const binary = (kind: string, left: unknown, right: unknown) => ({ kind, left, right })
const schema: FormulaSchema = {
  fields: {
    value: { type: eur, readable: true },
    probability: { type: bps, readable: true },
    missing: { type: eur, readable: true },
    secret: { type: eur, readable: false },
    retired: { type: eur, readable: true, archived: true },
    caption: { type: text, readable: true },
  },
  relations: {
    contacts: {
      readable: true,
      targetFields: {
        revenue: { type: eur, readable: true },
        salary: { type: eur, readable: false },
      },
    },
    hidden: { readable: false, targetFields: {} },
  },
}
const input: FormulaInput = {
  tenantId: 'tenant-a',
  fields: {
    value: { type: eur, value: '10001' },
    probability: { type: bps, value: '1000' },
    missing: { type: eur, value: null },
    caption: { type: text, value: 'Acme' },
  },
  relations: {
    contacts: {
      complete: true,
      targets: [
        {
          id: 'a',
          tenantId: 'tenant-a',
          readable: true,
          values: { revenue: { type: eur, value: '100' } },
        },
        {
          id: 'b',
          tenantId: 'tenant-a',
          readable: true,
          values: { revenue: { type: eur, value: '901' } },
        },
        {
          id: 'a',
          tenantId: 'tenant-a',
          readable: true,
          values: { revenue: { type: eur, value: '100' } },
        },
        {
          id: 'c',
          tenantId: 'tenant-a',
          readable: true,
          values: { revenue: { type: eur, value: null } },
        },
      ],
    },
  },
}

function run(expression: unknown, values = input, definitions = schema) {
  return evaluateBoardFormula(compileBoardFormula(expression, definitions), values)
}

function code(expression: unknown, expected: string, values = input, definitions = schema) {
  expect(() => run(expression, values, definitions)).toThrowError(BoardFormulaError)
  try {
    run(expression, values, definitions)
  } catch (error) {
    expect((error as BoardFormulaError).code).toBe(expected)
  }
}

describe('BRD9 typed arithmetic and control operators', () => {
  it.each([
    ['add', lit(hours, '2.125'), lit(hours, '0.875'), hours, '3'],
    ['subtract', lit(hours, '2.125'), lit(hours, '3'), hours, '-0.875'],
    ['multiply', lit(eur, '10001'), lit(bps, '1000'), eur, '1000'],
    ['multiply', lit(bps, '1000'), lit(eur, '10001'), eur, '1000'],
    ['multiply', lit(hours, '1.5'), lit(scalar, '2.25'), hours, '3.375'],
    ['divide', lit(eur, '5'), lit(scalar, '2'), eur, '3'],
    ['divide', lit(hours, '2'), lit(hours, '4'), scalar, '0.5'],
  ] as const)(
    '%s preserves deterministic units and rounding',
    (op, left, right, type, expected) => {
      expect(run(binary(op, left, right))).toEqual({ type, value: expected })
    }
  )

  it('rounds each weighted row half away from zero before summing, including negative ties', () => {
    const weighted = (value: string, probability: string) => ({
      kind: 'weighted',
      money: lit(eur, value),
      probability: lit(bps, probability),
    })
    expect(run(binary('add', weighted('10000', '1000'), weighted('90000', '9000')))).toEqual({
      type: eur,
      value: '82000',
    })
    expect(run(weighted('-5', '1000'))).toEqual({ type: eur, value: '-1' })
    expect(run(weighted('5', '1000'))).toEqual({ type: eur, value: '1' })
    expect(run(weighted('5', '500'))).toEqual({ type: eur, value: '0' })
    expect(
      run({ kind: 'weighted', money: field('missing'), probability: field('probability') })
    ).toEqual({ type: eur, value: null })
    code(weighted('100', '10001'), 'PROBABILITY_RANGE')
    code(weighted('100', '-1'), 'PROBABILITY_RANGE')
    expect(run(binary('multiply', lit(eur, '100'), lit(bps, '12000')))).toEqual({
      type: eur,
      value: '120',
    })
  })

  it.each([
    ['eq', lit(eur, '9'), lit(eur, '9'), true],
    ['ne', lit(eur, '9'), lit(eur, '10'), true],
    ['lt', lit(hours, '1.25'), lit(hours, '2'), true],
    ['lte', lit(date, '2026-09-28'), lit(date, '2026-09-28'), true],
    ['gt', lit(text, 'b'), lit(text, 'a'), true],
    ['gte', lit(bps, '9000'), lit(bps, '9000'), true],
    ['and', lit(bool, true), lit(bool, false), false],
    ['or', lit(bool, false), lit(bool, true), true],
  ] as const)('%s has typed comparison or boolean semantics', (op, left, right, expected) => {
    expect(run(binary(op, left, right))).toEqual({ type: bool, value: expected })
  })

  it('supports not, if, coalesce, concat, and strict null propagation', () => {
    expect(run({ kind: 'not', operand: lit(bool, false) })).toEqual({ type: bool, value: true })
    expect(
      run({ kind: 'if', condition: lit(bool, true), then: lit(eur, '7'), else: lit(eur, '8') })
    ).toEqual({ type: eur, value: '7' })
    expect(
      run({ kind: 'if', condition: lit(bool, null), then: lit(eur, '7'), else: lit(eur, '8') })
    ).toEqual({ type: eur, value: null })
    expect(run({ kind: 'coalesce', values: [field('missing'), lit(eur, '0')] })).toEqual({
      type: eur,
      value: '0',
    })
    expect(run(binary('add', field('missing'), lit(eur, '2')))).toEqual({ type: eur, value: null })
    expect(run(binary('and', lit(bool, false), lit(bool, null)))).toEqual({
      type: bool,
      value: null,
    })
    expect(run(binary('concat', field('caption'), lit(text, ' GmbH')))).toEqual({
      type: text,
      value: 'Acme GmbH',
    })
  })

  it('does not evaluate an unselected if branch or a later coalesce value', () => {
    const divisionByZero = binary('divide', lit(scalar, '1'), lit(scalar, '0'))
    expect(
      run({ kind: 'if', condition: lit(bool, false), then: divisionByZero, else: lit(scalar, '2') })
    ).toEqual({
      type: scalar,
      value: '2',
    })
    expect(run({ kind: 'coalesce', values: [lit(scalar, '3'), divisionByZero] })).toEqual({
      type: scalar,
      value: '3',
    })
  })

  it('distinguishes calendar days from elapsed 24-hour periods', () => {
    const start = lit(date, '2026-03-28T23:00:00Z')
    const end = lit(date, '2026-03-29T01:00:00Z')
    expect(run({ kind: 'date_diff_days', mode: 'calendar', start, end })).toEqual({
      type: scalar,
      value: '1',
    })
    expect(run({ kind: 'date_diff_days', mode: 'elapsed', start, end })).toEqual({
      type: scalar,
      value: '0',
    })
    code(
      { kind: 'date_diff_days', mode: 'elapsed', start: lit(date, '2026-03-28'), end },
      'INVALID_DATE'
    )
  })

  it('rejects invalid units, numbers, unknown operators, SQL-shaped nodes and zero division', () => {
    code(binary('add', lit(eur, '1'), lit(usd, '1')), 'UNIT_MISMATCH')
    code(binary('multiply', lit(eur, '1'), lit(hours, '2')), 'UNIT_MISMATCH')
    code(binary('divide', lit(scalar, '1'), lit(scalar, '0')), 'DIVISION_BY_ZERO')
    code(lit(bps, '1.5'), 'INVALID_NUMBER')
    code(lit(scalar, '1.123456789'), 'INVALID_NUMBER')
    code(lit(scalar, '1'.repeat(257)), 'INVALID_NUMBER')
    code({ kind: 'sql', expression: 'select 1' }, 'INVALID_AST')
    code({ kind: 'field', key: 'value', sql: 'select 1' }, 'INVALID_AST')
    code(Object.assign(Object.create({ kind: 'field', key: 'value' }), {}), 'INVALID_AST')
    code(binary('eq', lit(eur, '1'), lit(usd, '1')), 'UNIT_MISMATCH')
    code(binary('concat', lit(text, 'x'.repeat(4096)), lit(text, 'y')), 'TEXT_LIMIT')
  })
})

describe('BRD9 relation rollups and capability boundary', () => {
  it.each([
    ['count', undefined, scalar, '3'],
    ['sum', 'revenue', eur, '1001'],
    ['avg', 'revenue', eur, '501'],
    ['min', 'revenue', eur, '100'],
    ['max', 'revenue', eur, '901'],
  ] as const)(
    '%s deduplicates target identities and ignores null numeric values',
    (op, targetField, type, expected) => {
      expect(
        run({
          kind: 'rollup',
          relation: 'contacts',
          op,
          ...(targetField ? { field: targetField } : {}),
        })
      ).toEqual({ type, value: expected })
    }
  )

  it('returns null numeric aggregates and zero count on an authorized empty relation', () => {
    const empty = { ...input, relations: { contacts: { complete: true, targets: [] } } }
    expect(
      run({ kind: 'rollup', relation: 'contacts', op: 'sum', field: 'revenue' }, empty)
    ).toEqual({ type: eur, value: null })
    expect(run({ kind: 'rollup', relation: 'contacts', op: 'count' }, empty)).toEqual({
      type: scalar,
      value: '0',
    })
  })

  it('rejects denied or archived descriptors before reading values', () => {
    code(field('secret'), 'FIELD_UNAVAILABLE')
    code(field('retired'), 'FIELD_UNAVAILABLE')
    code({ kind: 'rollup', relation: 'hidden', op: 'count' }, 'RELATION_UNAVAILABLE')
    code({ kind: 'rollup', relation: 'contacts', op: 'sum', field: 'salary' }, 'FIELD_UNAVAILABLE')
    code(
      { kind: 'if', condition: lit(bool, false), then: field('secret'), else: lit(eur, '0') },
      'FIELD_UNAVAILABLE'
    )
  })

  it('rechecks request-scoped descriptors when evaluating a compiled formula', () => {
    const current = {
      fields: { value: { type: eur, readable: true } },
      relations: {
        contacts: {
          readable: true,
          targetFields: { revenue: { type: eur, readable: true, archived: false } },
        },
      },
    }
    const source = compileBoardFormula(field('value'), current)
    current.fields.value.readable = false
    expect(() => evaluateBoardFormula(source, input)).toThrowError(BoardFormulaError)
    const lazySchema = { fields: { value: { type: eur, readable: true } } }
    const lazy = compileBoardFormula(
      { kind: 'if', condition: lit(bool, false), then: field('value'), else: lit(eur, '0') },
      lazySchema
    )
    lazySchema.fields.value.readable = false
    expect(() => evaluateBoardFormula(lazy, input)).toThrowError(BoardFormulaError)
    const target = compileBoardFormula(
      { kind: 'rollup', relation: 'contacts', op: 'sum', field: 'revenue' },
      current
    )
    current.relations.contacts.targetFields.revenue.archived = true
    expect(() => evaluateBoardFormula(target, input)).toThrowError(BoardFormulaError)
  })

  it('rejects field and rollup type drift after compilation, including lazy branches', () => {
    const mutable: FormulaSchema = {
      fields: { value: { type: eur, readable: true } },
      relations: {
        contacts: { readable: true, targetFields: { revenue: { type: eur, readable: true } } },
      },
    }
    const branch = compileBoardFormula(
      { kind: 'if', condition: lit(bool, false), then: field('value'), else: lit(eur, '0') },
      mutable
    )
    const target = compileBoardFormula(
      { kind: 'rollup', relation: 'contacts', op: 'sum', field: 'revenue' },
      mutable
    )
    const fields = mutable.fields as Record<string, { type: FormulaType; readable: boolean }>
    fields.value.type = usd
    expect(() => evaluateBoardFormula(branch, input)).toThrowError(
      expect.objectContaining({ code: 'SCHEMA_CHANGED' })
    )
    const targetFields = mutable.relations?.contacts.targetFields as Record<
      string,
      { type: FormulaType; readable: boolean }
    >
    targetFields.revenue.type = usd
    expect(() => evaluateBoardFormula(target, input)).toThrowError(
      expect.objectContaining({ code: 'SCHEMA_CHANGED' })
    )
  })

  it('fails closed for partial, cross-tenant, denied and conflicting target rows', () => {
    const rollup = { kind: 'rollup', relation: 'contacts', op: 'count' }
    code(rollup, 'RELATION_UNAVAILABLE', {
      ...input,
      relations: { contacts: { complete: false, targets: [] } },
    })
    code(rollup, 'RELATION_UNAVAILABLE', {
      ...input,
      relations: {
        contacts: {
          complete: true,
          targets: [{ id: 'x', tenantId: 'tenant-b', readable: true, values: {} }],
        },
      },
    })
    code(rollup, 'RELATION_UNAVAILABLE', {
      ...input,
      relations: {
        contacts: {
          complete: true,
          targets: [{ id: 'x', tenantId: 'tenant-a', readable: false, values: {} }],
        },
      },
    })
    code(
      { kind: 'rollup', relation: 'contacts', op: 'sum', field: 'revenue' },
      'INCONSISTENT_DUPLICATE',
      {
        ...input,
        relations: {
          contacts: {
            complete: true,
            targets: [
              {
                id: 'x',
                tenantId: 'tenant-a',
                readable: true,
                values: { revenue: { type: eur, value: '1' } },
              },
              {
                id: 'x',
                tenantId: 'tenant-a',
                readable: true,
                values: { revenue: { type: eur, value: '2' } },
              },
            ],
          },
        },
      }
    )
    code(
      { kind: 'rollup', relation: 'contacts', op: 'sum', field: 'revenue' },
      'FIELD_UNAVAILABLE',
      {
        ...input,
        relations: {
          contacts: {
            complete: true,
            targets: [{ id: 'x', tenantId: 'tenant-a', readable: true, values: {} }],
          },
        },
      }
    )
  })
})

describe('BRD9 bounded dependency graph', () => {
  it('orders both direct and relation target dependencies deterministically', () => {
    const compiled = compileBoardFormula(
      binary('add', field('value'), {
        kind: 'rollup',
        relation: 'contacts',
        op: 'sum',
        field: 'revenue',
      }),
      schema
    )
    expect(compiled.dependencies).toEqual([
      'field:value',
      'relation:contacts',
      'target:["contacts","revenue"]',
    ])
    expect(
      boardFormulaDependencyOrder({
        weighted: ['value', 'rollup'],
        value: [],
        rollup: ['revenue'],
        revenue: [],
      })
    ).toEqual(['revenue', 'rollup', 'value', 'weighted'])
  })

  it('keeps relation and target field boundaries distinct when stable keys contain colons', () => {
    const colonSchema: FormulaSchema = {
      fields: {},
      relations: {
        'a:b': { readable: true, targetFields: { c: { type: eur, readable: true } } },
        a: { readable: true, targetFields: { 'b:c': { type: eur, readable: true } } },
      },
    }
    const expression = binary(
      'add',
      { kind: 'rollup', relation: 'a:b', op: 'sum', field: 'c' },
      { kind: 'rollup', relation: 'a', op: 'sum', field: 'b:c' }
    )
    expect(compileBoardFormula(expression, colonSchema).dependencies).toEqual(
      ['relation:a', 'relation:a:b', 'target:["a","b:c"]', 'target:["a:b","c"]'].sort()
    )
  })

  it('rejects cycles, absent dependencies, too many fields, and over-deep ASTs', () => {
    expect(() => boardFormulaDependencyOrder({ a: ['b'], b: ['a'] })).toThrowError(
      BoardFormulaError
    )
    expect(() => boardFormulaDependencyOrder({ a: ['missing'] })).toThrowError(BoardFormulaError)
    let expression: unknown = lit(bool, true)
    for (let i = 0; i < 17; i += 1) expression = { kind: 'not', operand: expression }
    code(expression, 'FORMULA_BUDGET')
    const fields = Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [`f${index}`, { type: scalar, readable: true }])
    )
    let level: unknown[] = Array.from({ length: 33 }, (_, index) => field(`f${index}`))
    while (level.length > 1) {
      const next: unknown[] = []
      for (let index = 0; index < level.length; index += 2) {
        next.push(
          index + 1 < level.length ? binary('add', level[index], level[index + 1]) : level[index]
        )
      }
      level = next
    }
    const many = level[0]
    code(many, 'DEPENDENCY_BUDGET', input, { fields })
  })
})
