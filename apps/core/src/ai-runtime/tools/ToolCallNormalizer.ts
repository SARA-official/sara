import * as crypto from 'crypto'
import { normalizeLegacyToolName } from '@sara/contracts'
import type { SaraToolCall } from '../messages'
import { z } from 'zod'
import { repairToolArgumentsJson } from './ToolArgumentJsonRepair'
import { readsBeforeLostCall } from './readsBeforeLostCall'
import { fieldTakesKind, typedReference, wordsOfKind } from './referenceKinds'
import { unambiguousRead } from './unambiguousRead'

/**
 * Issue 2078. The provider stopped at the output-token limit while it was still writing tool
 * calls. The arguments of such a call are incomplete by construction: whatever arrived is a
 * prefix of what the model meant to send. This code is the one stable name for that state; the
 * canonical loop refuses a call carrying it before any executor runs. A complete chat reply
 * may be recovered separately; incomplete write arguments remain refused.
 */
export const PROVIDER_OUTPUT_TRUNCATED = 'PROVIDER_OUTPUT_TRUNCATED' as const

/**
 * What the model reads on its next turn. It names the cause in plain words and says what to do,
 * because a generic "arguments invalid" sends the model looking for a schema mistake it did not
 * make.
 */
export const PROVIDER_OUTPUT_TRUNCATED_MESSAGE =
  'PROVIDER_OUTPUT_TRUNCATED: your previous output was cut at the output limit, so this tool call ' +
  'arrived incomplete and was not executed. Send the tool call again, shorter or split into ' +
  'several smaller calls.'

export interface ToolCallNormalizationOptions {
  /** True when the provider reported that this response stopped at the output-token limit. */
  outputTruncated?: boolean
}

export interface ToolCallNormalizationError {
  code: 'TOOL_ARGUMENTS_INVALID_JSON' | typeof PROVIDER_OUTPUT_TRUNCATED
  tool_call_id: string
  tool_name: string
  message: string
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function argumentAtPath(value: unknown, path: readonly PropertyKey[]): unknown {
  return path.reduce<unknown>((current, key) =>
    current !== null && typeof current === 'object'
      ? (current as Record<PropertyKey, unknown>)[key] : undefined, value)
}

/** Report representation only, never source text or secrets. */
export function toolArgumentForm(value: unknown, path: readonly PropertyKey[]): string {
  const argument = argumentAtPath(value, path)
  return argument === undefined ? 'missing' : argument === null ? 'null'
    : Array.isArray(argument) ? 'array' : typeof argument
}

type SchemaNode = { required?: string[]; $ref?: string; $defs?: Record<string, SchemaNode>; properties?: Record<string, SchemaNode>; items?: SchemaNode; anyOf?: SchemaNode[]; oneOf?: SchemaNode[]; const?: unknown }

/** Where a rejected argument sits, in the schema's own words. A program can pass source text as a value and also as a
 * field name, and neither may return in a message without its source. So only declared names are ever printed. */
export function declaredPlace(schema: unknown, path: readonly PropertyKey[], input: unknown) {
  let node = schema as SchemaNode | undefined, value = input
  const definitions = node?.$defs ?? {}
  const flat = (option: SchemaNode | undefined): SchemaNode[] => {
    const own = option?.$ref ? definitions[option.$ref.replace('#/$defs/', '')] : option
    const options = own?.oneOf ?? own?.anyOf
    return options ? options.flatMap(flat) : own ? [own] : []
  }
  const branch = () => {
    const options = flat(node)
    const fits = (option: SchemaNode) => Object.entries(option.properties ?? {}).every(([key, field]) => {
      const given = (value as Record<string, unknown> | undefined)?.[key]
      return field.const === undefined || field.const === given || given === undefined && !option.required?.includes(key)
    })
    const discriminated = options.some(option => option.properties?.domain?.const !== undefined)
    node = options.length === 1 ? options[0]
      : options.find(option => option.properties && fits(option))
        ?? (discriminated ? undefined : options.find(option => option.items))
  }
  const place: string[] = []
  branch()
  for (const key of path) {
    node = typeof key === 'number' ? node?.items : node?.properties && Object.hasOwn(node.properties, key) ? node.properties[String(key)] : undefined
    if (!node) break
    place.push(String(key))
    value = (value as Record<PropertyKey, unknown> | undefined)?.[key]
    branch()
  }
  return { place: place.join('.'), allowed: node?.properties ? Object.keys(node.properties).join(', ') : '' }
}

/** Surface container type failures at their real path, including inside a union.
 * Zod may also apply an array length check to text; that is not a string limit.
 */
export function toolArgumentDiagnosticIssues(issues: readonly z.ZodIssue[], payload: unknown): z.ZodIssue[] {
  const flatten = (items: readonly z.ZodIssue[]): z.ZodIssue[] => items.flatMap(issue =>
    issue.code === 'invalid_union' ? flatten(issue.errors.flat()) : [issue])
  const containerText = (issue: z.ZodIssue) => issue.code === 'invalid_type' &&
    ['array', 'object', 'record'].includes(issue.expected) && typeof argumentAtPath(payload, issue.path) === 'string'
  const clean = (items: readonly z.ZodIssue[]): z.ZodIssue[] => {
    const typePaths = items.filter(issue => issue.code === 'invalid_type').map(issue => issue.path)
    return items.filter(issue => !((issue.code === 'too_big' || issue.code === 'too_small') &&
      typePaths.some(path => samePath(path, issue.path))))
      .map(issue => issue.code === 'invalid_union' ? { ...issue, errors: issue.errors.map(clean) } : issue)
  }
  const expanded = clean(issues).flatMap(issue => issue.code === 'invalid_union'
    ? [...flatten([issue]).filter(containerText), issue] : [issue])
  // Retain the union's other diagnostics: a representation hint does not assert that
  // required fields, unknown keys or competing branches have already been resolved.
  return expanded.filter((issue, index) => expanded.findIndex(other => other.code === issue.code &&
    samePath(other.path, issue.path) && toolArgumentExpectedForm(other) === toolArgumentExpectedForm(issue)) === index)
}

/** Describe the existing validator's expected form without inventing a value or default. */
export function toolArgumentExpectedForm(issue: z.ZodIssue, payload?: unknown): string {
  if (issue.code === 'invalid_type' && ['array', 'object', 'record'].includes(issue.expected) &&
      typeof argumentAtPath(payload, issue.path) === 'string') {
    const text = argumentAtPath(payload, issue.path) as string
    const native = issue.expected === 'array' ? 'an array' : 'an object'
    try { JSON.parse(text) } catch (error) {
      // V8 sometimes gives only a source excerpt for an unexpected token. Never print it.
      // Locate the first prefix that already contains that token, in UTF-16 offsets like JSON.parse.
      const message = error instanceof SyntaxError ? error.message : ''
      const found = / at position (\d+)(?: |$)/u.exec(message)
      let position = found ? Number(found[1]) : text.length
      if (!found && message.startsWith('Unexpected token ')) {
        let start = 0
        while (start < position) {
          const mid = Math.floor((start + position) / 2)
          try { JSON.parse(text.slice(0, mid + 1)) } catch (part) {
            if (part instanceof SyntaxError && part.message.startsWith('Unexpected token ')) {
              position = mid
              continue
            }
          }
          start = mid + 1
        }
      }
      return native + ' because the text is not valid JSON at position ' + position
    }
    return native + ' with all fields intact'
  }
  if (issue.code === 'invalid_type') return issue.expected === 'record' ? 'an object' : issue.expected
  if (issue.code === 'invalid_value') {
    return issue.values.map((value) => JSON.stringify(value) ?? String(value)).join(' or ')
  }
  // A pattern says nothing to its reader. The schema names the form, or the pattern itself is shown.
  if (issue.code === 'invalid_format' && issue.format === 'regex')
    return issue.message.startsWith('Invalid string') ? `text matching ${issue.pattern}` : issue.message
  if (issue.code === 'invalid_format' && issue.format === 'uuid') {
    const typed = typedReference.exec(String(argumentAtPath(payload, issue.path) ?? '').trim())
    const field = issue.path.findLast(part => typeof part === 'string')
    if (typed && typeof field === 'string') {
      const wanted = field.replace(/(?:^|_)ids?$/u, '').replaceAll('_', ' ')
      return `the reference of ${wanted ? `the ${wanted}` : 'the entry this field names'}, not of a ${typed[1]!.replaceAll('_', ' ')}`
    }
    return 'the exact sign shown for this entry'
  }
  if (issue.code === 'invalid_format' && issue.format === 'datetime')
    return issue.pattern === z.regexes.datetime({ offset: true }).toString()
      ? 'valid datetime with offset, for example 2026-03-01T00:00:00+01:00'
      : 'valid datetime in UTC, for example 2026-03-01T00:00:00Z'
  if (issue.code === 'invalid_format') return `valid ${issue.format}`
  if (issue.code === 'unrecognized_keys') return 'only declared fields'
  if (issue.code === 'invalid_union') return 'one complete form from the tool description'
  return issue.message
}

function replaceArgumentAtPath(value: unknown, path: readonly PropertyKey[], replacement: unknown): unknown {
  if (!path.length) return replacement
  const [key, ...rest] = path
  const result = Array.isArray(value) ? [...value] : { ...asRecord(value) }
  ;(result as unknown as Record<PropertyKey, unknown>)[key] = replaceArgumentAtPath(
    argumentAtPath(value, [key]), rest, replacement)
  return result
}

function argumentKey(part: PropertyKey): string {
  return String(part).replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()
}

function authorityArgumentKey(key: string): boolean {
  return /(?:^|_)(?:tenant|user|actor|thread|session|run|turn|capability|capabilities|version|provider|model|auth|authorization|credential|credentials|secret|token|fence)(?:_|$)/u.test(key) ||
    key.startsWith('expected_') || key.startsWith('observed_current')
}

export function protectedArgumentPath(path: readonly PropertyKey[]): boolean {
  return !path.length || path.some((part, index) => {
    if (typeof part === 'symbol') return true
    const key = argumentKey(part)
    return ['__proto__', 'constructor', 'prototype', 'reply_to_user_message_ids'].includes(key) ||
      (index === 0 && ['domain', 'tool', 'tool_name', 'tool_call_id', 'function', 'arguments', 'type', 'schema'].includes(key)) ||
      /(?:^|_)(?:id|ids|ref|refs|reference|references)(?:_|$)/u.test(key) || authorityArgumentKey(key)
  })
}

export interface ToolArgumentEnumIssue {
  path: readonly PropertyKey[]
  supplied: unknown
  allowedValues: readonly string[]
}

type SchemaRepair = { kind: string; detail: string }

/** Server-loaded issued-cursor receipts; never read from model or HTTP arguments. */
export interface IssuedEmailContinuation {
  token: string
  arguments: unknown[]
  /** Verified issuance was a structured literal-word query, without a prose question. */
  literalQuery?: boolean
}

function restoreEmailContinuation(payload: unknown, schema: z.ZodType, issued: IssuedEmailContinuation | undefined,
  repairs: SchemaRepair[] | undefined): unknown {
  const root = asRecord(payload)
  if (!issued || root.email_cursor !== issued.token || (root.domain !== undefined && root.domain !== 'email')) return payload
  const sources = issued.arguments.map(value => schema.safeParse(value)).filter(result => result.success)
    .map(result => {
      const { email_cursor: _cursor, status_message: _display, ...selectors } = asRecord(result.data)
      return selectors
    }).filter(source => source.domain === 'email')
  // A repeated opaque receipt must still identify one original selector set.
  if (!sources.length || sources.some(source => JSON.stringify(source) !== JSON.stringify(sources[0]))) return payload
  const restored: Array<readonly PropertyKey[]> = []
  const fill = (current: unknown, original: unknown, path: readonly PropertyKey[]): unknown => {
    if (Array.isArray(current) && Array.isArray(original)) {
      return current.length === original.length ? current.map((value, index) => fill(value, original[index], [...path, index])) : current
    }
    if (!current || typeof current !== 'object' || Array.isArray(current) ||
        !original || typeof original !== 'object' || Array.isArray(original)) return current
    const result = { ...current } as Record<string, unknown>
    for (const [key, value] of Object.entries(original)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) continue
      if (!Object.hasOwn(result, key) || result[key] === undefined) {
        result[key] = structuredClone(value); restored.push([...path, key])
      } else result[key] = fill(result[key], value, [...path, key])
    }
    return result
  }
  let current = root
  // A data.query literal predicate has no prose question. A native continuation may
  // repeat the user request as display context; only an authenticated issuance with
  // the exact same native selectors proves that this is the same literal query.
  if (issued.literalQuery && sources[0]!.question === undefined &&
      Array.isArray(sources[0]!.topic_terms) && sources[0]!.topic_terms.length > 0 &&
      typeof root.question === 'string') {
    const { question: _question, email_cursor: _cursor, status_message: _display, ...selectors } = root
    const parsed = schema.safeParse(selectors)
    if (parsed.success && JSON.stringify(parsed.data) === JSON.stringify(sources[0])) {
      const { question: _context, ...native } = root
      current = native
      repairs?.push({ kind: 'email_cursor_literal_query_context',
        detail: 'Continued the authenticated structured literal-word query with its original selectors; prose question context does not replace its exact text predicate. Coverage, scope and cursor remain unchanged.' })
    }
  }
  const result = fill(current, sources[0], [])
  if (!restored.length) return current
  for (const path of restored) repairs?.push({ kind: 'email_cursor_omitted_field_restored',
    detail: `angepasst: Ausgelassenes Feld ${path.map(String).join('.')} wurde aus dem authentifizierten Cursor-Ausgabebeleg übernommen; explizite Werte bleiben unverändert.` })
  return result
}

/** The identity in task:<uuid> for task_id or for { type: 'task', id }. Never for a field of another kind. */
function identityForField(payload: unknown, path: readonly PropertyKey[]): string | undefined {
  const typed = typedReference.exec(String(argumentAtPath(payload, path) ?? '').trim())
  const at = path.findLastIndex(part => typeof part === 'string')
  if (!typed || at < 0 || path.some(part => typeof part === 'symbol' || authorityArgumentKey(argumentKey(part)))) return undefined
  const field = argumentKey(path[at]!), words = wordsOfKind(typed[1]!)
  if (fieldTakesKind(field, typed[1]!)) return typed[2]
  const type = field.replace(/(?:^|_)ids?$/u, '')
  const beside = asRecord(argumentAtPath(payload, path.slice(0, at)))
  const named = type ? beside[type + '_type'] : beside.type ?? beside.kind ?? beside.entity_type ?? beside.object_type
  return typeof named === 'string' && words.includes(named) ? typed[2] : undefined
}
type Coercion = { path: readonly PropertyKey[]; value: unknown; kind: string }

function applyCoercion(payload: unknown, change: Coercion): unknown {
  const candidate = replaceArgumentAtPath(payload, change.path, change.value)
  if (change.kind === 'schema_optional_null_removed') {
    const parent = argumentAtPath(candidate, change.path.slice(0, -1))
    if (parent && typeof parent === 'object') delete (parent as Record<PropertyKey, unknown>)[change.path.at(-1)!]
  }
  return candidate
}

function containsAuthorityFields(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  return Object.entries(value).some(([key, child]) =>
    (!Array.isArray(value) && (authorityArgumentKey(argumentKey(key)) ||
      ['__proto__', 'constructor', 'prototype'].includes(key))) || containsAuthorityFields(child))
}

/** Compare decimal token values without letting Number round the source spelling first. */
function decimalTokenValue(token: string): string {
  const [mantissa, exponent = '0'] = token.toLowerCase().split('e')
  const [integer, fraction = ''] = mantissa!.replace(/^-/, '').split('.')
  const digits = `${integer}${fraction}`.replace(/^0+/, '')
  if (!digits) return token.startsWith('-') ? '-0' : '0'
  const significant = digits.replace(/0+$/, '')
  return `${token.startsWith('-') ? '-' : ''}${significant}e${BigInt(exponent) - BigInt(fraction.length) + BigInt(digits.length - significant.length)}`
}

/** Native JSON parsing, with a token round trip that refuses numeric loss and duplicate keys. */
export function parseSchemaJson(text: string): { value: unknown } | null {
  try {
    let exact = true
    const compact = text.replace(/("(?:\\.|[^"\\])*")|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)|\s+/gu,
      (whole, quoted: string | undefined, number: string | undefined) => {
        if (quoted !== undefined) return JSON.stringify(JSON.parse(quoted))
        if (number === undefined) return ''
        const value = Number(number)
        const encoded = JSON.stringify(value)
        if (!Number.isFinite(value) || decimalTokenValue(number) !== decimalTokenValue(encoded)) exact = false
        return encoded
      })
    if (!exact) return null
    const value: unknown = JSON.parse(text)
    return JSON.stringify(value) === compact ? { value } : null
  } catch { return null }
}

function samePath(left: readonly PropertyKey[], right: readonly PropertyKey[]): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index])
}

function enumAlias(value: string, allowed: readonly string[]): string | undefined {
  const spelling = (text: string) => text.toLowerCase().replace(/[\s_-]+/gu, '')
  const vocabulary = [['person', 'contact'], ['project', 'initiative'], ['organization', 'organisation', 'company']]
  const source = spelling(value)
  const group = vocabulary.find(words => words.includes(source))
  const matches = allowed.filter(option => spelling(option) === source || group?.includes(spelling(option)))
  return matches.length === 1 ? matches[0] : undefined
}

function directEnumIssues(issues: readonly z.ZodIssue[], payload: unknown): ToolArgumentEnumIssue[] {
  const eligible = (issue: z.ZodIssue): ToolArgumentEnumIssue | null =>
    issue.code === 'invalid_value' && !protectedArgumentPath(issue.path) &&
    issue.values.length > 0 && issue.values.every(value => typeof value === 'string') &&
    typeof argumentAtPath(payload, issue.path) === 'string'
      ? { path: [...issue.path], supplied: argumentAtPath(payload, issue.path), allowedValues: issue.values as string[] } : null
  if (!issues.some(issue => issue.code === 'invalid_union')) {
    const candidates = issues.map(eligible)
    // An enum alias cannot repair an unknown field or a missing required value.
    return candidates.every((candidate): candidate is ToolArgumentEnumIssue => candidate !== null) ? candidates : []
  }
  // A union can name an enum contract only when exactly one branch has no remaining
  // failure except eligible enums. Missing fields, unknown keys and competing branches
  // cannot become a request to invent a branch or discard data.
  const enumBranch = (errors: readonly z.ZodIssue[]): ToolArgumentEnumIssue[] | null => {
    const branch: ToolArgumentEnumIssue[] = []
    for (const error of errors) {
      if (error.code === 'invalid_union') {
        const options = error.errors.map(option => enumBranch(option)).filter(option => option !== null)
        if (options.length !== 1) return null
        branch.push(...options[0]!)
      } else {
        const candidate = eligible(error)
        if (!candidate) return null
        branch.push(candidate)
      }
    }
    return branch
  }
  return enumBranch(issues) ?? []
}

/** Complete, lossless representations only; validation remains the authority for every candidate. */
export function coerceSchemaArguments(payload: unknown, schema: z.ZodType, repairs?: SchemaRepair[],
  excludedPaths: readonly (readonly PropertyKey[])[] = [], options: { readOnly?: boolean } = {}): unknown {
  let normalized = payload
  const seen = new Set<string>()
  for (;;) {
    const checked = schema.safeParse(normalized)
    if (checked.success) return normalized
    const signature = JSON.stringify(normalized)
    if (seen.has(signature)) return normalized
    seen.add(signature)
    const choicesFor = (issue: z.ZodIssue): Coercion[] => {
      // An undeclared null carries no read value. Only its absence may be tried, and
      // only when that single deletion satisfies the complete native contract.
      if (options.readOnly === true && issue.code === 'unrecognized_keys') {
        return issue.keys.flatMap(key => {
          const path = [...issue.path, key]
          if (protectedArgumentPath(path) || excludedPaths.some(excluded => samePath(excluded, path)) ||
              argumentAtPath(normalized, path) !== null) return []
          const change: Coercion = { path, value: undefined, kind: 'schema_optional_null_removed' }
          return schema.safeParse(applyCoercion(normalized, change)).success ? [change] : []
        })
      }
      // Reads print atomic_unit:<uuid>, many fields take only the identity in it. Whether this
      // person may use it is checked on the identity as before.
      if (issue.code === 'invalid_format' && issue.format === 'uuid' && !excludedPaths.some(path => samePath(path, issue.path))) {
        const identity = identityForField(normalized, issue.path)
        return identity ? [{ path: issue.path, value: identity, kind: 'typed_reference' }] : []
      }
      if (protectedArgumentPath(issue.path) || excludedPaths.some(path => samePath(path, issue.path))) return []
      const value = argumentAtPath(normalized, issue.path)
      if (value === undefined) return []
      const choices: Coercion[] = []
      const add = (replacement: unknown, kind: string) => {
        if (!containsAuthorityFields(value) && !containsAuthorityFields(replacement)) choices.push({ path: issue.path, value: replacement, kind })
      }
      const scalar = () => {
        if (typeof value !== 'string' || issue.path.some(part =>
          /(?:^|_)(?:role|roles|permission|permissions)(?:_|$)/u.test(argumentKey(part)))) return
        if ((issue.code === 'invalid_type' && issue.expected === 'number') ||
            (issue.code === 'invalid_value' && issue.values.every(option => typeof option === 'number'))) {
          const parsed = parseSchemaJson(value)
          if (parsed && typeof parsed.value === 'number') add(parsed.value, 'schema_scalar_form')
        }
        if (((issue.code === 'invalid_type' && issue.expected === 'boolean') ||
            (issue.code === 'invalid_value' && issue.values.every(option => typeof option === 'boolean'))) &&
            /^(true|false)$/iu.test(value)) add(value.toLowerCase() === 'true', 'schema_scalar_form')
      }
      scalar()
      // Missing must validate at this exact path; required and nullable values are preserved.
      if (value === null && typeof issue.path.at(-1) === 'string' &&
          (issue.code === 'invalid_type' || issue.code === 'invalid_value'))
        add(undefined, 'schema_optional_null_removed')
      if (options.readOnly === true && issue.path.at(-1) === 'count' && issue.code === 'too_big' &&
          issue.origin === 'number' && typeof value === 'number' && Number.isFinite(value) &&
          typeof issue.maximum === 'number' && issue.inclusive)
        add(issue.maximum, 'schema_read_count_clamped')
      if (issue.code === 'invalid_type') {
        if ((issue.expected === 'object' || issue.expected === 'array' || issue.expected === 'record') && typeof value === 'string') {
          const parsed = parseSchemaJson(value)
          if (parsed && parsed.value !== null && (issue.expected === 'array' ? Array.isArray(parsed.value)
            : typeof parsed.value === 'object' && !Array.isArray(parsed.value))) add(parsed.value, 'schema_json_form')
          if (parsed === null && issue.expected !== 'record') {
            const repaired = repairToolArgumentsJson('{"entries":' + value.trim() + '}', candidate =>
              issue.expected === 'array' ? Array.isArray(candidate.entries)
                : candidate.entries !== null && typeof candidate.entries === 'object' && !Array.isArray(candidate.entries))
            // The wrapper's own closing brace can appear to finish an interrupted inner object.
            // As for a top-level call, only a known read may complete missing brackets.
            if (repaired && (options.readOnly === true || !repaired.kinds.includes('unclosed_brackets')))
              add(repaired.value.entries, 'schema_json_form')
          }
        }
        // A container encoded as JSON has one representation: decode it. Wrapping
        // its source text as a string member changes its meaning, even if that validates.
        if (issue.expected === 'array' && !Array.isArray(value) &&
            !(typeof value === 'string' && /^[\s]*[\[{]/u.test(value))) add([value], 'schema_array_wrap')
        if (issue.expected !== 'array' && Array.isArray(value) && value.length === 1) add(value[0], 'schema_array_unwrap')
      } else if (issue.code === 'invalid_value' && issue.values.every(option => typeof option === 'string')) {
        if (Array.isArray(value) && value.length === 1) add(value[0], 'schema_array_unwrap')
        if (typeof value === 'string') {
          const alias = enumAlias(value, issue.values as string[])
          if (alias !== undefined && alias !== value) add(alias, 'schema_enum_alias')
        }
      }
      return choices
    }
    const flatten = (issues: readonly z.ZodIssue[]): z.ZodIssue[] => issues.flatMap(issue =>
      issue.code === 'invalid_union' ? flatten(issue.errors.flat()) : [issue])
    const atChangedPath = (issues: readonly z.ZodIssue[], change: Coercion): boolean => flatten(issues).some(issue =>
      change.path.every((part, index) => issue.path[index] === part))
    const full = new Map<string, { payload: unknown; plan: Coercion[] }>()
    // A field with two object forms fails as a union, whose inner paths start at the field. Text there is still one
    // container to decode. Left as a union it also kept every other field of the call from being decoded.
    const asContainer = (issue: z.ZodIssue): z.ZodIssue => {
      if (issue.code !== 'invalid_union' || typeof argumentAtPath(normalized, issue.path) !== 'string') return issue
      const forms = issue.errors.flat(), first = forms[0]
      return first?.code === 'invalid_type' && (first.expected === 'object' || first.expected === 'array') &&
        forms.every(form => form.code === 'invalid_type' && form.expected === first.expected && !form.path.length)
        ? { ...first, path: issue.path } : issue
    }
    const found = checked.error.issues.map(asContainer)
    // Check individual candidates only. Never enumerate combinations of alternative forms.
    for (const issue of flatten(found)) {
      for (const change of choicesFor(issue)) {
        const candidate = applyCoercion(normalized, change)
        if (schema.safeParse(candidate).success) full.set(JSON.stringify(candidate), { payload: candidate, plan: [change] })
      }
    }
    if (full.size > 1) return normalized
    let selected = full.values().next().value
    if (!selected) {
      // Partial progress must come from one structurally viable union branch. A branch
      // requiring missing/unknown fields or authority changes is not viable; two viable
      // branches are ambiguity, even when each could be repaired in several steps.
      const selectIssues = (issues: readonly z.ZodIssue[], inUnion = false): z.ZodIssue[] | null => {
        const selected: z.ZodIssue[] = []
        for (const issue of issues) {
          if (issue.code === 'invalid_union') {
            const viable = issue.errors.map(branch => selectIssues(branch, true)).filter(branch => branch !== null)
            if (viable.length !== 1) return null
            selected.push(...viable[0]!)
          } else {
            const enumOnly = directEnumIssues([issue], normalized).length > 0
            if (inUnion && !choicesFor(issue).length && !enumOnly) return null
            selected.push(issue)
          }
        }
        return selected
      }
      const issues = selectIssues(found)
      if (!issues) return normalized
      const changes = new Map<string, Coercion>()
      for (const issue of issues) {
        const valid = new Map<string, Coercion>()
        for (const change of choicesFor(issue)) {
          const candidate = applyCoercion(normalized, change)
          const result = schema.safeParse(candidate)
          if (result.success || !atChangedPath(result.error.issues, change)) valid.set(JSON.stringify(change.value), change)
        }
        // A field with two valid representations is left invalid, rather than searched.
        if (valid.size !== 1) continue
        const change = valid.values().next().value!
        const key = JSON.stringify(change.path)
        const previous = changes.get(key)
        if (previous && JSON.stringify(previous.value) !== JSON.stringify(change.value)) return normalized
        changes.set(key, change)
      }
      const plan = [...changes.values()]
      if (!plan.length) return normalized
      let candidate = normalized
      for (const change of plan) candidate = applyCoercion(candidate, change)
      const result = schema.safeParse(candidate)
      if (!result.success && plan.some(change => atChangedPath(result.error.issues, change))) return normalized
      selected = { payload: candidate, plan }
    }
    normalized = selected.payload
    for (const change of selected.plan) repairs?.push({ kind: change.kind,
      detail: change.kind === 'schema_optional_null_removed'
        ? `angepasst: null wurde beim optionalen Feld ${change.path.map(String).join('.')} entfernt.`
        : change.kind === 'schema_read_count_clamped'
        ? `angepasst: ${change.path.map(String).join('.')} wurde auf die Schema-Lesegrenze ${change.value} begrenzt; die Begrenzung ist im Reparaturprotokoll sichtbar.`
        : change.kind === 'schema_enum_alias'
        ? 'angepasst: Eine eindeutige Schreibweise des deklarierten Auswahlwerts wurde übernommen.'
        : 'angepasst: Die vollständig erhaltene Eingabe wurde in die vom Schema verlangte Form überführt.' })
  }
}

function presentationArguments(toolName: string, payload: unknown): boolean {
  return ['presentation_create', 'presentation_revise', 'audio_presentation_create'].includes(toolName) ||
    (toolName === 'artifact_create' && asRecord(payload).type === 'presentation')
}

export interface ModelVisibleIdentifier {
  field: 'asset_id' | 'record_id'
  id: string
  filename: string | null
}

export interface IdentifierRepair {
  kind: 'context_uuid_copy'
  detail: string
  field: string
  original: string
  repaired: string
  filename: string | null
  execution: 'applied' | 'not_executed'
}

// The key is only an in-process identity. No persisted/hydrated reference field is read.
const modelVisibleIdentifiers = new WeakMap<object, { runId: string; candidates: ModelVisibleIdentifier[] }>()
const identifierSchema = z.string().uuid()
const identifierFields = new Set(['asset_id', 'record_id'])

function decodeXml(value: string): string {
  const entities: Record<string, string> = { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' }
  return value.replace(/&(quot|apos|lt|gt|amp);/g, (_, entity: string) => entities[entity]!)
}

/** Capture only the prompt and tool-result envelopes furnished to this model call. */
export function rememberModelVisibleIdentifiers(key: object, runId: string, input: {
  systemPrompt: string
  /** The source adapter's server-rendered prompt, excluding model-authored runtime additions. */
  serverRenderedPrompt: string
  /** Loop-generated message identities only, selected by structured_tool_result provenance. */
  toolResultMessages: readonly { role: string; content: string }[]
}): void {
  const previous = modelVisibleIdentifiers.get(key)
  const candidates = previous?.runId === runId ? [...previous.candidates] : []
  const add = (field: ModelVisibleIdentifier['field'], id: unknown, filename: unknown): void => {
    if (typeof id !== 'string' || !identifierSchema.safeParse(id).success) return
    const name = typeof filename === 'string' ? filename : null
    const existing = candidates.find(candidate => candidate.field === field && candidate.id.toLowerCase() === id.toLowerCase())
    if (existing) {
      if (existing.filename === null && name !== null) {
        candidates[candidates.indexOf(existing)] = { ...existing, filename: name }
      }
    } else candidates.push({ field, id, filename: name })
  }
  for (const block of input.serverRenderedPrompt.matchAll(/<(chat_uploads|conversation_files)>([\s\S]*?)<\/\1>/g)) {
    if (!input.systemPrompt.includes(block[0])) continue
    for (const upload of block[2]!.matchAll(/<upload\s+asset_id="([^"]+)">([\s\S]*?)<\/upload>/g)) {
      const filename = upload[2]!.match(/<filename>([\s\S]*?)<\/filename>/)?.[1]
      add('asset_id', decodeXml(upload[1]!), filename === undefined ? null : decodeXml(filename))
    }
    for (const file of block[2]!.matchAll(/<file\s+([^>]*?)\/>/g)) {
      const id = file[1]!.match(/\basset_id="([^"]+)"/)?.[1]
      const filename = file[1]!.match(/\bfilename="([^"]*)"/)?.[1]
      add('asset_id', id === undefined ? null : decodeXml(id), filename === undefined ? null : decodeXml(filename))
    }
  }
  const collectRecord = (value: unknown): void => {
    const record = asRecord(value)
    const filename = record.filename ?? record.original_filename ?? record.file_name
    add('asset_id', record.asset_id, filename)
    add('record_id', record.record_id, filename)
    for (const ref of [record.ref, record.record_ref]) {
      if (typeof ref === 'string' && ref.startsWith('asset:')) add('asset_id', ref.slice('asset:'.length), filename)
    }
  }
  const collectResult = (toolName: unknown, value: unknown): void => {
    if (typeof toolName !== 'string') return
    const tool = normalizeLegacyToolName(toolName)
    const result = asRecord(value)
    if (tool === 'document_lookup_one' || tool === 'document_text_read') {
      // Canonical sourceDetailTools metadata, never its extracted text or segment metadata.
      const asset = asRecord(result.asset)
      add('asset_id', asset.id, asset.original_filename)
    } else if (tool === 'connected_system_read' || tool === 'workspace_read' || tool === 'connected_result_read') {
      // Broker's declared records envelope only; no recursive scan of source JSON/content.
      const output = asRecord(result.result)
      for (const records of [result.records, output.records]) {
        if (Array.isArray(records)) records.forEach(collectRecord)
      }
    }
  }
  for (const message of input.toolResultMessages) {
    if (message.role !== 'user') continue
    try {
      let envelope: Record<string, unknown>
      try { envelope = asRecord(JSON.parse(message.content)) }
      catch {
        const marker = 'Result payload:'
        const markerIndex = message.content.indexOf(marker)
        if (markerIndex < 0) continue
        envelope = asRecord(JSON.parse(message.content.slice(markerIndex + marker.length).trim()))
      }
      const results = envelope.type === 'tool_result' ? [envelope]
        : envelope.type === 'tool_results' && Array.isArray(envelope.tool_results) ? envelope.tool_results : []
      for (const result of results) {
        const record = asRecord(result)
        let value: unknown
        try { value = typeof record.result === 'string' ? JSON.parse(record.result) : record.result }
        catch { continue }
        // Failed calls are not evidence that a model-authored requested id exists.
        if (!asRecord(value).error_code && record.status !== 'error') collectResult(record.tool, value)
      }
    } catch { /* Only complete, structured tool results supply candidates. */ }
  }
  modelVisibleIdentifiers.set(key, { runId, candidates })
}

export function getModelVisibleIdentifiers(key: object | undefined, runId: string | undefined): readonly ModelVisibleIdentifier[] {
  const observed = key ? modelVisibleIdentifiers.get(key) : undefined
  return observed && observed.runId === runId ? observed.candidates : []
}

function withinCopyDistance(left: string, right: string): boolean {
  if (Math.abs(left.length - right.length) > 2) return false
  let row = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let index = 0; index < left.length; index += 1) {
    const next = [index + 1]
    for (let column = 0; column < right.length; column += 1) {
      next.push(Math.min(next[column]! + 1, row[column + 1]! + 1,
        row[column]! + (left[index] === right[column] ? 0 : 1)))
    }
    if (Math.min(...next) > 2) return false
    row = next
  }
  return row[right.length]! <= 2
}

export function repairModelVisibleIdentifier(payload: unknown, path: readonly PropertyKey[],
  candidates: readonly ModelVisibleIdentifier[], execution: IdentifierRepair['execution']):
  { payload: unknown; receipt: IdentifierRepair } | null {
  const field = path.at(-1)
  if (typeof field !== 'string' || !identifierFields.has(field) || path.some(part =>
    typeof part === 'symbol' || ['__proto__', 'constructor', 'prototype'].includes(String(part)))) return null
  const original = argumentAtPath(payload, path)
  if (typeof original !== 'string') return null
  const matches = candidates.filter(candidate => candidate.field === field && withinCopyDistance(original, candidate.id))
  if (matches.length !== 1 || matches[0]!.id.toLowerCase() === original.toLowerCase()) return null
  const candidate = matches[0]!
  return {
    payload: replaceArgumentAtPath(payload, path, candidate.id),
    receipt: { kind: 'context_uuid_copy', detail: 'angepasst: Eine eindeutig im Modellkontext vorhandene Kennung wurde als Kopierkorrektur übernommen.',
      field: path.join('.'), original, repaired: candidate.id, filename: candidate.filename, execution },
  }
}

/** Only the UUID validators for asset/record identity admit this copy correction. */
export function invalidIdentifierPaths(issues: readonly z.ZodIssue[]): PropertyKey[][] {
  return issues.flatMap(issue => issue.code === 'invalid_union' ? invalidIdentifierPaths(issue.errors.flat())
    : issue.code === 'invalid_format' && issue.format === 'uuid' && identifierFields.has(String(issue.path.at(-1)))
      ? [issue.path] : [])
}

export function suppliedIdentifierPaths(payload: unknown, schema: z.ZodType): PropertyKey[][] {
  const paths: PropertyKey[][] = []
  const visit = (value: unknown, path: PropertyKey[]): void => {
    for (const [field, child] of Object.entries(asRecord(value))) {
      if (identifierFields.has(field) && typeof child === 'string' && identifierSchema.safeParse(child).success) {
        const candidatePath = [...path, field]
        // Field spelling alone is not a contract: e.g. a chart cell called asset_id is data.
        const probe = schema.safeParse(replaceArgumentAtPath(payload, candidatePath, 'not-a-uuid'))
        if (!probe.success && invalidIdentifierPaths(probe.error.issues).some(issuePath =>
          issuePath.length === candidatePath.length && candidatePath.every((part, index) => issuePath[index] === part))) {
          paths.push(candidatePath)
        }
      }
      else if (child && typeof child === 'object' && !Array.isArray(child)) visit(child, [...path, field])
    }
  }
  visit(payload, [])
  return paths
}

/**
 * Normalize representation against the existing execution contract, before any effect.
 * Keep semantic intent, routing authority and completeness limits unchanged. UUID copy repair
 * uses only a unique identifier actually furnished to the model, under the existing validator.
 */
/** Diagnostic snapshots stay out of model receipts and user-authored records. */
const normalizationSnapshots = new WeakMap<object, { before: unknown; after: unknown; durationMs: number }>()
export function normalizationRepairSnapshot(receipt: object) {
  return normalizationSnapshots.get(receipt)
}
export function rememberNormalizationRepairSnapshot(receipt: object, before: unknown, after: unknown, durationMs: number): void {
  normalizationSnapshots.set(receipt, { before: structuredClone(before), after: structuredClone(after), durationMs })
}

/** The program bridge checks the same read before its own strict schema. No selector is inferred from prose. */
export function normalizeReadForm(request: Record<string, unknown>, profileLanguage?: string | null, summaryRef?: string) {
  const clear = unambiguousRead(request)
  let { read } = clear
  const change = (kind: string, detail: string, fields: Record<string, unknown>, remove?: string) => {
    read = { ...read, ...fields }
    if (remove) delete read[remove]
    clear.repairs.push({ kind, detail })
  }
  const text = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim())
  if (read.domain === 'chat' && read.read_mode === 'run_summary' && read.page === 'next' &&
      (text(read.record_ref) || read.record_ref === undefined && summaryRef))
    change('summary_single_page', 'Returned the one complete run summary again, it has no next page.',
      { record_ref: read.record_ref ?? summaryRef }, 'page')
  if (read.domain === 'current_state' && read.read_mode === 'changes_digest' && text(read.question))
    change('digest_without_question', 'Read the digest for the selected period and stores without filtering by question.', {}, 'question')
  if (read.domain === 'task' && read.read_mode === 'open_enumeration' &&
      ['bounded', 'sufficient', 'exhaustive'].includes(String(read.coverage_goal)))
    change('task_list_coverage', 'Listed matching tasks without coverage_goal, follow page next while more remain.', {}, 'coverage_goal')
  if (read.maxItems !== undefined && read.count === undefined && typeof read.maxItems === 'number' &&
      Number.isSafeInteger(read.maxItems) && read.maxItems > 0)
    change('read_max_items', 'Used maxItems as count.', { count: read.maxItems }, 'maxItems')
  if (read.read_mode === 'detail' && text(read.record_ref) && read.answer_contract === undefined)
    change('detail_contract', 'Used fact for the requested detail.', { answer_contract: 'fact' })
  if (read.domain === 'task' && read.read_mode === undefined && read.answer_contract === 'list' &&
      Object.keys(read).every(key => ['domain', 'answer_contract', 'status_message', 'count', 'page'].includes(key)))
    change('task_list_mode', 'Listed open tasks with open_enumeration.', { read_mode: 'open_enumeration' })
  if (read.domain === 'current_state' && read.read_mode === 'changes' && read.answer_contract === 'changes_digest')
    change('digest_contract', 'Used changes_digest as the read mode with list output.', { read_mode: 'changes_digest', answer_contract: 'list' })
  if (read.domain === 'email') {
    if (read.include_latest_body === true && read.read_mode === 'detail' &&
        (text(read.record_ref) || Array.isArray(read.record_refs) && read.record_refs.length > 0))
      change('mail_detail_body', 'Detail already includes the message text.', {}, 'include_latest_body')
    if (read.include_latest_body === true && (read.read_mode === 'list' || read.read_mode === undefined) &&
        ['fact', 'list'].includes(String(read.answer_contract)) && !read.participants && !read.topic_terms &&
        !read.thread_ref && !read.record_ref && !read.email_cursor &&
        (read.order_by === undefined || read.order_by === 'newest_first'))
      change('mail_list_body', 'Listed mail without bodies, open each message with detail and its sign for full text.', {}, 'include_latest_body')
    const sort = asRecord(typeof read.sort === 'string' ? parseSchemaJson(read.sort)?.value : read.sort)
    if (sort.semantic_field === 'date' && Object.keys(sort).length === 2 && read.order_by === undefined &&
        (sort.direction === 'desc' || sort.direction === 'asc'))
      change('mail_date_sort', 'Used the requested date order.', { order_by: sort.direction === 'desc' ? 'newest_first' : 'oldest_first' }, 'sort')
    const range = asRecord(typeof read.time_range === 'string' ? parseSchemaJson(read.time_range)?.value : read.time_range)
    if (read.date_range === undefined && Object.keys(range).length && Object.keys(range).every(key => key === 'start' || key === 'end'))
      change('mail_date_range', 'Used the same times as date_range bounds.', { date_range: {
        ...('start' in range ? { from: range.start } : {}), ...('end' in range ? { to: range.end } : {}),
      } }, 'time_range')
  }
  if (read.domain === 'calendar' && typeof read.time_range === 'string') {
    const range = parseSchemaJson(read.time_range)
    if (range && Object.keys(asRecord(range.value)).length)
      change('calendar_range', 'Read time_range as a JSON object.', { time_range: range.value })
  }
  if (read.domain === 'task' && read.read_mode === 'detail' && text(read.record_ref) &&
      read.record_ref.startsWith('task:task:') && typedReference.test(read.record_ref.slice(5)))
    change('task_reference_prefix', 'Removed a repeated task prefix from the exact task reference.', { record_ref: read.record_ref.slice(5) })
  if (read.domain === 'note' && read.read_mode === undefined && text(read.query) && !read.record_ref && !read.note_cursor)
    change('question_search_read_mode', 'Used read_mode=search for the supplied note query.', { read_mode: 'search' })
  if (read.domain === 'email' && read.read_mode === 'topic_search' && read.answer_contract === 'research' &&
      Array.isArray(read.topic_terms) && read.topic_terms.length && !read.record_ref && !read.record_refs && !read.thread_ref)
    change('email_search_mode', 'Used the email list mode for the requested topic research.', { read_mode: 'list' })
  if (read.domain === 'calendar') {
    if (read.read_mode === 'range' && Array.isArray(read.calendars) && read.calendars.length &&
        read.calendars.every(text) && (read.filters === undefined || read.filters === asRecord(read.filters)) &&
        asRecord(read.filters).calendar_names === undefined)
      change('named_calendar_range', 'Selected calendars by their displayed names.',
        { filters: { ...asRecord(read.filters), calendar_names: read.calendars } }, 'calendars')
    const { query, ...filters } = asRecord(read.filters)
    if (text(query) && (read.query === undefined || read.query === query))
      change('calendar_query_location', 'Moved the unchanged calendar query beside filters.', { query, filters })
  }
  if (read.domain === 'knowledge' && read.read_mode === 'search' && text(read.query) &&
      (read.question === undefined || read.question === read.query))
    change('knowledge_search_question', 'Used the exact knowledge query as the search question.', { question: read.query }, 'query')
  if (read.domain === 'product_help' && !read.record_ref && !read.route_id &&
      (read.read_mode === 'search' || read.read_mode === undefined)) {
    if (read.query === undefined && text(read.question))
      change('help_search_query', 'Used the full help question as the search query.', { query: read.question })
    if (text(read.query)) {
      if (read.locale === undefined && (profileLanguage === 'de' || profileLanguage === 'en'))
        change('help_profile_locale', 'Used the profile language for the help search: ' + profileLanguage + '.', { locale: profileLanguage })
      if (read.read_mode === undefined)
        change('question_search_read_mode', 'Used read_mode=search for the supplied help query.', { read_mode: 'search' })
    }
  }
  // An exact transcript already includes an archived thread. A negative filter would restrict the request.
  if (read.domain === 'chat' && read.read_mode === 'transcript' && text(read.record_ref) && read.include_archived === true)
    change('transcript_includes_archived', 'The exact transcript already covers archived chats.', {}, 'include_archived')
  if (read.domain === 'email' && read.read_mode === 'thread' && !Object.hasOwn(read, 'thread_ref') &&
      typeof read.record_ref === 'string' && read.record_ref.startsWith('email_thread:') &&
      identifierSchema.safeParse(read.record_ref.slice('email_thread:'.length)).success)
    change('email_thread_reference', 'Moved the same email thread reference to thread_ref.', { thread_ref: read.record_ref }, 'record_ref')
  return { read, repairs: clear.repairs }
}

type PinnedRead = { id: string; version: string; provider: string; connection: string; entities: readonly string[]; modes: readonly string[] }

export function normalizeToolArguments(toolName: string, payload: unknown, schema: z.ZodType,
  repairs?: { kind: string; detail: string }[], candidates: readonly ModelVisibleIdentifier[] = [],
  options: { summaryRef?: string; pinnedReads?: readonly PinnedRead[]; readOnly?: boolean; profileLanguage?: string | null; issuedEmailContinuation?: IssuedEmailContinuation; pinnedCapabilityVersions?: Readonly<Record<string, readonly string[]>> } = {}): unknown {
  const startedAt = performance.now()
  const start = repairs?.length ?? 0
  const before = structuredClone(payload)
  let represented = payload
  const root = asRecord(payload)
  if (toolName === 'workspace_read' && options.readOnly === true && root.operation === 'data.query') {
    let candidate = { ...asRecord(represented) }
    const changes: SchemaRepair[] = []
    // Only the observed envelope is redundant. Conflicting routing fields or extra
    // outer selectors must remain invalid; never choose one query over another.
    if (candidate.arguments !== null && typeof candidate.arguments === 'object' && !Array.isArray(candidate.arguments) &&
        Object.keys(candidate).every(key => ['arguments', 'operation', 'domain'].includes(key))) {
      const inner = asRecord(candidate.arguments)
      if (Object.keys(inner).every(key => !Object.hasOwn(candidate, key) || candidate[key] === inner[key])) {
        const { arguments: _envelope, ...outer } = candidate
        candidate = { ...outer, ...inner }
        changes.push({ kind: 'data_query_arguments_unwrapped',
          detail: 'Unwrapped the unchanged data.query arguments object; routing, entity, filters and paging remain unchanged.' })
      }
    }
    for (const field of ['status_message', 'answer_contract']) {
      if (Object.hasOwn(candidate, field)) {
        delete candidate[field]
        changes.push({ kind: 'data_query_display_field_removed',
          detail: `Removed the display-only ${field} field from data.query; entity, filters, ordering and paging remain unchanged.` })
      }
    }
    if (candidate.domain === undefined && typeof candidate.entity === 'string') {
      candidate.domain = candidate.entity === 'event' ? 'calendar' : candidate.entity
      changes.push({ kind: 'data_query_domain_derived',
        detail: 'Derived the missing data.query domain from its existing entity using the execution contract; entity, filters and paging remain unchanged.' })
    }
    // Apply the whole representation repair atomically, with a receipt per change.
    // The existing schema alone decides whether the entity and full query are valid.
    if (changes.length && schema.safeParse(candidate).success) {
      represented = candidate
      repairs?.push(...changes)
    }
  }
  const continued = toolName === 'workspace_read' && options.readOnly === true
    ? restoreEmailContinuation(represented, schema, options.issuedEmailContinuation, repairs) : represented
  const normalized = normalizeToolArgumentsImpl(toolName, continued, schema, repairs, candidates, options)
  const snapshot = { before, after: structuredClone(normalized), durationMs: performance.now() - startedAt }
  for (const receipt of repairs?.slice(start) ?? []) normalizationSnapshots.set(receipt, snapshot)
  return normalized
}

function normalizeToolArgumentsImpl(toolName: string, payload: unknown, schema: z.ZodType,
  repairs?: { kind: string; detail: string }[], candidates: readonly ModelVisibleIdentifier[] = [],
  options: {
    summaryRef?: string
    pinnedReads?: readonly PinnedRead[]
    readOnly?: boolean
    profileLanguage?: string | null
    issuedEmailContinuation?: IssuedEmailContinuation
    /** Server-owned versions from this run's immutable capability-graph snapshot, never tool arguments. */
    pinnedCapabilityVersions?: Readonly<Record<string, readonly string[]>>
  } = {}): unknown {
  if (toolName === 'my_topics' || toolName === 'get_my_capabilities' || toolName === 'planner_report') {
    const value = { ...asRecord(payload) }
    const notices: SchemaRepair[] = []
    const drop = (key: string, detail: string) => {
      delete value[key]
      notices.push({ kind: 'private_field_' + key, detail })
    }
    if (toolName !== 'planner_report' && 'reasoning_content' in value)
      drop('reasoning_content', 'Removed private reasoning_content.')
    if (toolName === 'my_topics') {
      if (typeof value.topic === 'string' && value.topic2 === value.topic) drop('topic2', 'Removed an identical copy of topic.')
      // A reason for resuming a thought is not a priority judgment. An incoming
      // progress_note must stay distinguishable until the stored thought is locked.
    }
    if (toolName === 'planner_report') {
      if (!('steps' in value)) {
        value.steps = []
        notices.push({ kind: 'report_steps', detail: 'No steps were supplied, used an empty list.' })
      }
      if (!('evidence_refs' in value)) {
        value.evidence_refs = []
        notices.push({ kind: 'report_evidence', detail: 'No evidence references were supplied, used an empty list.' })
      }
      if (typeof value.evidence_refs === 'string') {
        const refs = parseSchemaJson(value.evidence_refs)?.value
        if (Array.isArray(refs)) {
          value.evidence_refs = refs
          notices.push({ kind: 'schema_json_form', detail: 'Read evidence_refs as the unchanged list.' })
        }
      }
    }
    if (notices.length) {
      const candidate = coerceSchemaArguments(value, schema, notices, [], options)
      if (schema.safeParse(candidate).success) {
        payload = candidate
        repairs?.push(...notices)
      }
    }
  }
  // UI activity text is not an entity selector. Remove just this known display field
  // before strict business validation; all other unknown fields still fail closed.
  if (toolName === 'connected_record_find' && payload !== null &&
      typeof payload === 'object' && !Array.isArray(payload) && Object.hasOwn(payload, 'status_message')) {
    const { status_message: _display, ...business } = payload as Record<string, unknown>
    payload = business
    repairs?.push({ kind: 'tool_display_annotation_removed', detail: 'angepasst: Reiner Anzeigetext wurde vor der Entitätsprüfung entfernt.' })
  }
  // This is display repair for an already selected canonical reply tool, never XML dispatch.
  if (toolName === 'chat_message_create') {
    const root = asRecord(payload)
    const prefix = '<invoke name="chat_message_create"><parameter name="content">'
    const suffix = '</parameter></invoke>'
    if (typeof root.content === 'string' && root.content.startsWith(prefix) && root.content.endsWith(suffix)) {
      const content = root.content.slice(prefix.length, -suffix.length)
      // More parameters, nested invocations and malformed control markup are ambiguous.
      if (content.length > 0 && !/<\/?(?:invoke|parameter)\b/u.test(content)) {
        payload = { ...root, content }
        repairs?.push({ kind: 'own_chat_display_wrapper',
          detail: 'angepasst: Eine eindeutige Anzeigehülle wurde entfernt; der Antworttext bleibt wortgetreu erhalten.' })
      }
    }
  }
  if (toolName === 'connected_system_read' && options.readOnly === true) {
    let root = asRecord(payload)
    const entity = root.entity, mode = root.mode, connection = root.capability_id
    // Older calls sometimes put their call or display handle here. Only these read
    // operations have exactly one reader, and no explicit source may be replaced.
    if (typeof connection === 'string' && /^(?:call_[a-z0-9_-]+|broker_reference_[1-9]\d*)$/i.test(connection) &&
        root.connection_id === undefined && root.providers === undefined && root.provider === undefined &&
        (root.capability_version === undefined || root.capability_version === '1.0.0')) {
      const reader = entity === 'customer' && mode === 'search' ? 'dolibarr.customer.semantic'
        : entity === 'task' && mode === 'search' ? 'sara.task.retrieval'
        : entity === 'web' && mode === 'page_read' && typeof root.url === 'string' ? 'sara.web.research' : undefined
      if (reader) {
        const forms: SchemaRepair[] = []
        const candidate = coerceSchemaArguments({ ...root, capability_id: reader }, schema, forms, [], options)
        if (schema.safeParse(candidate).success) {
          payload = candidate
          root = asRecord(candidate)
          repairs?.push({ kind: 'unique_entity_reader', detail: 'Used ' + reader + ' for the requested entity and mode.' }, ...forms)
        }
      }
    }
    if (typeof entity === 'string' && typeof mode === 'string' && typeof connection === 'string' &&
        identifierSchema.safeParse(connection).success && (root.connection_id === undefined || root.connection_id === connection) &&
        root.providers === undefined && options.pinnedReads) {
      const matching = options.pinnedReads.filter(item => item.connection === connection &&
        item.entities.includes(entity) && item.modes.includes(mode) &&
        (root.provider === undefined || item.provider === root.provider) &&
        (root.capability_version === undefined || item.version === root.capability_version))
      if (new Set(matching.map(item => JSON.stringify([item.id, item.version]))).size === 1) {
        const selected = matching[0]!
        const forms: SchemaRepair[] = []
        const candidate = coerceSchemaArguments({ ...root, capability_id: selected.id, capability_version: selected.version,
          connection_id: connection }, schema, forms, [], options)
        if (schema.safeParse(candidate).success) {
          payload = candidate
          root = asRecord(candidate)
          repairs?.push({ kind: 'pinned_connection_read', detail: 'Used ' + selected.id + ' for the specified connection.' }, ...forms)
        }
      }
    }
    // This is not a generic version coercion. One server-pinned version for the exact
    // already-selected capability is authoritative; ambiguous/missing bindings stay invalid.
    const pinned = typeof root.capability_id === 'string' && options.pinnedCapabilityVersions &&
      Object.hasOwn(options.pinnedCapabilityVersions, root.capability_id)
      ? options.pinnedCapabilityVersions[root.capability_id] : undefined
    const versions = Array.isArray(pinned)
      ? pinned.filter(version => typeof version === 'string' && version.trim()) : undefined
    const exact = versions && [...new Set(versions)]
    if (typeof root.capability_version === 'string' && exact?.length === 1 &&
        root.capability_version !== exact[0]) {
      const candidate = { ...root, capability_version: exact[0] }
      if (schema.safeParse(candidate).success) {
        payload = candidate
        repairs?.push({ kind: 'pinned_read_capability_version',
          detail: 'angepasst: Der gewählte Leseabruf verwendet die eindeutig für diesen Lauf gebundene Werkzeugversion; Quelle, Fragestellung und Filter bleiben unverändert.' })
      }
    }
  }
  if (toolName === 'workspace_read') {
    const root = asRecord(payload)
    if (root.page === 'next' && Array.isArray(root.reads) && root.reads.length === 1 && !('page' in asRecord(root.reads[0]))) {
      const { page, ...batch } = root
      const candidate = { ...batch, reads: [{ ...asRecord(root.reads[0]), page }] }
      if (schema.safeParse(candidate).success) {
        payload = candidate
        repairs?.push({ kind: 'batch_page', detail: 'Applied page next to the single read.' })
      }
    }
    const requests = Array.isArray(root.reads) ? root.reads : [root]
    const selectorRepairs: SchemaRepair[] = []
    const normalizedRequests = requests.map(request => {
      const clear = normalizeReadForm(asRecord(request), options.profileLanguage, options.summaryRef)
      let { read } = clear
      selectorRepairs.push(...clear.repairs)
      if (read.private_read_notes === null) {
        const { private_read_notes: _empty, ...business } = read
        read = business
        selectorRepairs.push({ kind: 'empty_read_private_metadata_removed',
          detail: 'Removed empty private_read_notes metadata from the native read; every source, selector and coverage control is unchanged.' })
      }
      if (read.domain === 'chat' && read.read_mode === 'transcript' &&
          typeof read.conversation_id === 'string' && identifierSchema.safeParse(read.conversation_id).success &&
          read.record_ref === `chat_thread:${read.conversation_id}`) {
        const { conversation_id: _duplicate, ...business } = read
        read = business
        selectorRepairs.push({ kind: 'duplicate_chat_conversation_id_removed',
          detail: 'Removed conversation_id only because it exactly duplicates the canonical chat_thread record_ref; target, actor scope and read controls are unchanged.' })
      }
      // The model already chose this read domain and supplied a question. Complete only
      // its unambiguous native search representation; never classify question prose,
      // invent a query/identity, or turn an explicit detail/cursor request into a search.
      if (read.read_mode === undefined && typeof read.question === 'string' && read.question.trim()) {
        const mode = read.domain === 'knowledge' ? 'search'
          : read.domain === 'chat' && !read.record_ref && Array.isArray(read.topic_terms) && read.topic_terms.length > 0 ? 'topic_search' : undefined
        if (mode) {
          selectorRepairs.push({ kind: 'question_search_read_mode',
            detail: `angepasst: Für den gewählten Lesebereich ${String(read.domain)} wurde der fehlende read_mode=${mode} aus der vorhandenen Suchfrage ergänzt; Frage, Quellenverweise und sämtliche Filter bleiben unverändert.` })
          read = { ...read, read_mode: mode }
        }
      }
      if (read.domain === 'knowledge' && read.read_mode === 'search' && read.answer_contract === 'search') {
        read = { ...read, answer_contract: 'research' }
        selectorRepairs.push({ kind: 'knowledge_search_contract_alias',
          detail: 'angepasst: Der ausdrücklich gewählte Wissensabruf wurde in seine unterstützte Suchform überführt; Fragestellung und Filter bleiben unverändert.' })
      }
      if (read.domain === 'task' && asRecord(read.task_filters).company_ref === null) {
        // Null is no company selector. No real reference or authority field is changed.
        const { company_ref: _empty, ...filters } = asRecord(read.task_filters)
        selectorRepairs.push({ kind: 'empty_optional_company_filter',
          detail: 'angepasst: Ein leerer optionaler Firmenfilter wurde weggelassen; vorhandene Verweise und alle übrigen Filter bleiben unverändert.' })
        return { ...read, task_filters: filters }
      }
      // Another name for the number of entries asked for. The schema refuses it if this domain has no count.
      if (Number.isInteger(read.max_results) && read.count === undefined) {
        const { max_results: count, ...rest } = read
        read = { ...rest, count }
        selectorRepairs.push({ kind: 'read_count_alias', detail: 'angepasst: max_results wurde als count übernommen.' })
      }
      if (read.domain !== 'company' || read.read_mode !== 'detail') return read
      // The existing company book is the supported name lookup; it retains all matches
      // and supplies canonical refs for a subsequent detail read. Never invent an identity.
      if (!Object.hasOwn(read, 'record_ref') && !Object.hasOwn(read, 'company_cursor') &&
          ((typeof read.name === 'string' && read.name.trim()) ||
            (typeof read.query === 'string' && read.query.trim())) &&
          (!read.name || !read.query || read.name === read.query)) {
        selectorRepairs.push({ kind: 'company_name_resolution',
          detail: 'angepasst: Ohne Firmenverweis wird der ausdrücklich angegebene Name zuerst im Firmenverzeichnis gesucht; mehrdeutige Treffer bleiben zur Auswahl offen.' })
        return { ...read, read_mode: 'list' }
      }
      return read
    })
    if (selectorRepairs.length) {
      const candidate = Array.isArray(root.reads) ? { ...root, reads: normalizedRequests } : normalizedRequests[0]
      const formRepairs: SchemaRepair[] = []
      const composed = coerceSchemaArguments(candidate, schema, formRepairs, [], options)
      if (schema.safeParse(composed).success) {
        payload = composed
        repairs?.push(...selectorRepairs, ...formRepairs)
        const observed = selectorRepairs.filter(repair => ['empty_read_private_metadata_removed',
          'duplicate_chat_conversation_id_removed'].includes(repair.kind))
        if (observed.length) console.info('[tool_argument_normalization] ' + JSON.stringify({ tool: toolName,
          repair_kind: observed.map(repair => repair.kind).join(','), changes: Object.fromEntries(
            observed.map(repair => [repair.kind, observed.filter(item => item.kind === repair.kind).length])) }))
      }
    }
    // Observed native note-detail contract alias, not a search/intent decision. The
    // reference and all selectors survive; the existing schema must accept the repair.
    if (root.domain === 'note' && root.read_mode === 'detail' && root.answer_contract === 'detail') {
      const candidate = { ...root, answer_contract: 'fact' }
      if (schema.safeParse(candidate).success) {
        payload = candidate
        repairs?.push({ kind: 'note_detail_contract_alias',
          detail: 'angepasst: Der Detailabruf der gewählten Notiz verwendet den unterstützten Faktenvertrag; Quelle und Lesebereich bleiben unverändert.' })
      }
    }
    // A typed record reference already addresses the subject. A redundant display name must
    // not force another identity lookup; retain the exact reference and all scope/fence fields.
    const knowledge = asRecord(payload)
    const subjectPrefix = knowledge.object_type === 'contact' ? /^(?:person|contact):/i
      : knowledge.object_type === 'initiative' ? /^(?:initiative|project):/i
      : knowledge.object_type === 'company' ? /^company:/i : null
    if (knowledge.domain === 'knowledge' && ['object', 'search'].includes(String(knowledge.read_mode)) &&
        subjectPrefix && typeof knowledge.record_ref === 'string' &&
        typeof knowledge.name === 'string' && knowledge.name.trim() &&
        identifierSchema.safeParse(knowledge.record_ref.trim().replace(subjectPrefix, '')).success &&
        schema.safeParse(knowledge).success) {
      const candidate = { ...knowledge }
      delete candidate.name
      if (schema.safeParse(candidate).success) {
        payload = candidate
        repairs?.push({ kind: 'knowledge_reference_over_name',
          detail: 'angepasst: Das Wissensobjekt wird über den gültigen Verweis gelesen; die zusätzliche Namensangabe wurde entfernt. Verweis, Fragestellung und Filter bleiben unverändert.' })
      }
    }

    // An explicit research/topic request already selects ranked email retrieval. Repair only
    // this unambiguous representation; strict validation still rejects unsupported selectors.
    if (root.domain === 'email' && root.answer_contract === 'research' && root.read_mode === 'search' &&
        Array.isArray(root.topic_terms) && root.topic_terms.length > 0 &&
        root.topic_terms.every(term => typeof term === 'string' && term.trim()) &&
        ['question', 'query', 'record_ref', 'thread_ref', 'email_cursor'].every(key => !Object.hasOwn(root, key)) &&
        (root.order_by === undefined || root.order_by === 'relevance')) {
      const candidate: Record<string, unknown> = { ...root, read_mode: 'list' }
      if (candidate.order_by === 'relevance') delete candidate.order_by
      if (schema.safeParse(candidate).success) {
        payload = candidate
        repairs?.push({ kind: 'email_topic_search_representation',
          detail: 'angepasst: Die explizite E-Mail-Themensuche wurde in die unterstützte Listenform mit gleicher Relevanzsortierung überführt; Suchbegriffe und Selektoren bleiben unverändert.' })
      }
    }
    // One exact duplicated selector names the same thread; no filter or authority changes.
    // Conflicting, malformed and message references remain for the canonical field diagnostic.
    if (root.domain === 'email' && root.read_mode === 'thread' &&
        typeof root.thread_ref === 'string' && root.record_ref === root.thread_ref &&
        root.thread_ref.startsWith('email_thread:') &&
        identifierSchema.safeParse(root.thread_ref.slice('email_thread:'.length)).success) {
      const thread = { ...root }
      delete thread.record_ref
      payload = thread
      repairs?.push({ kind: 'duplicate_thread_selector',
        detail: 'angepasst: Eine identische doppelte Threadreferenz wurde entfernt; Thread, Filter und Fortsetzung bleiben unverändert.' })
    }
  }
  if (toolName === 'email_draft_create') {
    const root = asRecord(payload)
    let draft = root
    if (Object.hasOwn(root, 'account_selection_reason')) {
      draft = { ...draft }
      delete draft.account_selection_reason
      repairs?.push({ kind: 'email_draft_output_field_ignored',
        detail: 'angepasst: Die mitgelieferte Kontobegründung wurde ignoriert; die Absenderwahl und ihre Begründung bestimmt ausschließlich der Server.' })
    }
    if (Object.hasOwn(root, 'to')) {
      // Only the observed single-address string representation is an alias. The existing
      // canonical validator still validates the address before any mailbox draft effect.
      const alias = typeof root.to === 'string' ? [{ email: root.to }] : null
      if (alias && (!Object.hasOwn(root, 'to_addrs') ||
          JSON.stringify(root.to_addrs) === JSON.stringify(alias))) {
        draft = { ...draft, to_addrs: alias }
        delete draft.to
        repairs?.push({ kind: 'email_draft_recipient_alias',
          detail: 'angepasst: Die einzelne Empfängeradresse wurde in die deklarierte Empfängerform übernommen; die Empfängerprüfung bleibt aktiv.' })
      } else {
        repairs?.push({ kind: 'email_draft_recipient_alias_rejected',
          detail: alias
            ? 'Nicht angepasst: Die Empfängerfelder widersprechen sich; bitte nur das deklarierte Empfängerfeld mit eindeutigen Adressen senden.'
            : 'Nicht angepasst: Die Empfängerform ist nicht unterstützt; es wurden keine Adressen aufgeteilt oder erschlossen.' })
      }
    }
    if (Object.hasOwn(root, 'body')) {
      // The body alias is only a verbatim string rename. Canonical body_text validation still
      // runs below before any draft effect, and conflicting or structured values stay invalid.
      const alias = typeof root.body === 'string' ? root.body : null
      if (alias !== null && (!Object.hasOwn(root, 'body_text') || root.body_text === alias)) {
        draft = { ...draft, body_text: alias }
        delete draft.body
        repairs?.push({ kind: 'email_draft_body_alias',
          detail: 'angepasst: Der Nachrichtentext wurde wortgetreu in das deklarierte Textfeld übernommen; die Textprüfung bleibt aktiv.' })
      } else {
        repairs?.push({ kind: 'email_draft_body_alias_rejected',
          detail: alias !== null
            ? 'Nicht angepasst: Die Textfelder widersprechen sich; bitte einen eindeutigen Nachrichtentext senden.'
            : 'Nicht angepasst: Der Nachrichtentext muss eine Zeichenfolge sein; es wurde kein strukturierter Inhalt in Text umgewandelt.' })
      }
    }
    if (draft !== root) payload = draft
  }
  // Recover only a missing discriminator from an unambiguous authored source shape.
  // Explicit types, conflicting shapes and unknown fields remain subject to canonical validation.
  if (toolName === 'artifact_create' && !Object.hasOwn(asRecord(payload), 'type')) {
    const root = asRecord(payload)
    let spec = asRecord(root.spec)
    if (typeof root.spec === 'string') {
      try { spec = asRecord(JSON.parse(root.spec)) } catch { /* Leave invalid JSON to validation. */ }
    }
    const types = new Set<string>()
    for (const marker of [root.schema, spec.schema]) {
      if (typeof marker === 'string' && ['document.v1', 'presentation.v1', 'page.v1'].includes(marker))
        types.add(marker.slice(0, -3))
    }
    if (Array.isArray(spec.blocks)) types.add('document')
    if (Array.isArray(spec.slides)) types.add('presentation')
    if (Object.hasOwn(root, 'chart_data') || Object.hasOwn(root, 'vega_lite_spec')) types.add('chart')
    if (Object.hasOwn(root, 'mermaid')) types.add('diagram')
    if (types.size === 1) {
      const candidate = { ...root, type: [...types][0] }
      if (schema.safeParse(candidate).success) {
        payload = candidate
        repairs?.push({ kind: 'artifact_type_from_source',
          detail: 'angepasst: Der fehlende Artefakttyp wurde aus der eindeutigen Quellform übernommen; Inhalt und Ausgabeformate bleiben unverändert.' })
      }
    }
  }
  // The outer document schema deliberately leaves spec open. Preserve authored text while
  // repairing only observed source representations BEFORE a successful outer parse can return.
  if (toolName === 'artifact_create' && asRecord(payload).type === 'document') {
    let root = asRecord(payload)
    const spec = asRecord(root.spec)
    // Preserve the existing exact duplicate receipt, but an undeclared outer locale is
    // otherwise only removed when the canonical artifact schema accepts the full candidate.
    if (typeof root.locale === 'string' && root.locale === spec.locale) {
      const candidate = { ...root }
      delete candidate.locale
      if (schema.safeParse(candidate).success) {
        payload = root = candidate
        repairs?.push({ kind: 'duplicate_document_locale',
          detail: 'Removed the redundant top-level locale because it exactly matched spec.locale; the document source and language were preserved.' })
      }
    }
    const containers = ['blocks', 'sections'].filter(key => Object.hasOwn(spec, key))
    if (containers.length === 1 && Array.isArray(spec[containers[0]!])) {
      const key = containers[0]!
      const changes: Array<{ kind: string; detail: string }> = []
      const body = (spec[key] as unknown[]).map((entry) => {
        const section = asRecord(entry)
        const columns = section.columns
        if (section.block === 'table' && Array.isArray(columns) && columns.length > 0 &&
            columns.every(column => typeof column === 'string') && new Set(columns).size === columns.length &&
            Array.isArray(section.rows) && section.rows.length > 0 && section.rows.every(row =>
              row !== null && typeof row === 'object' && !Array.isArray(row) &&
              Object.keys(row).length === columns.length && columns.every(column =>
                Object.hasOwn(row, column) && typeof row[column] === 'string'))) {
          changes.push({ kind: 'document_table_keyed_rows',
            detail: 'Normalized exact-keyed document table rows to the declared column order; every cell text and row were preserved.' })
          return { ...section, rows: section.rows.map(row => columns.map(column => row[column])) }
        }
        if (section.kind !== 'bullets' || Object.hasOwn(section, 'block') ||
            (Object.hasOwn(section, 'ordered') && section.ordered !== false) ||
            !Array.isArray(section.items) || !section.items.length ||
            !section.items.every(item => typeof item === 'string')) return entry
        const { kind: _kind, ...rest } = section
        changes.push({ kind: 'document_bullets_alias',
          detail: 'angepasst: Ein eindeutiger Aufzählungsalias wurde als ungeordnete Liste übernommen; Einträge und übrige Felder bleiben unverändert.' })
        return { ...rest, block: 'list', ordered: false }
      })
      let nextSpec: Record<string, unknown> = { ...spec, [key]: body }
      if (typeof spec.subtitle === 'string' && spec.subtitle.trim()) {
        const { subtitle, ...rest } = nextSpec
        nextSpec = { ...rest, [key]: [{ block: 'paragraph', text: subtitle }, ...body] }
        changes.push({ kind: 'document_subtitle_paragraph',
          detail: 'angepasst: Die Unterzeile wurde als Dokumentabsatz übernommen; Text und übriger Inhalt bleiben unverändert.' })
      }
      if (changes.length) {
        const candidate = { ...root, spec: nextSpec }
        if (schema.safeParse(candidate).success) {
          payload = candidate
          repairs?.push(...changes)
        }
      }
    }
  }
  // artifact_create has no declared outer locale field. Drop only this observed outer
  // annotation, preserving spec.locale and every other value, and only when the actual
  // schema accepts the complete candidate. This is not generic unknown-key stripping.
  if (toolName === 'artifact_create' && typeof asRecord(payload).locale === 'string' && !schema.safeParse(payload).success) {
    const candidate = { ...asRecord(payload) }
    delete candidate.locale
    if (schema.safeParse(candidate).success) {
      payload = candidate
      repairs?.push({ kind: 'artifact_create_outer_locale_removed',
        detail: 'Removed undeclared top-level locale; all declared artifact fields, including spec.locale, remain unchanged.' })
    }
  }
  const identifierCheck = schema.safeParse(payload)
  if (!identifierCheck.success) {
    for (const path of invalidIdentifierPaths(identifierCheck.error.issues)) {
      const repair = repairModelVisibleIdentifier(payload, path, candidates, 'applied')
      if (!repair) continue
      const checked = schema.safeParse(repair.payload)
      if (!checked.success && invalidIdentifierPaths(checked.error.issues).some(errorPath =>
        path.length === errorPath.length && path.every((part, index) => errorPath[index] === part))) continue
      payload = repair.payload
      repairs?.push(repair.receipt)
    }
  }
  // Explicit chart aliases retain their declared field identity; the chart pipeline still
  // validates numeric columns and preserves the complete source table.
  if (toolName === 'artifact_create' && asRecord(payload).type === 'chart') {
    const root = asRecord(payload), chart = asRecord(root.chart_data)
    if (Object.keys(chart).length) {
      const normalizedChart = { ...chart }
      let normalizedRoot = root
      const data = asRecord(chart.data), keys = Object.keys(data)
      const headerKeys = ['columns', 'fields', 'headers', 'keys', 'header']
      const rowKeys = ['rows', 'records', 'values', 'data', 'items']
      const objectRowKeys = ['rows', 'records', 'items', 'data']
      const headerKey = keys.find(key => headerKeys.includes(key)), rowKey = keys.find(key => rowKeys.includes(key))
      const headers = headerKey ? data[headerKey] : undefined, rows = rowKey ? data[rowKey] : undefined
      const wrappedRows = keys.length === 1 && objectRowKeys.includes(keys[0]!) ? data[keys[0]!] : undefined
      if (Array.isArray(wrappedRows) &&
          wrappedRows.every(row => row !== null && typeof row === 'object' && !Array.isArray(row))) {
        normalizedChart.data = wrappedRows
        repairs?.push({ kind: 'rows_wrapper', detail: 'angepasst: Die eindeutige Zeilenhülle wurde entfernt; sämtliche Spalten und Werte bleiben erhalten.' })
      } else if (keys.length === 2 && headerKey && rowKey &&
          Array.isArray(rows) && Array.isArray(headers) && headers.length > 0 &&
          headers.every(column => typeof column === 'string' && column.trim().length > 0) &&
          new Set(headers).size === headers.length &&
          rows.every(row => Array.isArray(row) && row.length === headers.length)) {
        normalizedChart.data = rows.map(row => Object.fromEntries(
          (headers as string[]).map((column, index) => [column, row[index]])))
        repairs?.push({ kind: 'matrix_columns', detail: 'angepasst: Sämtliche Matrixzellen wurden ihren eindeutigen Spaltennamen zugeordnet; die Zeilenreihenfolge bleibt erhalten.' })
      } else if (keys.length === 2 && keys.includes('labels') && keys.includes('values') &&
          Array.isArray(data.labels) && Array.isArray(data.values) && data.labels.length === data.values.length &&
          data.labels.every(value => value === null || typeof value === 'string' || typeof value === 'number') &&
          data.values.every(value => value === null || typeof value === 'string' || typeof value === 'number')) {
        const exactValueSelector = (value: unknown) => value === undefined || value === 'values' || value === 'value' ||
          (Array.isArray(value) && value.length === 1 && (value[0] === 'values' || value[0] === 'value'))
        if ((chart.x === undefined || chart.x === 'labels' || chart.x === 'label') &&
            exactValueSelector(chart.series) && exactValueSelector(chart.y)) {
          normalizedChart.data = data.labels.map((label, index) => ({ label, value: (data.values as unknown[])[index] }))
          normalizedChart.x = 'label'
          normalizedChart.series = ['value']
          if (chart.y !== undefined) normalizedChart.y = 'value'
          repairs?.push({ kind: 'paired_arrays', detail: 'angepasst: Sämtliche Beschriftungen und Werte wurden paarweise als Zeilen erhalten; nur eindeutige Selektor-Aliasse wurden angepasst.' })
        }
      } else if (keys.length && !keys.some(key => [...headerKeys, ...rowKeys, 'labels'].includes(key)) &&
          keys.every(key => Array.isArray(data[key])) &&
          keys.every(key => (data[key] as unknown[]).length === (data[keys[0]!] as unknown[]).length)) {
        normalizedChart.data = (data[keys[0]!] as unknown[]).map((_, index) =>
          Object.fromEntries(keys.map(key => [key, (data[key] as unknown[])[index]])))
        repairs?.push({ kind: 'column_arrays', detail: 'angepasst: Gleich lange benannte Spalten wurden vollständig in Zeilen überführt; Spaltennamen und Werte bleiben erhalten.' })
      }
      if (typeof root.intent === 'string') {
        normalizedRoot = { ...root, ...(root.summary === undefined ? { summary: root.intent } : {}) }
        delete normalizedRoot.intent
        repairs?.push({ kind: 'descriptive_intent', detail: 'angepasst: Die Beschreibung wurde als Beschreibung erhalten und nicht als Diagrammfeld interpretiert.' })
      }
      if (normalizedChart.y !== undefined) {
        const y = typeof normalizedChart.y === 'string' ? [normalizedChart.y]
          : Array.isArray(normalizedChart.y) && normalizedChart.y.every(value => typeof value === 'string') ? normalizedChart.y : null
        if (y?.length && y.every(value => value.trim().length > 0) &&
            (normalizedChart.series === undefined || JSON.stringify(normalizedChart.series) === JSON.stringify(y))) {
          normalizedChart.series = normalizedChart.series ?? y
          delete normalizedChart.y
          repairs?.push({ kind: 'field_alias', detail: 'angepasst: Der Achsenalias wurde auf dieselben benannten Wertreihen abgebildet.' })
        }
        // Conflicting or ambiguous selectors remain visible to the strict validator.
      }
      if (typeof chart.title === 'string' && chart.title.trim()) {
        if (root.title === undefined) normalizedRoot = { ...normalizedRoot, title: chart.title }
        delete normalizedChart.title
        repairs?.push({ kind: 'title_alias', detail: root.title === undefined || root.title === chart.title
          ? 'angepasst: Der Diagrammtitel wurde als Artefakttitel übernommen.'
          : 'angepasst: Der explizite Artefakttitel wurde beibehalten; der zusätzliche Diagrammtitel wurde verworfen.' })
      }
      if ('color' in chart) {
        delete normalizedChart.color
        repairs?.push({ kind: 'ignored_color', detail: 'angepasst: Die nicht unterstützte Farbangabe wurde ignoriert; sämtliche Quelldaten bleiben verfügbar.' })
      }
      if (JSON.stringify(normalizedChart) !== JSON.stringify(chart) || normalizedRoot !== root) {
        payload = { ...normalizedRoot, chart_data: normalizedChart }
      }
    }
  }
  if (presentationArguments(toolName, payload)) return payload
  // Keep the established private reasoning representation separate from business prose.
  const parsed = schema.safeParse(payload)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      if (issue.code !== 'invalid_type' || issue.expected !== 'string' || issue.path.at(-1) !== 'reasoning_content') continue
      const value = argumentAtPath(payload, issue.path)
      if (value === null || typeof value !== 'object') continue
      const candidate = replaceArgumentAtPath(payload, issue.path, JSON.stringify(value))
      const checked = schema.safeParse(candidate)
      if (checked.success || !checked.error.issues.flatMap(error => error.code === 'invalid_union' ? error.errors.flat() : [error])
        .some(error => issue.path.every((part, index) => error.path[index] === part))) {
        payload = candidate
        repairs?.push({ kind: 'schema_reasoning_json', detail: 'angepasst: Strukturierte private Begründung wurde vollständig als JSON erhalten.' })
      }
    }
  }
  // Chart wrappers need the explicit complete-table proofs above, never a guessed data row.
  const coerced = coerceSchemaArguments(payload, schema, repairs,
    toolName === 'artifact_create' && asRecord(payload).type === 'chart' ? [['chart_data', 'data']] : [], options)
  // Resolving an enum representation can make an existing exact-shape rule applicable
  // (for example a typed subject reference plus a redundant name). Compose the same rules.
  return coerced === payload ? payload : normalizeToolArgumentsImpl(toolName, coerced, schema, repairs, candidates, options)
}

function* jsonFieldBoundaries(value: string) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (inString) {
      if (escaped) { escaped = false; continue }
      if (char === '\\') { escaped = true; continue }
      if (char !== '"') continue
      inString = false
    } else {
      if (char === '"') { inString = true; continue }
      if (char === '{' || char === '[') depth += 1
      if (char === '}' || char === ']') depth -= 1
    }
    if (char === '"' || char === ',' || char === '}' || char === ']') yield { char, depth, index }
  }
}

/** Recover complete root fields only; an unfinished content string is never silently cut. */
function recoverCompleteChatReply(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') {
    const record = asRecord(value)
    return typeof record.content === 'string' && record.content.trim() ? record : null
  }
  let recovered: Record<string, unknown> | null = null
  for (const { char, depth, index } of jsonFieldBoundaries(value)) {
    if (depth !== 1 && depth !== 0) continue
    const prefix = char === ',' ? value.slice(0, index) : value.slice(0, index + 1)
    try {
      const record = asRecord(JSON.parse(depth === 0 ? prefix : `${prefix}}`))
      if (typeof record.content === 'string' && record.content.trim()) recovered = record
    } catch { /* Later complete fields may extend the recoverable root object. */ }
  }
  return recovered
}

function recoverMemoryCommitRootCloser(text: string) {
  if (!/^[ \t\r\n]*\{/u.test(text)) return null
  for (const { char, depth, index } of jsonFieldBoundaries(text)) {
    if (depth !== 0) continue
    if (char !== '}') return null
    const tail = text.slice(index + 1)
    const extraCloser = /^[ \t\r\n]*\}[ \t\r\n]*$/u.test(tail)
    if (!extraCloser && !/^[ \t\r\n]*,/u.test(tail)) return null

    // Exactly one deletion, with the entire candidate checked for duplicate keys and valid JSON.
    const removeAt = extraCloser ? index + 1 + tail.indexOf('}') : index
    const parsed = parseSchemaJson(text.slice(0, removeAt) + text.slice(removeAt + 1))
    const value = asRecord(parsed?.value)
    if (!Array.isArray(value.entries)) return null
    if (extraCloser) return { value, kind: 'memory_commit_extra_root_closer_removed' } as const

    const keys = Object.keys(value)
    const promise = asRecord(value.reply_promise)
    if (keys.length !== 2 || keys[0] !== 'entries' || keys[1] !== 'reply_promise' ||
        Object.keys(promise).length !== 2 || promise.made !== false || promise.backed_by !== null) return null
    return { value, kind: 'memory_commit_premature_root_closer_removed' } as const
  }
  return null
}

/** Keep complete read arguments when only the final runtime-notes containers are unclosed.
 * Nothing inside the business fields is repaired; their unchanged strict schema still runs.
 */
function recoverReadBeforePrivateNotes(value: string): Record<string, unknown> | null {
  const text = value.trim()
  if (!text.startsWith('{') || !text.endsWith('}')) return null
  let depth = 0, inString = false, escaped = false, fieldStart = 1
  const business: Record<string, unknown> = {}
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) { escaped = false; continue }
      if (char === '\\') { escaped = true; continue }
      if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; continue }
    if (char === '{' || char === '[') depth += 1
    if (char === '}' || char === ']') depth -= 1
    if (char !== ',' || depth !== 1) continue
    // Each whole root field must independently parse, with no duplicate business keys.
    let field: Record<string, unknown>
    try { field = asRecord(JSON.parse(`{${text.slice(fieldStart, index)}}`)) } catch { return null }
    const keys = Object.keys(field)
    if (keys.length !== 1 || ['private_read_notes', '__proto__', 'constructor', 'prototype'].includes(keys[0]!) ||
        Object.prototype.hasOwnProperty.call(business, keys[0]!)) return null
    Object.assign(business, field)
    fieldStart = index + 1
    const tail = text.slice(fieldStart).match(/^\s*"private_read_notes"\s*:/)
    if (!tail) continue
    if (!Array.isArray(business.reads) || !business.reads.length) return null
    // Treat the last brace as the explicit root end. Only omitted closing containers in the
    // inert metadata may be supplied for validation; no strings/values/commas are invented.
    const metadata = text.slice(fieldStart + tail[0].length, -1).trim()
    if (!metadata.startsWith('{')) return null
    const stack: string[] = []
    let quoted = false, slash = false, quoteStart = 0, rootReads = false
    for (let at = 0; at < metadata.length; at += 1) {
      const token = metadata[at]
      if (quoted) {
        if (slash) { slash = false; continue }
        if (token === '\\') { slash = true; continue }
        if (token === '"') {
          quoted = false
          if (stack.length === 1 && /^\s*:/.test(metadata.slice(at + 1))) {
            let key: unknown
            try { key = JSON.parse(metadata.slice(quoteStart, at + 1)) } catch { return null }
            if (key !== 'reads' || rootReads) return null
            rootReads = true
          }
        }
        continue
      }
      if (token === '"') { quoted = true; quoteStart = at; continue }
      if (token === '{' || token === '[') stack.push(token === '{' ? '}' : ']')
      if ((token === '}' || token === ']') && stack.pop() !== token) return null
    }
    if (quoted || !stack.length) return null
    try {
      const notes = JSON.parse(metadata + [...stack].reverse().join(''))
      // A later business field cannot be swallowed as an unknown metadata key. These checks
      // establish only the reserved wrapper boundary; no note is accepted as source evidence.
      if (!notes || Object.keys(notes).some(key => key !== 'reads') || !Array.isArray(notes.reads) || !notes.reads.length) return null
      for (const read of notes.reads) {
        if (!read || Object.keys(read).some(key => !['read_id', 'sources'].includes(key)) ||
            typeof read.read_id !== 'string' || !Array.isArray(read.sources) || !read.sources.length) return null
        for (const source of read.sources) if (!source || Object.keys(source).some(key => !['source_ref', 'notes'].includes(key)) ||
          typeof source.source_ref !== 'string' || typeof source.notes !== 'string') return null
      }
    } catch { return null }
    return business
  }
  return null
}

function truncatedArguments(): Pick<
  SaraToolCall,
  'arguments_json' | 'raw_arguments_text' | 'validation_error'
> {
  // Deliberately no raw_arguments_text: a cut argument string is neither replayable nor safe to
  // keep, and the empty object is inert only because the typed error refuses the call.
  return {
    arguments_json: {},
    raw_arguments_text: undefined,
    validation_error: {
      code: PROVIDER_OUTPUT_TRUNCATED,
      message: PROVIDER_OUTPUT_TRUNCATED_MESSAGE,
    },
  }
}

/** Observed provider forms, before closing-reply and private-pass schema admission.
 * Native validators still own acceptance. No values, citations or owner authority are inferred.
 */
function normalizeObservedProviderForms(toolName: string, value: unknown, callId: string,
  originalArgumentsText?: string, syntaxRepairKind?: string): Record<string, unknown> {
  let root = asRecord(value)
  const changes: Record<string, number> = syntaxRepairKind ? { [syntaxRepairKind]: 1 } : {}
  if (toolName === 'chat_message_create' && typeof root.sources === 'string') {
    const source = root.sources
    const decoded = parseSchemaJson(source)
    if (source === '') {
      root = { ...root, sources: null }; changes.chat_sources_empty_to_null = 1
    } else if (decoded && Array.isArray(decoded.value) && !containsAuthorityFields(decoded.value)) {
      root = { ...root, sources: decoded.value }; changes.chat_sources_json_array = 1
    } else if (!/^\s*[\[{]/u.test(source)) {
      root = { ...root, sources: [source] }; changes.chat_sources_singleton = 1
    }
  }
  if (toolName === 'memory_commit') {
    // Presentation fields from other tools convey no memory intent or authority.
    root = { ...root }
    for (const key of ['status_message', 'private_read_notes']) {
      if (!Object.hasOwn(root, key)) continue
      delete root[key]
      changes[`memory_commit_${key}_removed`] = 1
    }
    if (typeof root.entries === 'string') {
      const isEntries = (value: unknown): value is Record<string, unknown>[] =>
        Array.isArray(value) && value.every(entry => entry !== null && typeof entry === 'object' && !Array.isArray(entry))
      let decoded: unknown
      try { decoded = JSON.parse(root.entries) } catch {
        const repaired = repairToolArgumentsJson('{"entries":' + root.entries + '}', value => isEntries(value.entries), {
          commaClosesOnlyBeforeValue: true, allowMixedEscapedQuotes: true,
        })
        // This path only escapes authored text; no bracket completion or comma deletion.
        if (repaired?.kinds.every(kind => kind === 'unescaped_quote' || kind === 'unescaped_control_character')) {
          decoded = repaired.value.entries
          console.info('[tool_argument_json_repair_applied]', {
            tool: toolName, tool_call_id: callId,
            original_args_hash: crypto.createHash('sha256').update(originalArgumentsText ?? JSON.stringify(value)).digest('hex'),
            repair_input_hash: repaired.originalArgsHash, edit_input_scope: 'memory_commit.entries_wrapped_json',
            applied_edits: repaired.appliedEdits, candidate_count: repaired.candidateCount,
            valid_candidate_count: repaired.validCandidateCount,
          })
        }
      }
      if (isEntries(decoded)) {
        root.entries = decoded
        changes.memory_commit_entries_string_decoded = 1
      }
    }
    if (Array.isArray(root.entries)) {
      const used = new Set(root.entries.map(entry => asRecord(entry).ref)
        .filter((ref): ref is string => typeof ref === 'string' && ref.length > 0))
      const backedBy = asRecord(root.reply_promise).backed_by
      const fillRefs = !(typeof backedBy === 'string' && !used.has(backedBy))
      let nextRef = 1
      root.entries = root.entries.map(entry => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
        const item = { ...asRecord(entry) }
        if (fillRefs && !(typeof item.ref === 'string' && item.ref.length > 0)) {
          while (used.has(`e${nextRef}`)) nextRef++
          item.ref = `e${nextRef++}`; used.add(item.ref as string)
          changes.memory_commit_entry_ref_assigned = (changes.memory_commit_entry_ref_assigned ?? 0) + 1
        }
        for (const key of ['target', 'valid_from', 'valid_until', 'occurred_at', 'instruction', 'scope',
          'dimension', 'disclosure', 'allowed_recipients', 'contains_credential', 'weekly_priority']) {
          if (item[key] !== null) continue
          delete item[key]
          changes.memory_commit_form_default = (changes.memory_commit_form_default ?? 0) + 1
        }
        // Collapse repeated enum spellings only; never infer an authority field.
        for (const key of ['scope', 'kind', 'dimension', 'wording']) {
          const value = item[key]
          if (typeof value !== 'string' || !value.includes(',')) continue
          const parts = value.split(',').map(part => part.trim())
          if (!parts[0] || !parts.every(part => part === parts[0])) continue
          item[key] = parts[0]
          changes.memory_commit_form_default = (changes.memory_commit_form_default ?? 0) + 1
        }
        return item
      })
    }
    const promise = asRecord(root.reply_promise)
    if (promise.made === false && !Object.hasOwn(promise, 'backed_by')) {
      root.reply_promise = { ...promise, backed_by: null }
      changes.memory_commit_form_default = (changes.memory_commit_form_default ?? 0) + 1
    }
  }
  if (toolName === 'memory_commit' && Array.isArray(root.entries)) {
    const entries = root.entries.map(entry => {
      const note = asRecord(entry)
      if (note.kind !== 'chat_note') return entry
      let candidate = note
      if (!Object.hasOwn(note, 'sources')) {
        candidate = { ...candidate, sources: [] }
        changes.chat_note_missing_sources = (changes.chat_note_missing_sources ?? 0) + 1
      }
      if (Object.hasOwn(note, 'occurred_at')) {
        candidate = { ...candidate }; delete candidate.occurred_at
        changes.chat_note_occurred_at_removed = (changes.chat_note_occurred_at_removed ?? 0) + 1
      }
      return candidate
    })
    if (Object.keys(changes).length) root = { ...root, entries }
  }
  if (Object.keys(changes).length) console.info('[tool_argument_normalization] ' + JSON.stringify({
    tool: toolName, tool_call_id: callId, repair_kind: Object.keys(changes).join(','), changes,
  }))
  return root
}

function parseArguments(input: {
  callId: string
  toolName: string
  value: unknown
  outputTruncated?: boolean
}): Pick<SaraToolCall, 'arguments_json' | 'raw_arguments_text' | 'validation_error' | 'lost_call'> {
  // Refuse truncated effect calls. For chat only, a complete authored content string can still
  // be delivered when the cut affected trailing metadata rather than the reply itself.
  if (input.outputTruncated) {
    const reply = input.toolName === 'chat_message_create' ? recoverCompleteChatReply(input.value) : null
    return reply ? { arguments_json: reply, raw_arguments_text: typeof input.value === 'string' ? input.value : JSON.stringify(input.value) } : truncatedArguments()
  }

  if (typeof input.value === 'string') {
    let parsedSuccessfully = false
    try {
      const parsed = JSON.parse(input.value)
      parsedSuccessfully = true
      return {
        arguments_json: normalizeObservedProviderForms(input.toolName, parsed, input.callId, input.value),
        raw_arguments_text: input.value,
      }
    } catch {
      if (!parsedSuccessfully && input.toolName === 'memory_commit') {
        const repair = recoverMemoryCommitRootCloser(input.value)
        if (repair) return {
          arguments_json: normalizeObservedProviderForms(input.toolName, repair.value, input.callId, input.value, repair.kind),
          raw_arguments_text: input.value,
        }
      }
      const reply = input.toolName === 'chat_message_create' ? recoverCompleteChatReply(input.value)
        : input.toolName === 'workspace_read' ? recoverReadBeforePrivateNotes(input.value) : null
      if (reply) return { arguments_json: reply, raw_arguments_text: input.value }
      const complete = input.toolName === 'workspace_read' ? readsBeforeLostCall(input.value) : null
      if (complete) return { arguments_json: normalizeObservedProviderForms(input.toolName, complete, input.callId),
        raw_arguments_text: input.value, lost_call: true }
      return {
        arguments_json: {},
        raw_arguments_text: input.value,
        validation_error: {
          code: 'TOOL_ARGUMENTS_INVALID_JSON',
          message: 'Nothing ran because the JSON is incomplete or invalid, resend the full call as one valid JSON object.',
        },
      }
    }
  }

  return {
    arguments_json: normalizeObservedProviderForms(input.toolName, input.value, input.callId,
      input.value === undefined ? undefined : JSON.stringify(input.value)),
    raw_arguments_text: input.value === undefined ? undefined : JSON.stringify(input.value),
  }
}

function normalizeOpenAIStyleToolCalls(
  rawCalls: unknown,
  providerName: string,
  options: ToolCallNormalizationOptions = {}
): SaraToolCall[] {
  const calls = Array.isArray(rawCalls) ? rawCalls : []
  return calls
    .map((raw, index): SaraToolCall | null => {
      const record = asRecord(raw)
      const fn = asRecord(record.function)
      const toolName = String(fn.name || record.name || '')
      if (!toolName) return null
      const providerCallId = String(record.id || record.call_id || crypto.randomUUID())
      const call: SaraToolCall = {
        id: providerCallId,
        name: toolName,
        provider_name: providerName,
        provider_call_id: providerCallId,
        index,
        ...parseArguments({
          callId: providerCallId,
          toolName,
          value: fn.arguments ?? record.arguments,
          outputTruncated: options.outputTruncated,
        }),
      }
      const deltas = (raw as { raw_tool_deltas?: readonly unknown[] } | null)?.raw_tool_deltas
      if (deltas && (call.lost_call || call.validation_error?.code === 'TOOL_ARGUMENTS_INVALID_JSON'))
        Object.defineProperty(call, 'raw_tool_deltas', { value: deltas, enumerable: false })
      return call
    })
    .filter((call): call is SaraToolCall => Boolean(call))
}

export class ToolCallNormalizer {
  fromOpenAIChat(raw: unknown, options: ToolCallNormalizationOptions = {}): SaraToolCall[] {
    const record = asRecord(raw)
    return normalizeOpenAIStyleToolCalls(record.tool_calls ?? raw, 'openai', options)
  }

  fromOpenAIResponses(raw: unknown, options: ToolCallNormalizationOptions = {}): SaraToolCall[] {
    const output = Array.isArray(raw)
      ? raw
      : Array.isArray(asRecord(raw).output)
        ? (asRecord(raw).output as unknown[])
        : []
    return output
      .filter((item) => asRecord(item).type === 'function_call')
      .map((item, index): SaraToolCall | null => {
        const record = asRecord(item)
        const toolName = String(record.name || '')
        if (!toolName) return null
        const providerCallId = String(record.call_id || record.id || crypto.randomUUID())
        return {
          id: providerCallId,
          name: toolName,
          provider_name: 'openai',
          provider_call_id: providerCallId,
          index,
          ...parseArguments({
            callId: providerCallId,
            toolName,
            value: record.arguments,
            outputTruncated: options.outputTruncated,
          }),
        }
      })
      .filter((call): call is SaraToolCall => Boolean(call))
  }

  fromDeepSeekChat(raw: unknown, options: ToolCallNormalizationOptions = {}): SaraToolCall[] {
    const record = asRecord(raw)
    return normalizeOpenAIStyleToolCalls(record.tool_calls ?? raw, 'deepseek', options)
  }

  fromAnthropicMessages(raw: unknown, options: ToolCallNormalizationOptions = {}): SaraToolCall[] {
    const blocks = Array.isArray(raw)
      ? raw
      : Array.isArray(asRecord(raw).content)
        ? (asRecord(raw).content as unknown[])
        : []
    return blocks
      .filter((block) => asRecord(block).type === 'tool_use')
      .map((block, index): SaraToolCall | null => {
        const record = asRecord(block)
        const toolName = String(record.name || '')
        if (!toolName) return null
        const providerCallId = String(record.id || crypto.randomUUID())
        return {
          id: providerCallId,
          name: toolName,
          ...parseArguments({ callId: providerCallId, toolName, value: record.input,
            outputTruncated: options.outputTruncated }),
          provider_name: 'anthropic',
          provider_call_id: providerCallId,
          index,
        }
      })
      .filter((call): call is SaraToolCall => Boolean(call))
  }

  fromZaiChat(raw: unknown, options: ToolCallNormalizationOptions = {}): SaraToolCall[] {
    const record = asRecord(raw)
    return normalizeOpenAIStyleToolCalls(record.tool_calls ?? raw, 'zai', options)
  }
}

export const toolCallNormalizer = new ToolCallNormalizer()
