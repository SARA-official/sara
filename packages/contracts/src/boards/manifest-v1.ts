import { z } from 'zod'

export const BOARD_MANIFEST_V1 = 'board-manifest.v1' as const

const RUNTIME_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const FORBIDDEN_PORTABLE_KEYS = new Set([
  'access_key',
  'access_token',
  'api_key',
  'apikey',
  'audit_history',
  'authorization',
  'bearer',
  'board_id',
  'client_secret',
  'comments',
  'constructor',
  'cookie',
  'credential',
  'credentials',
  'entity_id',
  'field_id',
  'formula_id',
  'due_date',
  'human_review',
  'human_review_required',
  'id',
  'membership_id',
  'object_id',
  'object_ref_id',
  'owner',
  'owner_user_id',
  'passphrase',
  'passwd',
  'password',
  'private_key',
  'priority',
  'proto',
  'prototype',
  'refresh_token',
  'relation_id',
  'row_id',
  'runtime_id',
  'scope_id',
  'session',
  'session_id',
  'secret',
  'secret_key',
  'signature',
  'signed_url',
  'tenant_id',
  'template_id',
  'token',
  'user_id',
  'uuid',
  'view_id',
])

const SECRET_KEY_SUFFIXES = [
  '_access_key',
  '_api_key',
  '_apikey',
  '_bearer',
  '_credential',
  '_credentials',
  '_passwd',
  '_password',
  '_private_key',
  '_secret',
  '_secret_key',
  '_token',
] as const

export type PortableJsonValue =
  | null
  | boolean
  | number
  | string
  | PortableJsonValue[]
  | { [key: string]: PortableJsonValue }

export type PortableJsonObject = { [key: string]: PortableJsonValue }

/**
 * The comparison form of a member name for the secret/identity heuristics.
 *
 * NFKC folds compatibility forms (fullwidth `ｐａｓｓｗｏｒｄ`, ligatures) onto ASCII and the `\p{Cf}`
 * strip removes format characters (zero-width space/joiner, bidi marks) that would otherwise split a
 * word invisibly; control characters (`\p{Cc}`) are stripped for the same reason. Cross-script confusables (Cyrillic `р` for Latin `p`) are NOT folded here — no
 * safe general mapping exists; the manifest normalizer closes that case by rejecting non-ASCII
 * member names outright rather than by guessing.
 */
export function normalizePortableKey(key: string): string {
  return key
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase()
}

export function isForbiddenPortableKey(key: string): boolean {
  const normalized = normalizePortableKey(key)

  return (
    FORBIDDEN_PORTABLE_KEYS.has(normalized) ||
    SECRET_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  )
}

/**
 * `Object.hasOwn` for the ES2020 lib this package compiles against. Every lookup keyed by manifest
 * input goes through this, never through `in` or a bare index, so an inherited member name
 * (`toString`, `hasOwnProperty`, `valueOf`, …) can never resolve to a prototype function.
 */
export function hasOwnMember<T extends object>(target: T, key: PropertyKey): key is keyof T {
  return Object.prototype.hasOwnProperty.call(target, key)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }

  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function validatePortableJson(
  value: unknown,
  context: z.RefinementCtx,
  path: PropertyKey[] = []
): void {
  if (value === null || typeof value === 'boolean') {
    return
  }

  if (typeof value === 'string') {
    if (RUNTIME_UUID_PATTERN.test(value)) {
      context.addIssue({
        code: 'custom',
        message: 'Portable configuration cannot contain runtime UUID values',
        path,
      })
    }
    return
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      context.addIssue({
        code: 'custom',
        message: 'Portable JSON numbers must be finite',
        path,
      })
    }
    return
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => validatePortableJson(item, context, [...path, index]))
    return
  }

  if (!isPlainObject(value)) {
    context.addIssue({
      code: 'custom',
      message: 'Configuration must contain only portable JSON values',
      path,
    })
    return
  }

  for (const [key, nestedValue] of Object.entries(value)) {
    if (isForbiddenPortableKey(key)) {
      context.addIssue({
        code: 'custom',
        message: `Portable configuration cannot contain secret or runtime identity key "${key}"`,
        path: [...path, key],
      })
    }

    validatePortableJson(nestedValue, context, [...path, key])
  }
}

export const PortableJsonValueSchema = z.unknown().superRefine((value, context) => {
  validatePortableJson(value, context)
}) as z.ZodType<PortableJsonValue>

export const PortableJsonObjectSchema = z.unknown().superRefine((value, context) => {
  if (!isPlainObject(value)) {
    context.addIssue({
      code: 'custom',
      message: 'Configuration must be a portable JSON object',
    })
    return
  }

  validatePortableJson(value, context)
}) as z.ZodType<PortableJsonObject>

export const BoardManifestStableKeySchema = z
  .string()
  .min(1, 'Stable keys cannot be empty')
  .refine((value) => value === value.trim(), {
    message: 'Stable keys cannot have surrounding whitespace',
  })
  .refine((value) => !RUNTIME_UUID_PATTERN.test(value), {
    message: 'Stable keys cannot be runtime UUIDs',
  })

export const BoardManifestVersionSchema = z.literal(BOARD_MANIFEST_V1)

export const BOARD_MANIFEST_SCOPE_TYPES_V1 = [
  'initiative',
  'goal',
  'milestone',
  'project',
  'hat',
  'explicit_object',
  'query',
] as const

export const BOARD_MANIFEST_VIEW_TYPES_V1 = [
  'kanban',
  'table',
  'list',
  'calendar',
  'timeline',
  'dashboard',
] as const

// Manifest transport values use lower snake case; the product label `URL` is `url` here.
export const BOARD_MANIFEST_FIELD_TYPES_V1 = [
  'text',
  'rich_text',
  'number',
  'human_hours',
  'checkbox',
  'select',
  'multi_select',
  'status',
  'date',
  'date_range',
  'url',
  'email',
  'user',
  'ai_employee',
  'contact',
  'company',
  'initiative',
  'goal',
  'milestone',
  'project',
  'hat',
  'task',
  // The product vocabulary's `generic relation` is normalized to `relation` in manifests.
  'relation',
  'asset',
  'formula',
  'rollup',
] as const

export const BoardManifestDescriptorV1Schema = z.strictObject({
  key: BoardManifestStableKeySchema,
  name: z.string().trim().min(1),
  description: z.string().trim().optional(),
  default_view_key: BoardManifestStableKeySchema.optional(),
  config: PortableJsonObjectSchema.optional(),
})

export const BoardManifestEntityTypeV1Schema = z.strictObject({
  key: BoardManifestStableKeySchema,
  name: z.string().trim().min(1),
  description: z.string().trim().optional(),
  title_field_key: BoardManifestStableKeySchema.optional(),
  config: PortableJsonObjectSchema.optional(),
})

export const BoardManifestFieldV1Schema = z.strictObject({
  key: BoardManifestStableKeySchema,
  entity_key: BoardManifestStableKeySchema,
  name: z.string().trim().min(1),
  description: z.string().trim().optional(),
  field_type: z.enum(BOARD_MANIFEST_FIELD_TYPES_V1),
  scope: z.enum(['object', 'board_membership']),
  config: PortableJsonObjectSchema.optional(),
})

export const BoardManifestRelationV1Schema = z.strictObject({
  key: BoardManifestStableKeySchema,
  name: z.string().trim().min(1),
  source_entity_key: BoardManifestStableKeySchema,
  target_entity_key: BoardManifestStableKeySchema,
  config: PortableJsonObjectSchema.optional(),
})

export const BoardManifestScopeV1Schema = z.strictObject({
  key: BoardManifestStableKeySchema,
  scope_type: z.enum(BOARD_MANIFEST_SCOPE_TYPES_V1),
  mode: z.enum(['include', 'exclude']),
  entity_key: BoardManifestStableKeySchema.optional(),
  object_key: BoardManifestStableKeySchema.optional(),
  include_descendants: z.boolean().optional(),
  is_default_creation_context: z.boolean().optional(),
  config: PortableJsonObjectSchema.optional(),
})

export const BoardManifestViewV1Schema = z.strictObject({
  key: BoardManifestStableKeySchema,
  name: z.string().trim().min(1),
  view_type: z.enum(BOARD_MANIFEST_VIEW_TYPES_V1),
  field_keys: z.array(BoardManifestStableKeySchema).optional(),
  is_default: z.boolean().optional(),
  config: PortableJsonObjectSchema.optional(),
})

export const BoardManifestFormulaV1Schema = z.strictObject({
  key: BoardManifestStableKeySchema,
  entity_key: BoardManifestStableKeySchema,
  field_key: BoardManifestStableKeySchema,
  expression: PortableJsonObjectSchema,
  config: PortableJsonObjectSchema.optional(),
})

export const BoardManifestTemplateV1Schema = z.strictObject({
  key: BoardManifestStableKeySchema,
  name: z.string().trim().min(1),
  description: z.string().trim().optional(),
  entity_key: BoardManifestStableKeySchema.optional(),
  config: PortableJsonObjectSchema.optional(),
})

export const BoardManifestPermissionsV1Schema = z.strictObject({
  config: PortableJsonObjectSchema,
})

export const BoardManifestCanonicalRecordV1Schema = z.strictObject({
  key: BoardManifestStableKeySchema,
  entity_key: BoardManifestStableKeySchema,
  values: PortableJsonObjectSchema,
})

export const BoardManifestSyncProvenanceV1Schema = z.strictObject({
  source: z.string().trim().min(1),
  revision: z.string().trim().min(1).optional(),
  config: PortableJsonObjectSchema.optional(),
})

function addDuplicateKeyIssues<T>(
  items: T[],
  keyFor: (item: T) => string,
  path: string,
  context: z.RefinementCtx
): void {
  const firstIndexByKey = new Map<string, number>()

  items.forEach((item, index) => {
    const key = keyFor(item)
    const firstIndex = firstIndexByKey.get(key)

    if (firstIndex === undefined) {
      firstIndexByKey.set(key, index)
      return
    }

    context.addIssue({
      code: 'custom',
      message: `Duplicate stable key "${key}" (first declared at index ${firstIndex})`,
      path: [path, index, 'key'],
    })
  })
}

/**
 * The entry list of a canonical record written in the `values.entries` form, or `null` when the
 * record uses the older field-key-per-member map. The entries form is recognised only when `entries`
 * is the sole member and holds an array, so a map form with a field literally named `entries` stays
 * a map form rather than being silently reinterpreted.
 */
export function canonicalRecordEntries(values: PortableJsonObject): PortableJsonValue[] | null {
  const keys = Object.keys(values)
  const entries = values.entries
  return keys.length === 1 && keys[0] === 'entries' && Array.isArray(entries) ? entries : null
}

function fieldReferenceKey(entityKey: string, fieldKey: string): string {
  return JSON.stringify([entityKey, fieldKey])
}

function validateFormulaExpressionReferences(
  value: PortableJsonValue,
  references: {
    fieldKeys: Set<string>
    relationKeys: Set<string>
    formulaKeys: Set<string>
  },
  context: z.RefinementCtx,
  path: PropertyKey[] = []
): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      validateFormulaExpressionReferences(item, references, context, [...path, index])
    )
    return
  }

  if (!isPlainObject(value)) {
    return
  }

  const referenceSets = {
    field_key: references.fieldKeys,
    formula_key: references.formulaKeys,
    relation_key: references.relationKeys,
  } as const

  for (const [key, nestedValue] of Object.entries(value)) {
    // Own-member lookup only: `key` comes from the manifest, and `in` would also match inherited
    // members such as `toString`, turning a crafted expression into a TypeError inside the refine.
    if (hasOwnMember(referenceSets, key)) {
      const referenceSet = referenceSets[key]
      if (typeof nestedValue !== 'string' || !referenceSet.has(nestedValue)) {
        context.addIssue({
          code: 'custom',
          message: `Formula expression references unknown ${key} "${String(nestedValue)}"`,
          path: [...path, key],
        })
      }
    }

    validateFormulaExpressionReferences(nestedValue as PortableJsonValue, references, context, [
      ...path,
      key,
    ])
  }
}

export const BoardManifestV1Schema = z
  .strictObject({
    schema: BoardManifestVersionSchema,
    board: BoardManifestDescriptorV1Schema,
    primary_entity_key: BoardManifestStableKeySchema,
    scopes: z.array(BoardManifestScopeV1Schema),
    entity_types: z.array(BoardManifestEntityTypeV1Schema).min(1),
    fields: z.array(BoardManifestFieldV1Schema),
    relations: z.array(BoardManifestRelationV1Schema),
    views: z.array(BoardManifestViewV1Schema),
    formulas: z.array(BoardManifestFormulaV1Schema),
    templates: z.array(BoardManifestTemplateV1Schema),
    permissions: BoardManifestPermissionsV1Schema.optional(),
    canonical_records: z.array(BoardManifestCanonicalRecordV1Schema).optional(),
    sync: BoardManifestSyncProvenanceV1Schema,
  })
  .superRefine((manifest, context) => {
    addDuplicateKeyIssues(manifest.scopes, (scope) => scope.key, 'scopes', context)
    addDuplicateKeyIssues(
      manifest.entity_types,
      (entityType) => entityType.key,
      'entity_types',
      context
    )
    addDuplicateKeyIssues(
      manifest.fields,
      (field) => fieldReferenceKey(field.entity_key, field.key),
      'fields',
      context
    )
    addDuplicateKeyIssues(manifest.relations, (relation) => relation.key, 'relations', context)
    addDuplicateKeyIssues(manifest.views, (view) => view.key, 'views', context)
    addDuplicateKeyIssues(manifest.formulas, (formula) => formula.key, 'formulas', context)
    addDuplicateKeyIssues(manifest.templates, (template) => template.key, 'templates', context)
    addDuplicateKeyIssues(
      manifest.canonical_records ?? [],
      (record) => fieldReferenceKey(record.entity_key, record.key),
      'canonical_records',
      context
    )

    const entityKeys = new Set(manifest.entity_types.map((entityType) => entityType.key))
    const fieldsByEntity = new Map<string, Set<string>>()
    const fieldDefinitionsByReference = new Map<string, (typeof manifest.fields)[number]>()

    manifest.fields.forEach((field, index) => {
      if (!entityKeys.has(field.entity_key)) {
        context.addIssue({
          code: 'custom',
          message: `Field references unknown entity "${field.entity_key}"`,
          path: ['fields', index, 'entity_key'],
        })
      }

      const entityFields = fieldsByEntity.get(field.entity_key) ?? new Set<string>()
      entityFields.add(field.key)
      fieldsByEntity.set(field.entity_key, entityFields)
      fieldDefinitionsByReference.set(fieldReferenceKey(field.entity_key, field.key), field)
    })

    if (!entityKeys.has(manifest.primary_entity_key)) {
      context.addIssue({
        code: 'custom',
        message: `Primary entity "${manifest.primary_entity_key}" is not defined`,
        path: ['primary_entity_key'],
      })
    }

    manifest.entity_types.forEach((entityType, index) => {
      if (entityType.title_field_key) {
        const titleField = fieldDefinitionsByReference.get(
          fieldReferenceKey(entityType.key, entityType.title_field_key)
        )
        if (!titleField) {
          context.addIssue({
            code: 'custom',
            message: `Title field "${entityType.title_field_key}" is not defined for entity "${entityType.key}"`,
            path: ['entity_types', index, 'title_field_key'],
          })
        } else if (titleField.scope !== 'object') {
          context.addIssue({
            code: 'custom',
            message: 'An entity title field must be object-scoped',
            path: ['entity_types', index, 'title_field_key'],
          })
        }
      }
    })

    manifest.scopes.forEach((scope, index) => {
      if (scope.entity_key && !entityKeys.has(scope.entity_key)) {
        context.addIssue({
          code: 'custom',
          message: `Scope references unknown entity "${scope.entity_key}"`,
          path: ['scopes', index, 'entity_key'],
        })
      }

      if (scope.scope_type === 'query') {
        if (scope.object_key) {
          context.addIssue({
            code: 'custom',
            message: 'A query scope cannot declare object_key',
            path: ['scopes', index, 'object_key'],
          })
        }
      } else if (!scope.object_key) {
        context.addIssue({
          code: 'custom',
          message: `A ${scope.scope_type} scope requires object_key`,
          path: ['scopes', index, 'object_key'],
        })
      }

      if (scope.scope_type === 'explicit_object' && !scope.entity_key) {
        context.addIssue({
          code: 'custom',
          message: 'An explicit_object scope requires entity_key',
          path: ['scopes', index, 'entity_key'],
        })
      }

      if (
        scope.is_default_creation_context &&
        (scope.mode !== 'include' || scope.scope_type === 'query')
      ) {
        context.addIssue({
          code: 'custom',
          message: 'A default creation scope must be an included concrete scope',
          path: ['scopes', index, 'is_default_creation_context'],
        })
      }
    })

    const defaultCreationScopes = manifest.scopes.filter(
      (scope) => scope.is_default_creation_context
    )
    if (defaultCreationScopes.length > 1) {
      context.addIssue({
        code: 'custom',
        message: 'A manifest can declare at most one default creation scope',
        path: ['scopes'],
      })
    }

    manifest.relations.forEach((relation, index) => {
      if (!entityKeys.has(relation.source_entity_key)) {
        context.addIssue({
          code: 'custom',
          message: `Relation references unknown source entity "${relation.source_entity_key}"`,
          path: ['relations', index, 'source_entity_key'],
        })
      }
      if (!entityKeys.has(relation.target_entity_key)) {
        context.addIssue({
          code: 'custom',
          message: `Relation references unknown target entity "${relation.target_entity_key}"`,
          path: ['relations', index, 'target_entity_key'],
        })
      }
    })

    const primaryFieldKeys = fieldsByEntity.get(manifest.primary_entity_key) ?? new Set<string>()
    manifest.views.forEach((view, viewIndex) => {
      const firstIndexByFieldKey = new Map<string, number>()

      view.field_keys?.forEach((fieldKey, fieldIndex) => {
        const firstIndex = firstIndexByFieldKey.get(fieldKey)
        if (firstIndex === undefined) {
          firstIndexByFieldKey.set(fieldKey, fieldIndex)
        } else {
          context.addIssue({
            code: 'custom',
            message: `Duplicate view field "${fieldKey}" (first declared at index ${firstIndex})`,
            path: ['views', viewIndex, 'field_keys', fieldIndex],
          })
        }

        if (!primaryFieldKeys.has(fieldKey)) {
          context.addIssue({
            code: 'custom',
            message: `View field "${fieldKey}" is not defined for primary entity "${manifest.primary_entity_key}"`,
            path: ['views', viewIndex, 'field_keys', fieldIndex],
          })
        }
      })
    })

    const viewKeys = new Set(manifest.views.map((view) => view.key))
    if (manifest.board.default_view_key && !viewKeys.has(manifest.board.default_view_key)) {
      context.addIssue({
        code: 'custom',
        message: `Default view "${manifest.board.default_view_key}" is not defined`,
        path: ['board', 'default_view_key'],
      })
    }

    const defaultViews = manifest.views.filter((view) => view.is_default)
    if (defaultViews.length > 1) {
      context.addIssue({
        code: 'custom',
        message: 'A manifest can declare at most one default view',
        path: ['views'],
      })
    }

    const descriptorDefaultView = manifest.board.default_view_key
    const flaggedDefaultView = defaultViews[0]
    if (flaggedDefaultView && descriptorDefaultView !== flaggedDefaultView.key) {
      context.addIssue({
        code: 'custom',
        message: 'The view flagged as default must match board.default_view_key',
        path: ['views', manifest.views.indexOf(flaggedDefaultView), 'is_default'],
      })
    }
    if (
      descriptorDefaultView &&
      manifest.views.find((view) => view.key === descriptorDefaultView)?.is_default !== true
    ) {
      context.addIssue({
        code: 'custom',
        message: 'board.default_view_key must reference the view flagged as default',
        path: ['board', 'default_view_key'],
      })
    }

    const relationKeys = new Set(manifest.relations.map((relation) => relation.key))
    const formulaKeys = new Set(manifest.formulas.map((formula) => formula.key))
    manifest.formulas.forEach((formula, index) => {
      if (!entityKeys.has(formula.entity_key)) {
        context.addIssue({
          code: 'custom',
          message: `Formula references unknown entity "${formula.entity_key}"`,
          path: ['formulas', index, 'entity_key'],
        })
      } else if (!fieldsByEntity.get(formula.entity_key)?.has(formula.field_key)) {
        context.addIssue({
          code: 'custom',
          message: `Formula field "${formula.field_key}" is not defined for entity "${formula.entity_key}"`,
          path: ['formulas', index, 'field_key'],
        })
      } else if (
        fieldDefinitionsByReference.get(fieldReferenceKey(formula.entity_key, formula.field_key))
          ?.field_type !== 'formula'
      ) {
        context.addIssue({
          code: 'custom',
          message: 'A formula must target a field with field_type "formula"',
          path: ['formulas', index, 'field_key'],
        })
      }

      validateFormulaExpressionReferences(
        formula.expression,
        {
          fieldKeys: fieldsByEntity.get(formula.entity_key) ?? new Set<string>(),
          relationKeys,
          formulaKeys,
        },
        context,
        ['formulas', index, 'expression']
      )
    })

    manifest.templates.forEach((template, index) => {
      if (template.entity_key && !entityKeys.has(template.entity_key)) {
        context.addIssue({
          code: 'custom',
          message: `Template references unknown entity "${template.entity_key}"`,
          path: ['templates', index, 'entity_key'],
        })
      }
    })

    manifest.canonical_records?.forEach((record, recordIndex) => {
      if (!entityKeys.has(record.entity_key)) {
        context.addIssue({
          code: 'custom',
          message: `Canonical record references unknown entity "${record.entity_key}"`,
          path: ['canonical_records', recordIndex, 'entity_key'],
        })
        return
      }

      const recordFieldKeys = fieldsByEntity.get(record.entity_key) ?? new Set<string>()
      const entries = canonicalRecordEntries(record.values)
      if (entries !== null) {
        // The `values.entries` form carries field keys as data, so a legitimate field key such as
        // `priority` never becomes an object member name the portability guard has to reject.
        entries.forEach((entry, entryIndex) => {
          const fieldKey = isPlainObject(entry) ? entry.field_key : undefined
          if (typeof fieldKey !== 'string' || !recordFieldKeys.has(fieldKey)) {
            context.addIssue({
              code: 'custom',
              message: `Canonical record entry "${String(fieldKey)}" is not a field on entity "${record.entity_key}"`,
              path: [
                'canonical_records',
                recordIndex,
                'values',
                'entries',
                entryIndex,
                'field_key',
              ],
            })
          }
        })
        return
      }

      Object.keys(record.values).forEach((fieldKey) => {
        if (!recordFieldKeys.has(fieldKey)) {
          context.addIssue({
            code: 'custom',
            message: `Canonical record value "${fieldKey}" is not a field on entity "${record.entity_key}"`,
            path: ['canonical_records', recordIndex, 'values', fieldKey],
          })
        }
      })
    })
  })

export const BOARD_MANIFEST_V1_SCHEMA = BoardManifestV1Schema

export function parseBoardManifestV1(input: unknown): BoardManifestV1 {
  return BoardManifestV1Schema.parse(input)
}

export type BoardManifestVersion = z.infer<typeof BoardManifestVersionSchema>
export type BoardManifestStableKey = z.infer<typeof BoardManifestStableKeySchema>
export type BoardManifestDescriptorV1 = z.infer<typeof BoardManifestDescriptorV1Schema>
export type BoardManifestEntityTypeV1 = z.infer<typeof BoardManifestEntityTypeV1Schema>
export type BoardManifestFieldV1 = z.infer<typeof BoardManifestFieldV1Schema>
export type BoardManifestRelationV1 = z.infer<typeof BoardManifestRelationV1Schema>
export type BoardManifestScopeV1 = z.infer<typeof BoardManifestScopeV1Schema>
export type BoardManifestViewV1 = z.infer<typeof BoardManifestViewV1Schema>
export type BoardManifestFormulaV1 = z.infer<typeof BoardManifestFormulaV1Schema>
export type BoardManifestTemplateV1 = z.infer<typeof BoardManifestTemplateV1Schema>
export type BoardManifestPermissionsV1 = z.infer<typeof BoardManifestPermissionsV1Schema>
export type BoardManifestCanonicalRecordV1 = z.infer<typeof BoardManifestCanonicalRecordV1Schema>
export type BoardManifestSyncProvenanceV1 = z.infer<typeof BoardManifestSyncProvenanceV1Schema>
export type BoardManifestV1 = z.infer<typeof BoardManifestV1Schema>
