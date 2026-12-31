import { createHash } from 'node:crypto'

import { z } from 'zod'

import {
  serializedJsonPayloadBytes,
  type JsonValue,
} from '../../../security/AuthenticatedJsonPayloadCipher'
import { SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES } from '../security/SemanticWikiRevisionPayloadAdapter'

export const TENANT_WIDE_WIKI_WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000'
export const OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION = 'v1'
export const OBJECT_WIKI_REVISION_SOURCE_SCHEMA = 'sara.object-wiki-revision-source.v1'

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const NIL_UUID = '00000000-0000-0000-0000-000000000000'
const HASH_PATTERN = /^[a-f0-9]{64}$/
const CLIENT_REVISION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const BASE_HEAD_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/

const NonNilUuidSchema = z
  .string()
  .regex(UUID_PATTERN)
  .refine((value) => value.toLowerCase() !== NIL_UUID)
  .transform((value) => value.toLowerCase())

const NullableNonNilUuidSchema = NonNilUuidSchema.nullable()

const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ])
)

const JsonObjectSchema = z.record(z.string(), JsonValueSchema)

export const ObjectWikiRevisionSensitivitySchema = z.enum([
  'public',
  'internal',
  'confidential',
  'sensitive',
  'restricted',
])
export type ObjectWikiRevisionSensitivity = z.infer<typeof ObjectWikiRevisionSensitivitySchema>

export const ObjectWikiRevisionSubmittedContentSchema = z
  .object({
    contentJson: JsonValueSchema.nullable(),
    markdown: z.string().nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.contentJson === null && value.markdown === null) {
      context.addIssue({
        code: 'custom',
        message: 'submitted content requires JSON or Markdown',
      })
    }
    if (
      value.contentJson !== null &&
      serializedJsonPayloadBytes(value.contentJson) > SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES
    ) {
      context.addIssue({
        code: 'custom',
        path: ['contentJson'],
        message: 'submitted JSON exceeds the Wiki field byte limit',
      })
    }
    if (
      value.markdown !== null &&
      Buffer.byteLength(value.markdown, 'utf8') > SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES
    ) {
      context.addIssue({
        code: 'custom',
        path: ['markdown'],
        message: 'submitted Markdown exceeds the Wiki field byte limit',
      })
    }
  })

export type ObjectWikiRevisionSubmittedContent = z.infer<
  typeof ObjectWikiRevisionSubmittedContentSchema
>

export const ObjectWikiRevisionAuthoritySchema = z
  .object({
    tenantId: NonNilUuidSchema,
    editorUserId: NonNilUuidSchema,
  })
  .strict()

export type ObjectWikiRevisionAuthority = z.infer<typeof ObjectWikiRevisionAuthoritySchema>

const InitialObjectWikiRevisionRequestBaseSchema = z
  .object({
    revisionId: NonNilUuidSchema,
    workspaceKey: z.literal(TENANT_WIDE_WIKI_WORKSPACE_KEY),
    targetObjectRefId: NonNilUuidSchema,
    sourceObjectRefId: NonNilUuidSchema,
    objectType: z.string().min(1).max(160),
    objectId: NonNilUuidSchema,
    clientRevisionId: z.string().regex(CLIENT_REVISION_PATTERN),
    baseProjectionId: NonNilUuidSchema,
    baseHeadVersion: z.string().regex(BASE_HEAD_VERSION_PATTERN),
    baseUnitSetHash: z.string().regex(HASH_PATTERN),
    operationKind: z.enum(['semantic_item', 'canonical_domain_binding']),
    contentSensitivity: ObjectWikiRevisionSensitivitySchema,
    itemKey: z.string().min(1).max(512),
    atomicUnitId: NullableNonNilUuidSchema,
    domainBindingJson: JsonObjectSchema.nullable(),
    editMode: z.enum(['structured', 'narrative', 'revert']),
    submitted: ObjectWikiRevisionSubmittedContentSchema,
    revertsRevisionId: NullableNonNilUuidSchema,
  })
  .strict()

type InitialObjectWikiRevisionRequestShape = z.infer<
  typeof InitialObjectWikiRevisionRequestBaseSchema
>

export const InitialObjectWikiRevisionRequestSchema =
  InitialObjectWikiRevisionRequestBaseSchema.superRefine(validateRevisionShape)

export type InitialObjectWikiRevisionRequest = z.infer<
  typeof InitialObjectWikiRevisionRequestSchema
>

export const InitialObjectWikiRevisionSchema = InitialObjectWikiRevisionRequestBaseSchema.extend({
  tenantId: NonNilUuidSchema,
  editorUserId: NonNilUuidSchema,
  sourceHash: z.string().regex(HASH_PATTERN),
}).superRefine(validateRevisionShape)

export type InitialObjectWikiRevision = z.infer<typeof InitialObjectWikiRevisionSchema>

export const ObjectWikiRevisionClientSelectorSchema = z
  .object({
    workspaceKey: z.literal(TENANT_WIDE_WIKI_WORKSPACE_KEY),
    clientRevisionId: z.string().regex(CLIENT_REVISION_PATTERN),
  })
  .strict()

export type ObjectWikiRevisionClientSelector = z.infer<
  typeof ObjectWikiRevisionClientSelectorSchema
>

export interface PersistedInitialObjectWikiRevision {
  readonly revision: InitialObjectWikiRevision
  readonly exactRetry: boolean
}

export type ObjectWikiRevisionContractErrorCode = 'WIKI_REVISION_CONTRACT_INVALID'

export class ObjectWikiRevisionContractError extends Error {
  constructor(readonly code: ObjectWikiRevisionContractErrorCode) {
    super(code)
    this.name = 'ObjectWikiRevisionContractError'
  }
}

export function parseInitialObjectWikiRevision(input: unknown): InitialObjectWikiRevision {
  const parsed = InitialObjectWikiRevisionSchema.safeParse(input)
  if (!parsed.success) {
    throw new ObjectWikiRevisionContractError('WIKI_REVISION_CONTRACT_INVALID')
  }
  return parsed.data
}

export function parseObjectWikiRevisionAuthority(input: unknown): ObjectWikiRevisionAuthority {
  const parsed = ObjectWikiRevisionAuthoritySchema.safeParse(input)
  if (!parsed.success) {
    throw new ObjectWikiRevisionContractError('WIKI_REVISION_CONTRACT_INVALID')
  }
  return parsed.data
}

export function parseInitialObjectWikiRevisionRequest(
  input: unknown
): InitialObjectWikiRevisionRequest {
  const parsed = InitialObjectWikiRevisionRequestSchema.safeParse(input)
  if (!parsed.success) {
    throw new ObjectWikiRevisionContractError('WIKI_REVISION_CONTRACT_INVALID')
  }
  return parsed.data
}

export function parseObjectWikiRevisionClientSelector(
  input: unknown
): ObjectWikiRevisionClientSelector {
  const parsed = ObjectWikiRevisionClientSelectorSchema.safeParse(input)
  if (!parsed.success) {
    throw new ObjectWikiRevisionContractError('WIKI_REVISION_CONTRACT_INVALID')
  }
  return parsed.data
}

export function buildInitialObjectWikiRevision(
  authorityInput: unknown,
  requestInput: unknown
): InitialObjectWikiRevision {
  const authority = parseObjectWikiRevisionAuthority(authorityInput)
  const request = parseInitialObjectWikiRevisionRequest(requestInput)
  return parseInitialObjectWikiRevision({
    ...request,
    ...authority,
    sourceHash: deriveObjectWikiRevisionSourceHash(request),
  })
}

export function deriveObjectWikiRevisionSourceHash(
  request: InitialObjectWikiRevisionRequest
): string {
  const sourcePayload: JsonValue = {
    schema: OBJECT_WIKI_REVISION_SOURCE_SCHEMA,
    workspace_key: request.workspaceKey,
    target: {
      object_ref_id: request.targetObjectRefId,
      object_type: request.objectType,
      object_id: request.objectId,
      item_key: request.itemKey,
    },
    base: {
      projection_id: request.baseProjectionId,
      head_version: request.baseHeadVersion,
      unit_set_hash: request.baseUnitSetHash,
    },
    operation: {
      kind: request.operationKind,
      edit_mode: request.editMode,
      content_sensitivity: request.contentSensitivity,
      reverts_revision_id: request.revertsRevisionId,
      atomic_unit_id: request.atomicUnitId,
      domain_binding: request.domainBindingJson,
    },
    submitted: {
      content_json: request.submitted.contentJson,
      markdown: request.submitted.markdown,
    },
  }
  return createHash('sha256').update(canonicalJson(sourcePayload)).digest('hex')
}

export function parseObjectWikiRevisionSubmittedContent(
  input: unknown
): ObjectWikiRevisionSubmittedContent {
  const parsed = ObjectWikiRevisionSubmittedContentSchema.safeParse(input)
  if (!parsed.success) {
    throw new ObjectWikiRevisionContractError('WIKI_REVISION_CONTRACT_INVALID')
  }
  return parsed.data
}

export function requiresWikiRevisionEncryption(
  sensitivity: ObjectWikiRevisionSensitivity
): boolean {
  return sensitivity === 'sensitive' || sensitivity === 'restricted'
}

function validateRevisionShape(
  value: InitialObjectWikiRevisionRequestShape,
  context: z.RefinementCtx
): void {
  if (value.operationKind === 'semantic_item' && value.domainBindingJson !== null) {
    context.addIssue({
      code: 'custom',
      path: ['domainBindingJson'],
      message: 'semantic items cannot carry a canonical domain binding',
    })
  }
  if (
    value.operationKind === 'canonical_domain_binding' &&
    (value.atomicUnitId !== null || value.domainBindingJson === null)
  ) {
    context.addIssue({
      code: 'custom',
      path: ['operationKind'],
      message: 'canonical domain bindings require one binding and no Atomic Unit',
    })
  }
  if (
    value.domainBindingJson !== null &&
    serializedJsonPayloadBytes(value.domainBindingJson) > SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES
  ) {
    context.addIssue({
      code: 'custom',
      path: ['domainBindingJson'],
      message: 'domain binding exceeds the Wiki field byte limit',
    })
  }
  if ((value.editMode === 'revert') !== (value.revertsRevisionId !== null)) {
    context.addIssue({
      code: 'custom',
      path: ['revertsRevisionId'],
      message: 'revert identity does not match the edit mode',
    })
  }
}

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`
  }
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(',')}}`
}
