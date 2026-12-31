import { createHash } from 'node:crypto'
import { canonicalJson } from '../../toolbroker/capabilities/CapabilityGraphContracts'
import type {
  UconnectorFieldDirection,
  UconnectorFieldValueType,
  UconnectorResourceOperation,
  UconnectorOperationEffectAssessment,
  UconnectorWriteOperationRole,
} from './types'

/** Changes to documentation or operation mechanics invalidate the assessment and its opt-in. */
export function operationEffectFingerprint(operation: UconnectorResourceOperation): string {
  return createHash('sha256').update(canonicalJson({
    method: operation.method.toUpperCase(), path: operation.path,
    operation_id: operation.operation_id ?? null,
    summary: operation.summary ?? null, description: operation.description ?? null,
    documentation: operation.documentation ? {
      source_url: operation.documentation.source_url, excerpt: operation.documentation.excerpt,
    } : null,
    schema: operation.schema_json ?? null,
  })).digest('hex')
}

export function currentOperationEffect(
  operation: UconnectorResourceOperation
): UconnectorOperationEffectAssessment | null {
  const assessment = operation.effect_assessment
  return assessment?.schema === 'sara.uconnector.operation_effect.v1' &&
    assessment.operation_fingerprint === operationEffectFingerprint(operation)
    ? assessment : null
}

export interface OperationEffectAuthorizationSnapshot {
  assessment_id: string
  operation_fingerprint: string
  authorization_revision: number
}

/** Reuse the saved assessment and opt-in; unknown/stale/disabled operations never authorize egress. */
export function authorizedOperationEffect(operation: UconnectorResourceOperation): UconnectorOperationEffectAssessment | null {
  const assessment = currentOperationEffect(operation)
  if (!assessment || assessment.effects.length === 0 || assessment.effects.includes('unknown') ||
    (assessment.effects.includes('read') && assessment.effects.length !== 1) ||
    assessment.authorization?.enabled !== true || !Number.isSafeInteger(assessment.authorization.revision) ||
    assessment.authorization.revision < 0) return null
  const risky = assessment.effects.some(effect =>
    effect === 'irreversible' || effect === 'send_to_third_parties' || effect === 'delete')
  return !risky || (assessment.authorization.revision > 0 && assessment.authorization.enabled_by &&
    assessment.authorization.enabled_at) ? assessment : null
}

export function operationEffectAuthorizationSnapshot(operation: UconnectorResourceOperation): OperationEffectAuthorizationSnapshot | null {
  const assessment = authorizedOperationEffect(operation)
  return assessment ? { assessment_id: assessment.id, operation_fingerprint: assessment.operation_fingerprint,
    authorization_revision: assessment.authorization.revision } : null
}

export function operationRequiresSecondConfirmation(operation: UconnectorResourceOperation): boolean {
  const effects = currentOperationEffect(operation)?.effects ?? ['unknown']
  return effects.includes('irreversible') || effects.includes('send_to_third_parties')
}

const READ_ROOT_CANDIDATES = ['data', 'items', 'results', 'records', 'objects']
const NORMALIZED_VALUE_LIMIT = 900

export interface FieldIndexSource {
  field_key: string
  external_path: string
  value_type?: UconnectorFieldValueType | null
  direction?: UconnectorFieldDirection | null
}

export interface NormalizedFieldIndexValue {
  field_key: string
  field_path: string
  value_type: UconnectorFieldValueType
  value_text: string | null
  value_number: number | null
  value_date: Date | null
  value_bool: boolean | null
  value_json: unknown | null
  normalized_value: string | null
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  const object = value as Record<string, unknown>
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`)
    .join(',')}}`
}

export function hashPayload(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex')
}

export function getValueAtPath(value: unknown, path: string | null | undefined): unknown {
  const normalized = path?.trim()
  if (!normalized) return value
  return normalized.split('.').reduce<unknown>((current, segment) => {
    if (current === null || typeof current === 'undefined') return undefined
    if (Array.isArray(current)) {
      const index = Number.parseInt(segment, 10)
      return Number.isFinite(index) ? current[index] : undefined
    }
    if (typeof current !== 'object') return undefined
    return (current as Record<string, unknown>)[segment]
  }, value)
}

/**
 * Keys that mean "this object is a record, and this is which one". Deliberately wider than the
 * primary-identity list used for comparison: here the question is only whether the object
 * identifies itself at all, and a false negative (treating a record as an envelope) is the
 * expensive direction. An API envelope carrying `success`/`data`/`meta` has none of these.
 */
const RECORD_IDENTITY_KEYS = [
  'id',
  'external_id',
  'ref',
  'uuid',
  'identifier',
  'number',
  'code',
  'key',
]

function objectCarriesRecordIdentity(value: Record<string, unknown>): boolean {
  return RECORD_IDENTITY_KEYS.some((key) => {
    const candidate = value[key]
    return typeof candidate === 'string' || typeof candidate === 'number'
  })
}

export function extractRecordsFromResponse(
  value: unknown,
  responseRootPath?: string | null,
  /**
   * True only for a single-record (`get_detail`) read where the caller did not supply an
   * explicit `responseRootPath`. A detail fetch's response body IS the record — it must not be
   * scanned for a nested `data`/`items`/`results`/`records` key, because that key can just as
   * legitimately be a field of the record itself (e.g. a Moco invoice's own `items` line-item
   * array) as it can be a list wrapper. List reads never pass this; an explicit
   * `responseRootPath` always takes precedence over it, so a connector whose single-record shape
   * genuinely wraps the record under a key keeps working by declaring that root explicitly
   * instead of relying on the guess. Default `false` preserves every existing caller's behaviour
   * unchanged. See recordUtils.test.ts for the real captured Moco fixture this guards.
   */
  singleRecord = false
): Record<string, unknown>[] {
  const rooted = responseRootPath ? getValueAtPath(value, responseRootPath) : value
  if (!responseRootPath && singleRecord) {
    if (Array.isArray(rooted)) {
      // A single-record read that got an array back has nothing safe to guess about — return
      // it as-is rather than reach into it; the caller's own count/identity checks decide.
      return rooted.filter(
        (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object'
      )
    }
    if (!rooted || typeof rooted !== 'object') return []
    const body = rooted as Record<string, unknown>
    /*
     * Two provider shapes both answer a detail GET with a single object, and they need opposite
     * handling:
     *
     *   Moco    `GET /invoices/{id}` -> { id, identifier, …, items: [ …line items… ] }
     *   Pipedrive `GET /deals/{id}`  -> { success: true, data: { id, … } }
     *
     * Returning the body verbatim is right for the first and silently wrong for the second;
     * scanning for `data`/`items`/… is right for the second and silently wrong for the first
     * (this is the #518 bug). What separates them is whether the body is itself record-shaped:
     * a record carries its own identity, an envelope does not. So: if the body identifies
     * itself, it IS the record and its own `items` field is left alone; otherwise unwrap the
     * envelope. An explicit `responseRootPath` still overrides both and is the escape hatch for
     * any shape this cannot read.
     */
    if (objectCarriesRecordIdentity(body)) return [body]
    for (const key of READ_ROOT_CANDIDATES) {
      if (!Object.prototype.hasOwnProperty.call(body, key)) continue
      const candidate = body[key]
      if (Array.isArray(candidate)) {
        return candidate.filter(
          (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object'
        )
      }
      if (candidate && typeof candidate === 'object') {
        return [candidate as Record<string, unknown>]
      }
      return []
    }
    return [body]
  }
  if (Array.isArray(rooted)) {
    return rooted.filter(
      (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object'
    )
  }
  if (rooted && typeof rooted === 'object') {
    const object = rooted as Record<string, unknown>
    for (const key of READ_ROOT_CANDIDATES) {
      if (!Object.prototype.hasOwnProperty.call(object, key)) continue
      const candidate = object[key]
      if (Array.isArray(candidate)) {
        return candidate.filter(
          (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object'
        )
      }
      if (candidate && typeof candidate === 'object') {
        return [candidate as Record<string, unknown>]
      }
      return []
    }
    return [object]
  }
  return []
}

/**
 * Identity keys checked when verifying that a single-record read returned the record that was
 * actually asked for. EVERY key present on the record is compared and the read is rejected only
 * when none of them carries the requested identifier.
 *
 * Comparing only the first key present -- the original #580 shape -- rejects correct responses: a
 * detail read addressed by a business reference (`/invoices/ref/{ref}`, or a resource whose
 * activation `external_id_path` is not the provider's primary key, which the controlled-write
 * canary binds into the trailing `{id}` parameter) legitimately comes back carrying both that
 * reference and the record's own numeric `id`. Requiring ALL present keys to match would reject
 * the same responses for the same reason. Matching any one of them keeps the true positive --
 * a record whose every identity value names a different object -- and drops the false one.
 */
const SINGLE_RECORD_IDENTITY_KEYS = ['id', 'external_id', 'ref', 'uuid'] as const

/**
 * Read-mode discriminator for a provider operation, derived from the operation path alone so it
 * holds for every connector rather than for one provider's quirk.
 *
 * A REST path whose LAST segment is a path parameter addresses exactly one record
 * (`/invoices/{id}`, `/events/:id`, `/invoices/{id}.json`). A path parameter anywhere else
 * addresses a collection scoped by that parameter (`/deals/{id}/flow`, `/projects/{id}/tasks`),
 * and a path with no parameter at all is a plain list (`/invoices`). Counting parameters is not
 * enough — `/deals/{id}/flow` has exactly one and is still a list — which is why this is a
 * separate predicate from `operationPathUsesExactTarget`.
 */
export function pathTemplateTargetsSingleRecord(pathTemplate: string | null | undefined): boolean {
  const withoutQuery = (pathTemplate ?? '').split('?')[0] ?? ''
  const segments = withoutQuery.split('/').filter((segment) => segment.length > 0)
  const last = segments[segments.length - 1]
  if (!last) return false
  return /^\{[^}]+\}(\.[A-Za-z0-9]+)?$/.test(last) || /^:[A-Za-z0-9_]+(\.[A-Za-z0-9]+)?$/.test(last)
}

/**
 * The identifier a single-record read actually asked the provider for: the value bound to the
 * trailing path parameter. Returns null when the path is not a single-record path or the value
 * was not supplied, in which case no identity comparison is possible and none is made.
 */
export function requestedSingleRecordId(
  pathTemplate: string | null | undefined,
  pathParams: Record<string, string | number | boolean | null | undefined> | null | undefined
): string | null {
  if (!pathTemplateTargetsSingleRecord(pathTemplate)) return null
  const names = pathTemplateParameterNames((pathTemplate ?? '').split('?')[0] ?? '')
  const trailing = names[names.length - 1]
  if (!trailing || !pathParams) return null
  const raw = pathParams[trailing] ?? pathParams.external_id ?? pathParams.id
  if (raw === null || typeof raw === 'undefined') return null
  const normalized = String(raw).trim()
  return normalized || null
}

export interface SingleRecordReadViolation {
  reason: 'not_exactly_one_record' | 'identity_mismatch'
  requested_id: string | null
  returned_record_count: number
  returned_id: string | null
}

/**
 * Adapter-agnostic invariant for a single-record read: the provider must have returned exactly
 * one record, and — when the request named a concrete identifier and the record exposes a
 * primary identity key — that record must be the one asked for.
 *
 * This is deliberately independent of WHY a mismatch happened, so it also catches the next
 * unknown provider shape that trips the same failure mode. It exists because the failure it
 * guards is silent: a wrong-shaped provider response previously came back with a success status,
 * so nothing downstream — including the model — could tell a wrong record from a right one.
 * Returns null when the read is sound.
 */
export function checkSingleRecordReadResult(
  records: Record<string, unknown>[],
  requestedId: string | null
): SingleRecordReadViolation | null {
  if (records.length !== 1) {
    return {
      reason: 'not_exactly_one_record',
      requested_id: requestedId,
      returned_record_count: records.length,
      returned_id: null,
    }
  }
  const record = records[0]!
  if (!requestedId) return null
  const returnedIds = SINGLE_RECORD_IDENTITY_KEYS.filter((key) => {
    const value = record[key]
    return typeof value === 'string' || typeof value === 'number'
  }).map((key) => String(record[key]).trim())
  // A record exposing no identity key at all cannot be compared; the count check still applies.
  if (returnedIds.length === 0) return null
  if (returnedIds.includes(requestedId)) return null
  return {
    reason: 'identity_mismatch',
    requested_id: requestedId,
    returned_record_count: records.length,
    // The primary identity key present, which is what the operator sees in the error message.
    returned_id: returnedIds[0]!,
  }
}

export function valueToDisplayString(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback
}

export function normalizeObjectType(input: string): string {
  const normalized = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (!normalized) {
    throw new Error('Object type is required')
  }
  return normalized.slice(0, 180)
}

export function buildDefaultObjectType(connectionId: string, resourceKey: string): string {
  return normalizeObjectType(`uconnector.${connectionId.slice(0, 8)}.${resourceKey}`)
}

export function applyPathTemplate(
  template: string,
  values: Record<string, string | null | undefined>
): string {
  const resolveValue = (key: string): string => {
    const value = values[key] ?? values.external_id ?? values.id
    if (!value) {
      throw new Error(`Missing value for path template variable "${key}"`)
    }
    return encodeURIComponent(value)
  }
  return template
    .replace(/\{([^}]+)\}/g, (_match, key: string) => resolveValue(key))
    .replace(/(^|\/):([A-Za-z0-9_]+)(?=\/|\?|$)/g, (_match, prefix: string, key: string) => {
      return `${prefix}${resolveValue(key)}`
    })
}

export function operationBindingIsCompatible(
  role: UconnectorWriteOperationRole | 'list' | 'get',
  methodValue: string
): boolean {
  const method = methodValue.toUpperCase()
  if (role === 'delete') return method === 'DELETE'
  if (method === 'DELETE') return false
  if (role === 'list' || role === 'get') return method === 'GET'
  return method !== 'GET' && ['POST', 'PUT', 'PATCH'].includes(method)
}

export function operationPathUsesExactTarget(pathTemplate: string): boolean {
  return pathTemplateParameterNames(pathTemplate).length === 1
}

export function pathTemplateParameterNames(pathTemplate: string): string[] {
  const names = [
    ...Array.from(pathTemplate.matchAll(/\{([^}]+)\}/g), (match) => match[1]!),
    ...Array.from(
      pathTemplate.matchAll(/(^|\/):([A-Za-z0-9_]+)(?=\/|\?|$)/g),
      (match) => match[2]!
    ),
  ]
  return Array.from(new Set(names))
}

export function applyExactTargetPathTemplate(
  pathTemplate: string,
  targetExternalId: string
): string {
  const parameterNames = pathTemplateParameterNames(pathTemplate)
  if (parameterNames.length !== 1) {
    throw new Error('Exact-target operation path must contain exactly one path parameter')
  }
  return applyPathTemplate(pathTemplate, { [parameterNames[0]!]: targetExternalId })
}

export function appendQueryParams(
  path: string,
  params: Record<string, string | number | boolean | null | undefined>
): string {
  const entries = Object.entries(params).filter(
    ([, value]) => value !== null && value !== undefined && value !== ''
  )
  if (entries.length === 0) return path
  const [base, existing = ''] = path.split('?')
  const search = new URLSearchParams(existing)
  for (const [key, value] of entries) {
    search.set(key, String(value))
  }
  return `${base}?${search.toString()}`
}

function hasTemplateParams(path: string): boolean {
  return /\{[^}]+\}|:[A-Za-z0-9_]+/.test(path)
}

export function operationSearchText(operation: UconnectorResourceOperation): string {
  return `${operation.path} ${operation.operation_id ?? ''} ${operation.summary ?? ''}`
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_./-]+/g, ' ')
    .toLowerCase()
}

function isActionOperation(operation: UconnectorResourceOperation): boolean {
  const assessment = authorizedOperationEffect(operation)
  return !assessment || assessment.effects.some(effect =>
    effect !== 'create_draft' && effect !== 'change')
}

/** A current model assessment, not a verb or path name, owns safe-read authority. */
export function isSafeReadOperation(operation: UconnectorResourceOperation): boolean {
  const assessment = authorizedOperationEffect(operation)
  if (assessment?.effects.length !== 1 || assessment.effects[0] !== 'read') return false
  if (operation.method.toUpperCase() === 'MCP') {
    return assessment.provider === 'mcp' && operation.schema_json?.read_only_hint === true &&
      assessment.authorization.revision > 0 &&
      Boolean(assessment.authorization.enabled_by && assessment.authorization.enabled_at)
  }
  return operation.method.toUpperCase() === 'GET'
}

/** Automatic verification/preview must not invent required provider inputs. */
export function hasRequiredOperationInputs(operation: UconnectorResourceOperation): boolean {
  if (hasTemplateParams(operation.path)) return true
  const schema = operation.schema_json ?? {}
  if (schema.requestBody?.required === true) return true
  return Array.isArray(schema.parameters) && schema.parameters.some(
    (parameter: any) => parameter?.required === true &&
      ['path', 'query', 'header', 'cookie', 'body', 'formData'].includes(parameter.in)
  )
}

export function inferOperation(
  operations: UconnectorResourceOperation[],
  role: UconnectorWriteOperationRole | 'list' | 'get',
  readAuthorized: (operation: UconnectorResourceOperation) => boolean = isSafeReadOperation
): UconnectorResourceOperation | null {
  const method = (value: string) => value.toUpperCase()
  if (role === 'list') {
    return (
      operations.find((item) => readAuthorized(item) && !hasTemplateParams(item.path)) ??
      null
    )
  }
  if (role === 'get') {
    return (
      operations.find((item) => readAuthorized(item) && pathTemplateTargetsSingleRecord(item.path)) ??
      null
    )
  }
  if (role === 'create') {
    return (
      operations.find(
        (item) =>
          method(item.method) === 'POST' &&
          !hasTemplateParams(item.path) &&
          !isActionOperation(item)
      ) ?? null
    )
  }
  if (role === 'update') {
    return (
      operations.find(
        (item) =>
          ['PATCH', 'PUT'].includes(method(item.method)) &&
          hasTemplateParams(item.path) &&
          !isActionOperation(item)
      ) ??
      operations.find(
        (item) =>
          method(item.method) === 'POST' && hasTemplateParams(item.path) && !isActionOperation(item)
      ) ??
      null
    )
  }
  if (role === 'comment') {
    return (
      operations.find((item) => {
        const haystack =
          `${item.path} ${item.operation_id ?? ''} ${item.summary ?? ''}`.toLowerCase()
        return method(item.method) === 'POST' && !isActionOperation(item) && /(comment|note|activity|remark)/.test(haystack)
      }) ?? null
    )
  }
  if (role === 'delete') {
    return (
      operations.find(
        (item) => method(item.method) === 'DELETE' && operationPathUsesExactTarget(item.path) &&
          authorizedOperationEffect(item)?.effects.includes('delete')
      ) ?? null
    )
  }
  return null
}

export function buildPayloadDiff(
  before: Record<string, unknown> | null,
  after: Record<string, unknown>
): Record<string, unknown> {
  if (!before) {
    return {
      mode: 'create',
      before: null,
      after,
      changed_fields: Object.keys(after).sort(),
    }
  }

  const changedFields = Array.from(new Set([...Object.keys(before), ...Object.keys(after)]))
    .filter((key) => stableStringify(before[key]) !== stableStringify(after[key]))
    .sort()

  return {
    mode: 'update',
    before,
    after,
    changed_fields: changedFields,
  }
}

function capNormalizedValue(value: string | null): string | null {
  if (!value) return null
  return value.slice(0, NORMALIZED_VALUE_LIMIT)
}

function parseNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const normalized = value.trim().replace(/\s/g, '').replace(',', '.')
    if (!normalized) return null
    const parsed = Number(normalized)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function parseDate(value: unknown): Date | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }
  return null
}

function parseBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (['true', '1', 'yes', 'y', 'ja'].includes(normalized)) return true
    if (['false', '0', 'no', 'n', 'nein'].includes(normalized)) return false
  }
  if (typeof value === 'number') {
    if (value === 1) return true
    if (value === 0) return false
  }
  return null
}

function toTextValue(value: unknown): string | null {
  if (value === null || typeof value === 'undefined') return null
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return stableStringify(value)
}

function toJsonValue(value: unknown): unknown | null {
  if (value === null || typeof value === 'undefined') return null
  if (typeof value === 'object') return value
  return null
}

export function normalizeFieldIndexValue(
  field: FieldIndexSource,
  payload: Record<string, unknown>
): NormalizedFieldIndexValue | null {
  const fieldKey = field.field_key.trim()
  const fieldPath = field.external_path.trim()
  if (!fieldKey || !fieldPath || field.direction === 'write') return null

  const valueType = field.value_type ?? 'string'
  const value = getValueAtPath(payload, fieldPath)
  const valueText = toTextValue(value)
  const valueNumber = valueType === 'number' || valueType === 'currency' ? parseNumber(value) : null
  const valueDate = valueType === 'date' || valueType === 'datetime' ? parseDate(value) : null
  const valueBool = valueType === 'boolean' ? parseBoolean(value) : null
  const normalized =
    valueDate?.toISOString() ??
    (valueNumber !== null ? String(valueNumber) : null) ??
    (valueBool !== null ? String(valueBool) : null) ??
    valueText?.trim().toLowerCase() ??
    null

  return {
    field_key: fieldKey,
    field_path: fieldPath,
    value_type: valueType,
    value_text: valueText,
    value_number: valueNumber,
    value_date: valueDate,
    value_bool: valueBool,
    value_json: toJsonValue(value),
    normalized_value: capNormalizedValue(normalized),
  }
}

export function buildFieldIndexRows(
  fields: FieldIndexSource[],
  payload: Record<string, unknown>
): NormalizedFieldIndexValue[] {
  const byKey = new Map<string, NormalizedFieldIndexValue>()
  for (const field of fields) {
    const row = normalizeFieldIndexValue(field, payload)
    if (row) byKey.set(row.field_key, row)
  }
  return Array.from(byKey.values())
}
