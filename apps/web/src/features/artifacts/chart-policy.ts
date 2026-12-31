/**
 * Chart source policy for the artifact viewer (PPW-104).
 *
 * Port of the reference profile `chartPolicy` from the Wave-1 bundle
 * (`examples/reference-kit/src/validate.ts:64-88`, bundle copy on disk). The Denied list is the
 * security contract of the viewer and is kept verbatim: `url`, `href`, `image`, `expr`,
 * `calculate`, `signal`, `bindFunctions`, `patch`, `on` may appear nowhere in a rendered chart,
 * and `element` may appear nowhere because a binding must not address arbitrary DOM.
 *
 * Like the reference, this is a conservative envelope policy, NOT a substitute for the pinned
 * upstream Vega-Lite schema — the schema pin itself is checked, full schema validation stays
 * server-side where the revision was sealed.
 */

import type { TopLevelSpec } from 'vega-lite'

export type ChartPolicyErrorCode = 'SOURCE_INVALID' | 'PAYLOAD_LIMIT'

export class ChartPolicyError extends Error {
  readonly code: ChartPolicyErrorCode
  readonly path: string

  constructor(code: ChartPolicyErrorCode, message: string, path = '$') {
    super(message)
    this.name = 'ChartPolicyError'
    this.code = code
    this.path = path
  }
}

function fail(code: ChartPolicyErrorCode, message: string, path = '$'): never {
  throw new ChartPolicyError(code, message, path)
}

const DENIED_CHART_FIELDS: readonly string[] = [
  'url',
  'href',
  'image',
  'expr',
  'calculate',
  'signal',
  'bindFunctions',
  'patch',
  'on',
]

const CHART_TOP_LEVEL_FIELDS: readonly string[] = [
  '$schema',
  'data',
  'mark',
  'encoding',
  'params',
  'width',
  'height',
  'title',
  'description',
]

const CHART_DATA_FIELDS: readonly string[] = ['values']

const CHART_PARAM_FIELDS: readonly string[] = ['name', 'select', 'bind', 'value']

const CHART_MARKS: readonly string[] = [
  'bar',
  'line',
  'point',
  'area',
  'arc',
  'rect',
  'tick',
  'circle',
]

/** Current pin for the installed runtime; v5 remains compatible with Vega-Lite 6. */
export const CHART_SCHEMA_PIN = 'https://vega.github.io/schema/vega-lite/v6.json'
/**
 * Closed set of accepted schema pins. `$schema` is inert metadata here — the viewer never
 * fetches it and the Vega loader stays deny-all — so the two hosts agents provably emit for
 * v5/v6 are both pinned (Demo 2026-09-29: the model writes `vega-lite.github.io` as often as
 * the canonical host). Everything else — other versions, other hosts, non-strings — remains
 * a loud SOURCE_INVALID.
 */
const CHART_SCHEMA_PIN_PATTERN =
  /^https:\/\/(?:vega|vega-lite)\.github\.io\/schema\/vega-lite\/v[56]\.json$(?![\s\S])/u

export const CHART_DATA_ROW_LIMIT = 5000
export const CHART_PARAMS_LIMIT = 8
const TEXT_LIMIT = 12000

function isPlainRecord(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('SOURCE_INVALID', 'Expected object', path)
  }
  const proto = Object.getPrototypeOf(value as object)
  if (proto !== Object.prototype && proto !== null) {
    fail('SOURCE_INVALID', 'Expected plain JSON object', path)
  }
  return value as Record<string, unknown>
}

function assertKeys(x: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(x)) {
    if (!allowed.includes(key)) fail('SOURCE_INVALID', `Unknown field: ${key}`, `${path}.${key}`)
  }
}

function assertText(value: unknown, path: string, max = TEXT_LIMIT): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) {
    fail('SOURCE_INVALID', 'Expected non-empty text', path)
  }
  if (value.length > max) {
    fail('PAYLOAD_LIMIT', `Text exceeds ${max} characters; no content was truncated`, path)
  }
}

function assertArray(value: unknown, path: string, max: number): asserts value is unknown[] {
  if (!Array.isArray(value)) fail('SOURCE_INVALID', 'Expected array', path)
  if (value.length > max) {
    fail('PAYLOAD_LIMIT', `Array exceeds ${max} items; no items were dropped`, path)
  }
}

/** Walks a subtree for executable or resource-bearing keys. Rejects the Denied list everywhere. */
function assertNoDeniedFields(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((child, index) => assertNoDeniedFields(child, `${path}[${index}]`))
    return
  }
  if (value === null || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value)) {
    if (DENIED_CHART_FIELDS.includes(key)) {
      fail('SOURCE_INVALID', `Unsupported executable/resource field: ${key}`, `${path}.${key}`)
    }
    if (key === 'element') {
      fail('SOURCE_INVALID', 'Bindings cannot target arbitrary DOM elements', `${path}.${key}`)
    }
    assertNoDeniedFields(child, `${path}.${key}`)
  }
}

export function chartPolicy(input: unknown): void {
  const x = isPlainRecord(input, '$')
  assertKeys(x, CHART_TOP_LEVEL_FIELDS, '$')
  if (!('mark' in x) || !('encoding' in x)) {
    fail('SOURCE_INVALID', 'Chart requires mark and encoding')
  }
  if (x.$schema !== undefined) {
    if (typeof x.$schema !== 'string' || !CHART_SCHEMA_PIN_PATTERN.test(x.$schema)) {
      fail('SOURCE_INVALID', 'Unsupported schema pin')
    }
  }

  const data = isPlainRecord(x.data, '$.data')
  assertKeys(data, CHART_DATA_FIELDS, '$.data')
  assertArray(data.values, '$.data.values', CHART_DATA_ROW_LIMIT)
  for (const [index, row] of data.values.entries()) {
    const path = `$.data.values[${index}]`
    const cell = isPlainRecord(row, path)
    for (const [key, value] of Object.entries(cell)) {
      if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
        fail('SOURCE_INVALID', 'Rows contain scalar values only', `${path}.${key}`)
      }
    }
  }

  const mark = typeof x.mark === 'string' ? x.mark : isPlainRecord(x.mark, '$.mark').type
  if (!CHART_MARKS.includes(String(mark))) fail('SOURCE_INVALID', 'Unsupported mark')

  // Data cell names and strings are data, not instructions — the walk skips `data` and the pin.
  for (const [key, value] of Object.entries(x)) {
    if (key !== 'data' && key !== '$schema') assertNoDeniedFields(value, `$.${key}`)
  }

  if (x.params !== undefined) {
    assertArray(x.params, '$.params', CHART_PARAMS_LIMIT)
    for (const raw of x.params) {
      const param = isPlainRecord(raw, '$.params')
      assertKeys(param, CHART_PARAM_FIELDS, '$.params')
      if (param.name !== undefined) assertText(param.name, '$.params.name', 80)
      if (param.bind !== undefined && param.bind !== 'scales') {
        fail('SOURCE_INVALID', 'Only scale binding is enabled in the reference profile')
      }
    }
  }
}

/**
 * Narrows a source that has already passed `chartPolicy` to the type Vega-Lite compiles. The
 * policy walk proved the object plain, bounded and free of executable fields, so this is the one
 * place the cast lives — call sites must run the policy first, then bridge, never cast directly.
 */
export function asChartSpec(policyPassed: Record<string, unknown>): TopLevelSpec {
  return policyPassed as unknown as TopLevelSpec
}
