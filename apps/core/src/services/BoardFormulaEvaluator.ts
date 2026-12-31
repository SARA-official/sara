import type { BoardNumericUnit } from '@sara/contracts'

/**
 * Pure BRD9 interpreter. The caller resolves tenant and actor permissions before supplying data.
 * Capability descriptors and compiled formulas are request-scoped; never persist or share a
 * compiled formula across principals or access revisions. This module cannot authorize DB rows.
 */
export type FormulaType =
  | BoardNumericUnit
  | { readonly kind: 'hours' }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'text' }
  | { readonly kind: 'date' }

export interface FormulaValue {
  readonly type: FormulaType
  /** Exact decimal text for scalar/hours; integer text for minor units/basis points. */
  readonly value: string | boolean | null
}

export interface FormulaFieldDescriptor {
  readonly type: FormulaType
  /** Derived from current server authorization, never from a saved formula. */
  readonly readable: boolean
  readonly archived?: boolean
}

export interface FormulaRelationDescriptor {
  readonly readable: boolean
  readonly targetFields: Readonly<Record<string, FormulaFieldDescriptor>>
}

export interface FormulaSchema {
  readonly fields: Readonly<Record<string, FormulaFieldDescriptor>>
  readonly relations?: Readonly<Record<string, FormulaRelationDescriptor>>
}

export interface FormulaTarget {
  readonly id: string
  readonly tenantId: string
  /** Derived from current server authorization, never from relation storage alone. */
  readonly readable: boolean
  readonly values: Readonly<Record<string, FormulaValue>>
}

export interface FormulaRelationRows {
  /** False means the caller cannot claim a complete count or aggregate. */
  readonly complete: boolean
  readonly targets: readonly FormulaTarget[]
}

export interface FormulaInput {
  readonly tenantId: string
  readonly fields: Readonly<Record<string, FormulaValue>>
  /** The caller must supply complete, currently authorized target sets. */
  readonly relations?: Readonly<Record<string, FormulaRelationRows>>
}

export type FormulaExpression =
  | { readonly kind: 'literal'; readonly literal: FormulaValue }
  | { readonly kind: 'field'; readonly key: string }
  | { readonly kind: 'not'; readonly operand: FormulaExpression }
  | {
      readonly kind: 'weighted'
      readonly money: FormulaExpression
      readonly probability: FormulaExpression
    }
  | {
      readonly kind:
        | 'add'
        | 'subtract'
        | 'multiply'
        | 'divide'
        | 'eq'
        | 'ne'
        | 'lt'
        | 'lte'
        | 'gt'
        | 'gte'
        | 'and'
        | 'or'
        | 'concat'
      readonly left: FormulaExpression
      readonly right: FormulaExpression
    }
  | {
      readonly kind: 'if'
      readonly condition: FormulaExpression
      readonly then: FormulaExpression
      readonly else: FormulaExpression
    }
  | { readonly kind: 'coalesce'; readonly values: readonly FormulaExpression[] }
  | {
      readonly kind: 'date_diff_days'
      readonly start: FormulaExpression
      readonly end: FormulaExpression
      readonly mode: 'calendar' | 'elapsed'
    }
  | {
      readonly kind: 'rollup'
      readonly relation: string
      readonly op: 'count' | 'sum' | 'avg' | 'min' | 'max'
      readonly field?: string
    }

export interface CompiledFormula {
  readonly expression: FormulaExpression
  readonly resultType: FormulaType
  /** Stable field/relation dependencies; relation target fields have their own qualified key. */
  readonly dependencies: readonly string[]
  /** Types captured at compile time so a later schema edit cannot silently change the result. */
  readonly dependencyTypes: Readonly<Record<string, FormulaType>>
  readonly schema: FormulaSchema
}

export class BoardFormulaError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'BoardFormulaError'
  }
}

const MAX_DEPTH = 16
const MAX_NODES = 200
const MAX_DEPENDENCIES = 32
const MAX_TEXT_LENGTH = 4096
const MAX_NUMERIC_LENGTH = 256
const MAX_ROLLUP_TARGETS = 10_000
const DECIMAL_SCALE = 100_000_000n
function fail(code: string, message: string): never {
  throw new BoardFormulaError(code, message)
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return fail('INVALID_AST', 'Expected an object.')
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    return fail('INVALID_AST', 'Formula data must use plain objects.')
  }
  return value as Record<string, unknown>
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) {
    fail('INVALID_AST', 'Unknown formula property.')
  }
}

function key(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    return fail('INVALID_AST', 'Expected a bounded field or relation key.')
  }
  return value
}

function typeOf(value: unknown): FormulaType {
  const candidate = object(value)
  switch (candidate.kind) {
    case 'scalar':
    case 'hours':
    case 'basis_points':
    case 'boolean':
    case 'text':
    case 'date':
      onlyKeys(candidate, ['kind'])
      return { kind: candidate.kind }
    case 'minor_units': {
      onlyKeys(candidate, ['kind', 'currency', 'scale'])
      if (
        typeof candidate.currency !== 'string' ||
        !/^[A-Z]{3}$/.test(candidate.currency) ||
        !Number.isInteger(candidate.scale) ||
        (candidate.scale as number) < 0 ||
        (candidate.scale as number) > 8
      ) {
        return fail('INVALID_UNIT', 'Currency needs a three-letter code and scale 0..8.')
      }
      return { kind: 'minor_units', currency: candidate.currency, scale: candidate.scale as number }
    }
    default:
      return fail('INVALID_UNIT', 'Unknown formula value type.')
  }
}

function sameType(a: FormulaType, b: FormulaType): boolean {
  return (
    a.kind === b.kind &&
    (a.kind !== 'minor_units' ||
      (b.kind === 'minor_units' && a.currency === b.currency && a.scale === b.scale))
  )
}

function numeric(
  type: FormulaType
): type is Extract<FormulaType, { kind: 'scalar' | 'hours' | 'basis_points' | 'minor_units' }> {
  return ['scalar', 'hours', 'basis_points', 'minor_units'].includes(type.kind)
}

function integer(text: string): bigint {
  if (text.length > MAX_NUMERIC_LENGTH || !/^-?(0|[1-9]\d*)$/.test(text)) {
    return fail('INVALID_NUMBER', 'Expected a bounded exact integer string.')
  }
  return BigInt(text)
}

function scaleOf(type: FormulaType): bigint {
  return type.kind === 'basis_points'
    ? 10_000n
    : type.kind === 'scalar' || type.kind === 'hours'
      ? DECIMAL_SCALE
      : 1n
}

function decimal(text: string): bigint {
  if (text.length > MAX_NUMERIC_LENGTH)
    return fail('INVALID_NUMBER', 'Decimal exceeds input limit.')
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d{1,8}))?$/.exec(text)
  if (!match) return fail('INVALID_NUMBER', 'Expected an exact decimal with at most eight places.')
  const magnitude = BigInt(match[2]) * DECIMAL_SCALE + BigInt((match[3] ?? '').padEnd(8, '0'))
  return match[1] === '-' ? -magnitude : magnitude
}

function numericValue(value: FormulaValue): bigint {
  if (typeof value.value !== 'string' || !numeric(value.type)) {
    return fail('INVALID_VALUE', 'Expected a numeric value.')
  }
  return value.type.kind === 'scalar' || value.type.kind === 'hours'
    ? decimal(value.value)
    : integer(value.value)
}

function numericText(value: bigint, type: FormulaType): string {
  if (type.kind !== 'scalar' && type.kind !== 'hours') return value.toString()
  const sign = value < 0n ? '-' : ''
  const digits = (value < 0n ? -value : value).toString().padStart(9, '0')
  const fraction = digits.slice(-8).replace(/0+$/, '')
  return `${sign}${digits.slice(0, -8)}${fraction ? `.${fraction}` : ''}`
}

function roundDivide(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) return fail('DIVISION_BY_ZERO', 'Formula divided by zero.')
  const negative = numerator < 0n !== denominator < 0n
  const n = numerator < 0n ? -numerator : numerator
  const d = denominator < 0n ? -denominator : denominator
  const quotient = n / d + (2n * (n % d) >= d ? 1n : 0n)
  return negative ? -quotient : quotient
}

function dateMillis(text: string, mode: 'calendar' | 'elapsed'): number {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text)
  const instant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(text)
  if ((!dateOnly && !instant) || (mode === 'elapsed' && !instant)) {
    return fail('INVALID_DATE', 'Expected an ISO date or UTC instant for the selected mode.')
  }
  const millis = Date.parse(text)
  if (
    !Number.isFinite(millis) ||
    new Date(millis).toISOString().slice(0, 10) !== text.slice(0, 10)
  ) {
    return fail('INVALID_DATE', 'Invalid calendar date.')
  }
  return millis
}

function checkedValue(value: unknown, expected?: FormulaType): FormulaValue {
  const candidate = object(value)
  onlyKeys(candidate, ['type', 'value'])
  const type = typeOf(candidate.type)
  if (expected && !sameType(type, expected))
    return fail('UNIT_MISMATCH', 'Value type differs from field type.')
  const data = candidate.value
  if (data !== null) {
    if (numeric(type)) {
      numericValue({ type, value: data as string | boolean })
    } else if (type.kind === 'boolean') {
      if (typeof data !== 'boolean') return fail('INVALID_VALUE', 'Expected a boolean.')
    } else if (type.kind === 'text') {
      if (typeof data !== 'string' || data.length > MAX_TEXT_LENGTH) {
        return fail('TEXT_LIMIT', 'Text exceeds the formula output limit.')
      }
    } else if (typeof data !== 'string') {
      return fail('INVALID_DATE', 'Expected an ISO date or UTC instant.')
    } else {
      dateMillis(data, 'calendar')
    }
  }
  return { type, value: data as string | boolean | null }
}

function arithmeticType(kind: string, left: FormulaType, right: FormulaType): FormulaType {
  if (!numeric(left) || !numeric(right))
    return fail('UNIT_MISMATCH', 'Arithmetic needs numeric values.')
  if (kind === 'add' || kind === 'subtract') {
    if (!sameType(left, right))
      return fail('UNIT_MISMATCH', 'Addition and subtraction need matching units.')
    return left
  }
  if (kind === 'multiply') {
    if (left.kind === 'basis_points' && right.kind !== 'basis_points') return right
    if (right.kind === 'basis_points' && left.kind !== 'basis_points') return left
    if (left.kind === 'scalar') return right
    if (right.kind === 'scalar') return left
  } else {
    if (right.kind === 'scalar') return left
    if (sameType(left, right)) return { kind: 'scalar' }
  }
  return fail('UNIT_MISMATCH', 'Unsupported unit combination for multiplication or division.')
}

/** Validates untrusted AST data and current caller-supplied capability descriptors. */
export function compileBoardFormula(expression: unknown, schema: FormulaSchema): CompiledFormula {
  let nodes = 0
  const dependencies = new Set<string>()
  const dependencyTypes: Record<string, FormulaType> = Object.create(null) as Record<
    string,
    FormulaType
  >
  const addDependency = (dependency: string): void => {
    dependencies.add(dependency)
    if (dependencies.size > MAX_DEPENDENCIES)
      fail('DEPENDENCY_BUDGET', 'Too many formula dependencies.')
  }
  const parse = (
    input: unknown,
    depth: number
  ): { expression: FormulaExpression; type: FormulaType } => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH)
      fail('FORMULA_BUDGET', 'Formula depth or node limit exceeded.')
    const node = object(input)
    const child = (value: unknown) => parse(value, depth + 1)
    switch (node.kind) {
      case 'literal': {
        onlyKeys(node, ['kind', 'literal'])
        const literal = checkedValue(node.literal)
        return { expression: { kind: 'literal', literal }, type: literal.type }
      }
      case 'field': {
        onlyKeys(node, ['kind', 'key'])
        const fieldKey = key(node.key)
        const descriptor = schema.fields[fieldKey]
        if (!descriptor || !descriptor.readable || descriptor.archived) {
          return fail('FIELD_UNAVAILABLE', 'Formula source field is unavailable.')
        }
        const type = typeOf(descriptor.type)
        addDependency(`field:${fieldKey}`)
        dependencyTypes[JSON.stringify(['field', fieldKey])] = type
        return { expression: { kind: 'field', key: fieldKey }, type }
      }
      case 'not': {
        onlyKeys(node, ['kind', 'operand'])
        const operand = child(node.operand)
        if (operand.type.kind !== 'boolean') return fail('UNIT_MISMATCH', 'Not needs a boolean.')
        return {
          expression: { kind: 'not', operand: operand.expression },
          type: { kind: 'boolean' },
        }
      }
      case 'weighted': {
        onlyKeys(node, ['kind', 'money', 'probability'])
        const money = child(node.money)
        const probability = child(node.probability)
        if (money.type.kind !== 'minor_units' || probability.type.kind !== 'basis_points') {
          return fail('UNIT_MISMATCH', 'Weighted value needs money and probability basis points.')
        }
        return {
          expression: {
            kind: 'weighted',
            money: money.expression,
            probability: probability.expression,
          },
          type: money.type,
        }
      }
      case 'add':
      case 'subtract':
      case 'multiply':
      case 'divide':
      case 'eq':
      case 'ne':
      case 'lt':
      case 'lte':
      case 'gt':
      case 'gte':
      case 'and':
      case 'or':
      case 'concat': {
        onlyKeys(node, ['kind', 'left', 'right'])
        const left = child(node.left)
        const right = child(node.right)
        let type: FormulaType
        if (['add', 'subtract', 'multiply', 'divide'].includes(node.kind)) {
          type = arithmeticType(node.kind, left.type, right.type)
        } else if (node.kind === 'and' || node.kind === 'or') {
          if (left.type.kind !== 'boolean' || right.type.kind !== 'boolean') {
            return fail('UNIT_MISMATCH', 'Boolean operators need booleans.')
          }
          type = { kind: 'boolean' }
        } else if (node.kind === 'concat') {
          if (left.type.kind !== 'text' || right.type.kind !== 'text') {
            return fail('UNIT_MISMATCH', 'Concat needs text.')
          }
          type = { kind: 'text' }
        } else {
          if (
            !sameType(left.type, right.type) ||
            (['lt', 'lte', 'gt', 'gte'].includes(node.kind) && left.type.kind === 'boolean')
          ) {
            return fail('UNIT_MISMATCH', 'Comparison needs compatible ordered values.')
          }
          type = { kind: 'boolean' }
        }
        return {
          expression: { kind: node.kind, left: left.expression, right: right.expression },
          type,
        }
      }
      case 'if': {
        onlyKeys(node, ['kind', 'condition', 'then', 'else'])
        const condition = child(node.condition)
        const then = child(node.then)
        const otherwise = child(node.else)
        if (condition.type.kind !== 'boolean' || !sameType(then.type, otherwise.type)) {
          return fail('UNIT_MISMATCH', 'If needs a boolean condition and equal branch types.')
        }
        return {
          expression: {
            kind: 'if',
            condition: condition.expression,
            then: then.expression,
            else: otherwise.expression,
          },
          type: then.type,
        }
      }
      case 'coalesce': {
        onlyKeys(node, ['kind', 'values'])
        if (
          !Array.isArray(node.values) ||
          node.values.length < 2 ||
          node.values.length > MAX_NODES
        ) {
          return fail('INVALID_AST', 'Coalesce needs two or more values.')
        }
        const values = node.values.map((value) => child(value))
        const type = values[0].type
        if (values.some((value) => !sameType(value.type, type))) {
          return fail('UNIT_MISMATCH', 'Coalesce needs matching value types.')
        }
        return {
          expression: { kind: 'coalesce', values: values.map((value) => value.expression) },
          type,
        }
      }
      case 'date_diff_days': {
        onlyKeys(node, ['kind', 'start', 'end', 'mode'])
        const start = child(node.start)
        const end = child(node.end)
        if (
          start.type.kind !== 'date' ||
          end.type.kind !== 'date' ||
          (node.mode !== 'calendar' && node.mode !== 'elapsed')
        ) {
          return fail('UNIT_MISMATCH', 'Date difference needs dates and an explicit mode.')
        }
        return {
          expression: {
            kind: 'date_diff_days',
            start: start.expression,
            end: end.expression,
            mode: node.mode,
          },
          type: { kind: 'scalar' },
        }
      }
      case 'rollup': {
        onlyKeys(node, ['kind', 'relation', 'op', 'field'])
        const relation = key(node.relation)
        const descriptor = schema.relations?.[relation]
        if (!descriptor || !descriptor.readable)
          return fail('RELATION_UNAVAILABLE', 'Relation is unavailable.')
        if (
          node.op !== 'count' &&
          node.op !== 'sum' &&
          node.op !== 'avg' &&
          node.op !== 'min' &&
          node.op !== 'max'
        ) {
          return fail('INVALID_AST', 'Unknown rollup operation.')
        }
        addDependency(`relation:${relation}`)
        if (node.op === 'count') {
          if (node.field !== undefined)
            return fail('INVALID_AST', 'Count does not take a target field.')
          return { expression: { kind: 'rollup', relation, op: 'count' }, type: { kind: 'scalar' } }
        }
        const field = key(node.field)
        const target = descriptor.targetFields[field]
        if (!target || !target.readable || target.archived) {
          return fail('FIELD_UNAVAILABLE', 'Rollup target field is unavailable.')
        }
        const type = typeOf(target.type)
        if (!numeric(type))
          return fail('UNIT_MISMATCH', 'Numeric rollup needs a numeric target field.')
        addDependency(`target:${JSON.stringify([relation, field])}`)
        dependencyTypes[JSON.stringify(['target', relation, field])] = type
        return { expression: { kind: 'rollup', relation, field, op: node.op }, type }
      }
      default:
        return fail('INVALID_AST', 'Unknown formula operator.')
    }
  }
  const parsed = parse(expression, 0)
  return {
    expression: parsed.expression,
    resultType: parsed.type,
    dependencies: [...dependencies].sort(),
    dependencyTypes,
    schema,
  }
}

function result(type: FormulaType, value: string | boolean | null): FormulaValue {
  return { type, value }
}

function compare(left: FormulaValue, right: FormulaValue): number {
  if (numeric(left.type)) {
    const a = numericValue(left)
    const b = numericValue(right)
    return a < b ? -1 : a > b ? 1 : 0
  }
  if (left.type.kind === 'date') {
    const a = dateMillis(left.value as string, 'calendar')
    const b = dateMillis(right.value as string, 'calendar')
    return a < b ? -1 : a > b ? 1 : 0
  }
  if (left.value === right.value) return 0
  return String(left.value) < String(right.value) ? -1 : 1
}

function rollup(
  node: Extract<FormulaExpression, { kind: 'rollup' }>,
  type: FormulaType,
  input: FormulaInput,
  schema: FormulaSchema
): FormulaValue {
  const rows = input.relations?.[node.relation]
  const descriptor = schema.relations?.[node.relation]
  if (!rows || !rows.complete || !descriptor?.readable) {
    return fail('RELATION_UNAVAILABLE', 'Complete authorized relation targets are required.')
  }
  if (rows.targets.length > MAX_ROLLUP_TARGETS)
    return fail('ROLLUP_BUDGET', 'Too many relation targets.')
  const distinct = new Map<string, FormulaTarget>()
  for (const target of rows.targets) {
    if (
      !target.readable ||
      target.tenantId !== input.tenantId ||
      typeof target.id !== 'string' ||
      target.id.length === 0 ||
      target.id.length > 128
    ) {
      return fail('RELATION_UNAVAILABLE', 'Relation target is outside current authorization.')
    }
    const previous = distinct.get(target.id)
    if (
      previous &&
      node.op !== 'count' &&
      JSON.stringify(previous.values[node.field as string]) !==
        JSON.stringify(target.values[node.field as string])
    ) {
      return fail('INCONSISTENT_DUPLICATE', 'Duplicate target identity has conflicting values.')
    }
    distinct.set(target.id, target)
  }
  if (node.op === 'count') return result(type, String(distinct.size))
  const field = node.field as string
  const fieldType = descriptor.targetFields[field]?.type
  if (
    !fieldType ||
    !descriptor.targetFields[field].readable ||
    descriptor.targetFields[field].archived
  ) {
    return fail('FIELD_UNAVAILABLE', 'Rollup target field is unavailable.')
  }
  const values: bigint[] = []
  for (const target of distinct.values()) {
    if (!Object.prototype.hasOwnProperty.call(target.values, field)) {
      return fail('FIELD_UNAVAILABLE', 'Rollup target value is unavailable.')
    }
    const value = checkedValue(target.values[field], fieldType)
    if (value.value !== null) values.push(numericValue(value))
  }
  if (values.length === 0) return result(type, null)
  let value: bigint
  switch (node.op) {
    case 'sum':
      value = values.reduce((sum, current) => sum + current, 0n)
      break
    case 'avg':
      value = roundDivide(
        values.reduce((sum, current) => sum + current, 0n),
        BigInt(values.length)
      )
      break
    case 'min':
      value = values.reduce((a, b) => (a < b ? a : b))
      break
    case 'max':
      value = values.reduce((a, b) => (a > b ? a : b))
      break
  }
  return result(type, numericText(value, type))
}

/** Evaluates a validated AST with current caller-supplied values and authorization metadata. */
export function evaluateBoardFormula(compiled: CompiledFormula, input: FormulaInput): FormulaValue {
  // Check every dependency, including lazy branches, against this request's capability metadata.
  const assertCapabilities = (node: FormulaExpression): void => {
    switch (node.kind) {
      case 'field': {
        const descriptor = compiled.schema.fields[node.key]
        if (!descriptor?.readable || descriptor.archived) {
          fail('FIELD_UNAVAILABLE', 'Formula source field is unavailable.')
        }
        const expected = compiled.dependencyTypes[JSON.stringify(['field', node.key])]
        if (!expected || !sameType(typeOf(descriptor.type), expected)) {
          fail('SCHEMA_CHANGED', 'Formula source field type changed after compilation.')
        }
        return
      }
      case 'rollup': {
        const relation = compiled.schema.relations?.[node.relation]
        if (!relation?.readable) fail('RELATION_UNAVAILABLE', 'Relation is unavailable.')
        if (node.field !== undefined) {
          const target = relation.targetFields[node.field]
          if (!target?.readable || target.archived) {
            fail('FIELD_UNAVAILABLE', 'Rollup target field is unavailable.')
          }
          const expected =
            compiled.dependencyTypes[JSON.stringify(['target', node.relation, node.field])]
          if (!expected || !sameType(typeOf(target.type), expected)) {
            fail('SCHEMA_CHANGED', 'Rollup target field type changed after compilation.')
          }
        }
        return
      }
      case 'literal':
        return
      case 'not':
        assertCapabilities(node.operand)
        return
      case 'weighted':
        assertCapabilities(node.money)
        assertCapabilities(node.probability)
        return
      case 'if':
        assertCapabilities(node.condition)
        assertCapabilities(node.then)
        assertCapabilities(node.else)
        return
      case 'coalesce':
        node.values.forEach(assertCapabilities)
        return
      case 'date_diff_days':
        assertCapabilities(node.start)
        assertCapabilities(node.end)
        return
      default:
        assertCapabilities(node.left)
        assertCapabilities(node.right)
    }
  }
  assertCapabilities(compiled.expression)
  const evaluate = (node: FormulaExpression): FormulaValue => {
    switch (node.kind) {
      case 'literal':
        return node.literal
      case 'field': {
        const descriptor = compiled.schema.fields[node.key]
        if (
          !descriptor?.readable ||
          descriptor.archived ||
          !Object.prototype.hasOwnProperty.call(input.fields, node.key)
        ) {
          return fail('FIELD_UNAVAILABLE', 'Formula source field is unavailable.')
        }
        return checkedValue(input.fields[node.key], descriptor.type)
      }
      case 'rollup': {
        const descriptor = compiled.schema.relations?.[node.relation]
        const type =
          node.op === 'count'
            ? ({ kind: 'scalar' } as const)
            : descriptor?.targetFields[node.field as string]?.type
        if (!type) return fail('FIELD_UNAVAILABLE', 'Rollup target field is unavailable.')
        return rollup(node, type, input, compiled.schema)
      }
      case 'weighted': {
        const money = evaluate(node.money)
        const probability = evaluate(node.probability)
        if (money.value === null || probability.value === null) return result(money.type, null)
        const basisPoints = numericValue(probability)
        if (basisPoints < 0n || basisPoints > 10_000n) {
          return fail(
            'PROBABILITY_RANGE',
            'Weighted probability must be within 0..10000 basis points.'
          )
        }
        return result(
          money.type,
          roundDivide(numericValue(money) * basisPoints, 10_000n).toString()
        )
      }
      case 'not': {
        const operand = evaluate(node.operand)
        return result({ kind: 'boolean' }, operand.value === null ? null : !operand.value)
      }
      case 'if': {
        const condition = evaluate(node.condition)
        if (condition.value === null) return result(compiledType(node.then, compiled.schema), null)
        return evaluate(condition.value ? node.then : node.else)
      }
      case 'coalesce': {
        for (const expression of node.values) {
          const value = evaluate(expression)
          if (value.value !== null) return value
        }
        return result(compiledType(node.values[0], compiled.schema), null)
      }
      case 'date_diff_days': {
        const start = evaluate(node.start)
        const end = evaluate(node.end)
        if (start.value === null || end.value === null) return result({ kind: 'scalar' }, null)
        const a = dateMillis(start.value as string, node.mode)
        const b = dateMillis(end.value as string, node.mode)
        const days =
          node.mode === 'calendar'
            ? (Date.parse(new Date(b).toISOString().slice(0, 10)) -
                Date.parse(new Date(a).toISOString().slice(0, 10))) /
              86_400_000
            : Math.trunc((b - a) / 86_400_000)
        return result({ kind: 'scalar' }, String(days))
      }
      default: {
        const left = evaluate(node.left)
        const right = evaluate(node.right)
        const type = ['add', 'subtract', 'multiply', 'divide'].includes(node.kind)
          ? arithmeticType(node.kind, left.type, right.type)
          : node.kind === 'concat'
            ? ({ kind: 'text' } as const)
            : ({ kind: 'boolean' } as const)
        if (left.value === null || right.value === null) return result(type, null)
        if (node.kind === 'and') return result(type, left.value === true && right.value === true)
        if (node.kind === 'or') return result(type, left.value === true || right.value === true)
        if (node.kind === 'concat') {
          const combined = `${left.value}${right.value}`
          if (combined.length > MAX_TEXT_LENGTH)
            return fail('TEXT_LIMIT', 'Formula text output exceeds limit.')
          return result(type, combined)
        }
        if (['eq', 'ne', 'lt', 'lte', 'gt', 'gte'].includes(node.kind)) {
          const ordering = compare(left, right)
          const comparisons: Record<string, boolean> = {
            eq: ordering === 0,
            ne: ordering !== 0,
            lt: ordering < 0,
            lte: ordering <= 0,
            gt: ordering > 0,
            gte: ordering >= 0,
          }
          return result(type, comparisons[node.kind])
        }
        const a = numericValue(left)
        const b = numericValue(right)
        let value: bigint
        if (node.kind === 'add') value = a + b
        else if (node.kind === 'subtract') value = a - b
        else if (node.kind === 'multiply') {
          value = roundDivide(a * b * scaleOf(type), scaleOf(left.type) * scaleOf(right.type))
        } else {
          value = roundDivide(a * scaleOf(right.type) * scaleOf(type), b * scaleOf(left.type))
        }
        return result(type, numericText(value, type))
      }
    }
  }
  return evaluate(compiled.expression)
}

/** Internal type lookup for typed null results on lazy branches. */
function compiledType(node: FormulaExpression, schema: FormulaSchema): FormulaType {
  switch (node.kind) {
    case 'literal':
      return node.literal.type
    case 'field':
      return schema.fields[node.key].type
    case 'rollup':
      return node.op === 'count'
        ? { kind: 'scalar' }
        : (schema.relations?.[node.relation]?.targetFields[node.field as string]?.type ??
            fail('FIELD_UNAVAILABLE', 'Missing target field.'))
    case 'not':
    case 'and':
    case 'or':
    case 'eq':
    case 'ne':
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte':
      return { kind: 'boolean' }
    case 'weighted':
      return compiledType(node.money, schema)
    case 'concat':
      return { kind: 'text' }
    case 'date_diff_days':
      return { kind: 'scalar' }
    case 'if':
      return compiledType(node.then, schema)
    case 'coalesce':
      return compiledType(node.values[0], schema)
    case 'add':
    case 'subtract':
    case 'multiply':
    case 'divide':
      return arithmeticType(
        node.kind,
        compiledType(node.left, schema),
        compiledType(node.right, schema)
      )
  }
}

/** Includes relation-to-target edges supplied by the caller as ordinary field keys. */
export function boardFormulaDependencyOrder(
  graph: Readonly<Record<string, readonly string[]>>
): readonly string[] {
  const names = Object.keys(graph)
  if (names.length > MAX_NODES) return fail('DEPENDENCY_BUDGET', 'Too many derived fields.')
  const complete = new Set<string>()
  const active = new Set<string>()
  const order: string[] = []
  const visit = (name: string, depth: number): void => {
    if (depth > MAX_NODES) fail('DEPENDENCY_BUDGET', 'Dependency graph is too deep.')
    if (active.has(name)) fail('FORMULA_CYCLE', 'Derived fields contain a cycle.')
    if (complete.has(name)) return
    if (!Object.prototype.hasOwnProperty.call(graph, name))
      fail('MISSING_DEPENDENCY', 'Derived field is missing.')
    const edges = graph[name]
    if (edges.length > MAX_DEPENDENCIES)
      fail('DEPENDENCY_BUDGET', 'Too many dependencies for one field.')
    active.add(name)
    for (const dependency of edges) visit(dependency, depth + 1)
    active.delete(name)
    complete.add(name)
    order.push(name)
  }
  for (const name of names.sort()) visit(name, 0)
  return order
}
