import { describe, expect, it } from 'vitest'

import { BOARD_MANIFEST_V1_SCHEMA, parseBoardManifestV1 } from './manifest-v1'

function minimalManifest() {
  return {
    schema: 'board-manifest.v1',
    board: {
      key: 'development-pm',
      name: 'Development PM',
    },
    primary_entity_key: 'task',
    scopes: [],
    entity_types: [
      {
        key: 'task',
        name: 'Task',
      },
    ],
    fields: [],
    relations: [],
    views: [],
    formulas: [],
    templates: [],
    sync: {
      source: 'manual',
    },
  }
}

function comprehensiveManifest() {
  return {
    schema: 'board-manifest.v1',
    board: {
      key: 'development-pm',
      name: 'Development PM',
      description: 'A portable development planning Board.',
      default_view_key: 'roadmap',
      config: {
        density: 'comfortable',
      },
    },
    primary_entity_key: 'task',
    scopes: [
      {
        key: 'tool-broker-initiative',
        scope_type: 'initiative',
        mode: 'include' as const,
        object_key: 'initiative:tool-broker',
        include_descendants: true,
        is_default_creation_context: true,
      },
      {
        key: 'archived-work',
        scope_type: 'query',
        mode: 'exclude' as const,
        entity_key: 'task',
      },
    ],
    entity_types: [
      {
        key: 'task',
        name: 'Task',
        title_field_key: 'task.title',
        config: { entity_kind: 'system' },
      },
      {
        key: 'decision',
        name: 'Decision',
        title_field_key: 'decision.title',
        config: { entity_kind: 'custom' },
      },
    ],
    fields: [
      {
        key: 'task.title',
        entity_key: 'task',
        name: 'Title',
        field_type: 'text',
        scope: 'object' as const,
      },
      {
        key: 'task.status',
        entity_key: 'task',
        name: 'Status',
        field_type: 'status',
        scope: 'object' as const,
      },
      {
        key: 'task.estimated_hours',
        entity_key: 'task',
        name: 'Estimated Hours',
        field_type: 'human_hours',
        scope: 'object' as const,
      },
      {
        key: 'task.earned_hours',
        entity_key: 'task',
        name: 'Earned Hours',
        field_type: 'human_hours',
        scope: 'object' as const,
      },
      {
        key: 'task.remaining_hours',
        entity_key: 'task',
        name: 'Remaining Hours',
        field_type: 'formula',
        scope: 'object' as const,
      },
      {
        key: 'task.review_lane',
        entity_key: 'task',
        name: 'Review Lane',
        field_type: 'status',
        scope: 'board_membership' as const,
        config: { options: ['pending', 'approved'] },
      },
      {
        key: 'decision.title',
        entity_key: 'decision',
        name: 'Title',
        field_type: 'text',
        scope: 'object' as const,
      },
    ],
    relations: [
      {
        key: 'task.decision',
        name: 'Decision',
        source_entity_key: 'task',
        target_entity_key: 'decision',
        config: { cardinality: 'many_to_many' },
      },
    ],
    views: [
      {
        key: 'roadmap',
        name: 'Roadmap',
        view_type: 'table',
        field_keys: ['task.title', 'task.status', 'task.remaining_hours'],
        is_default: true,
        config: { density: 'compact' },
      },
    ],
    formulas: [
      {
        key: 'remaining-hours',
        entity_key: 'task',
        field_key: 'task.remaining_hours',
        expression: {
          type: 'subtract',
          left: { type: 'field', field_key: 'task.estimated_hours' },
          right: { type: 'field', field_key: 'task.earned_hours' },
        },
      },
    ],
    templates: [
      {
        key: 'bug',
        name: 'Bug',
        entity_key: 'task',
        config: {
          defaults: { 'task.status': 'open' },
        },
      },
    ],
    sync: {
      source: 'git:docs/plans',
      revision: 'revision-a1b2c3',
      config: { strategy: 'upsert_by_canonical_key' },
    },
    permissions: {
      config: {
        read_roles: ['member'],
        write_roles: ['owner'],
      },
    },
    canonical_records: [
      {
        key: 'decision:ADR-001',
        entity_key: 'decision',
        values: {
          'decision.title': 'Adopt board-manifest.v1',
        },
      },
    ],
  }
}

type ComprehensiveManifest = ReturnType<typeof comprehensiveManifest>

function setUnknownProperty(target: object, key: string, value: unknown) {
  ;(target as Record<string, unknown>)[key] = value
}

function deleteUnknownProperty(target: object, key: string) {
  delete (target as Record<string, unknown>)[key]
}

function expectRejected(mutate: (manifest: ComprehensiveManifest) => void) {
  const manifest = structuredClone(comprehensiveManifest())
  mutate(manifest)
  expect(() => parseBoardManifestV1(manifest)).toThrow()
}

describe('board-manifest.v1', () => {
  it('accepts a minimal stable-key manifest', () => {
    const manifest = minimalManifest()
    expect(BOARD_MANIFEST_V1_SCHEMA.parse(manifest)).toEqual(manifest)
  })

  it('accepts a comprehensive portable manifest', () => {
    const manifest = comprehensiveManifest()
    expect(parseBoardManifestV1(manifest)).toEqual(manifest)
  })

  it('fails closed for unknown schema versions and unknown properties', () => {
    expectRejected((manifest) => {
      manifest.schema = 'board-manifest.v2'
    })
    expectRejected((manifest) => {
      setUnknownProperty(manifest, 'experimental', true)
    })
    expectRejected((manifest) => {
      setUnknownProperty(manifest.entity_types[0], 'experimental', true)
    })
  })

  it.each([
    [
      'UUID stable keys',
      (manifest: ComprehensiveManifest) => {
        manifest.board.key = '11111111-1111-4111-8111-111111111111'
      },
    ],
    [
      'tenant identity properties',
      (manifest: ComprehensiveManifest) => {
        setUnknownProperty(manifest.sync.config, 'tenant_id', 'tenant-acme')
      },
    ],
    [
      'credential properties',
      (manifest: ComprehensiveManifest) => {
        setUnknownProperty(manifest.permissions.config, 'integration', {
          client_secret: 'must-not-enter-a-manifest',
        })
      },
    ],
  ])('rejects %s anywhere portable JSON is accepted', (_label, mutate) => {
    expectRejected(mutate)
  })

  it('rejects stable keys with surrounding whitespace instead of normalizing identity', () => {
    expectRejected((manifest) => {
      manifest.board.key = ' development-pm '
    })
  })

  it('rejects runtime UUID values nested inside portable JSON', () => {
    expectRejected((manifest) => {
      setUnknownProperty(manifest.board.config, 'selected_object', {
        value: '11111111-1111-4111-8111-111111111111',
      })
    })
  })

  it.each(['secret', 'Owner', 'Due Date', 'Priority', 'Human Review Required'])(
    'rejects portable human-owned or secret property %s',
    (property) => {
      expectRejected((manifest) => {
        setUnknownProperty(manifest.board.config, property, 'must-not-be-exported')
      })
    }
  )

  it.each(['__proto__', 'prototype', 'constructor'])(
    'rejects prototype-pollution property %s in portable configuration',
    (property) => {
      expectRejected((manifest) => {
        setUnknownProperty(
          manifest.board.config,
          'unsafe',
          JSON.parse(`{"${property}": {"polluted": true}}`) as unknown
        )
      })
    }
  )

  it.each([
    [
      'scope',
      (manifest: ComprehensiveManifest) => {
        manifest.scopes[0].scope_type = 'future-scope-type'
      },
    ],
    [
      'view',
      (manifest: ComprehensiveManifest) => {
        manifest.views[0].view_type = 'future-view-type'
      },
    ],
    [
      'field',
      (manifest: ComprehensiveManifest) => {
        manifest.fields[0].field_type = 'future-field-type'
      },
    ],
  ])('fails closed for an unknown %s type', (_label, mutate) => {
    expectRejected(mutate)
  })

  it.each([
    'entity_types',
    'fields',
    'relations',
    'scopes',
    'views',
    'formulas',
    'templates',
    'canonical_records',
  ] as const)('rejects duplicate keys in %s', (collection) => {
    expectRejected((manifest) => {
      const values = manifest[collection]
      values.push(structuredClone(values[0]) as never)
    })
  })

  it.each([
    [
      'primary entity',
      (manifest: ComprehensiveManifest) => {
        manifest.primary_entity_key = 'missing-entity'
      },
    ],
    [
      'default view',
      (manifest: ComprehensiveManifest) => {
        manifest.board.default_view_key = 'missing-view'
      },
    ],
    [
      'entity title field',
      (manifest: ComprehensiveManifest) => {
        manifest.entity_types[0].title_field_key = 'decision.title'
      },
    ],
    [
      'field entity',
      (manifest: ComprehensiveManifest) => {
        manifest.fields[0].entity_key = 'missing-entity'
      },
    ],
    [
      'scope entity',
      (manifest: ComprehensiveManifest) => {
        manifest.scopes[0].entity_key = 'missing-entity'
      },
    ],
    [
      'relation source entity',
      (manifest: ComprehensiveManifest) => {
        manifest.relations[0].source_entity_key = 'missing-entity'
      },
    ],
    [
      'relation target entity',
      (manifest: ComprehensiveManifest) => {
        manifest.relations[0].target_entity_key = 'missing-entity'
      },
    ],
    [
      'view field',
      (manifest: ComprehensiveManifest) => {
        manifest.views[0].field_keys[0] = 'decision.title'
      },
    ],
    [
      'formula entity',
      (manifest: ComprehensiveManifest) => {
        manifest.formulas[0].entity_key = 'missing-entity'
      },
    ],
    [
      'formula field',
      (manifest: ComprehensiveManifest) => {
        manifest.formulas[0].field_key = 'decision.title'
      },
    ],
    [
      'template entity',
      (manifest: ComprehensiveManifest) => {
        manifest.templates[0].entity_key = 'missing-entity'
      },
    ],
    [
      'canonical-record entity',
      (manifest: ComprehensiveManifest) => {
        manifest.canonical_records[0].entity_key = 'missing-entity'
      },
    ],
    [
      'canonical-record value field',
      (manifest: ComprehensiveManifest) => {
        setUnknownProperty(manifest.canonical_records[0], 'values', {
          'task.title': 'Wrong entity field',
        })
      },
    ],
  ])('rejects a dangling or cross-entity %s reference', (_label, mutate) => {
    expectRejected(mutate)
  })

  it('allows no more than one default creation scope', () => {
    expectRejected((manifest) => {
      manifest.scopes.push({
        ...manifest.scopes[0],
        key: 'second-default-initiative',
        object_key: 'initiative:second',
      } as never)
    })
  })

  it('requires an entity title field to be object scoped', () => {
    expectRejected((manifest) => {
      manifest.fields[0].scope = 'board_membership'
    })
  })

  it('requires a formula to target a formula field', () => {
    expectRejected((manifest) => {
      manifest.fields[4].field_type = 'number'
    })
  })

  it.each(['initiative', 'goal', 'milestone', 'project', 'hat', 'explicit_object'])(
    'requires object_key for concrete %s scopes',
    (scopeType) => {
      expectRejected((manifest) => {
        manifest.scopes[0].scope_type = scopeType
        if (scopeType === 'explicit_object') {
          setUnknownProperty(manifest.scopes[0], 'entity_key', 'task')
        }
        deleteUnknownProperty(manifest.scopes[0], 'object_key')
      })
    }
  )

  it('requires entity_key in addition to object_key for explicit-object scopes', () => {
    expectRejected((manifest) => {
      manifest.scopes[0].scope_type = 'explicit_object'
    })
  })

  it('forbids object_key on query scopes', () => {
    expectRejected((manifest) => {
      manifest.scopes[0].scope_type = 'query'
      manifest.scopes[0].is_default_creation_context = false
    })
  })

  it('allows default creation only for included concrete scopes', () => {
    expectRejected((manifest) => {
      manifest.scopes[0].scope_type = 'query'
      deleteUnknownProperty(manifest.scopes[0], 'object_key')
    })
    expectRejected((manifest) => {
      manifest.scopes[0].mode = 'exclude'
    })
  })

  it('requires the descriptor and view to agree on the default view', () => {
    expectRejected((manifest) => {
      manifest.views[0].is_default = false
    })
    expectRejected((manifest) => {
      deleteUnknownProperty(manifest.board, 'default_view_key')
    })
  })

  it.each([
    [
      'field',
      (manifest: ComprehensiveManifest) => {
        setUnknownProperty(manifest.formulas[0], 'expression', {
          type: 'field',
          field_key: 'decision.title',
        })
      },
    ],
    [
      'relation',
      (manifest: ComprehensiveManifest) => {
        setUnknownProperty(manifest.formulas[0], 'expression', {
          type: 'relation',
          relation_key: 'missing-relation',
        })
      },
    ],
    [
      'formula',
      (manifest: ComprehensiveManifest) => {
        setUnknownProperty(manifest.formulas[0], 'expression', {
          type: 'formula',
          formula_key: 'missing-formula',
        })
      },
    ],
  ])('rejects an unresolved formula-expression %s reference', (_label, mutate) => {
    expectRejected(mutate)
  })
})

describe('board-manifest.v1 formula references keyed by input', () => {
  it.each(['toString', 'hasOwnProperty', 'valueOf', 'isPrototypeOf', '__defineGetter__'])(
    'treats an inherited member name %s as ordinary data instead of throwing',
    (memberName) => {
      const manifest = structuredClone(comprehensiveManifest())
      ;(manifest.formulas[0]!.expression as Record<string, unknown>)[memberName] = 'x'

      expect(() => BOARD_MANIFEST_V1_SCHEMA.safeParse(manifest)).not.toThrow()
      expect(BOARD_MANIFEST_V1_SCHEMA.safeParse(manifest).success).toBe(true)
    }
  )

  it('still validates own reference members next to an inherited-looking one', () => {
    const manifest = structuredClone(comprehensiveManifest())
    const inheritedName: string = 'toString'
    ;(manifest.formulas[0]!.expression as Record<string, unknown>)[inheritedName] = {
      type: 'field',
      field_key: 'task.missing',
    }

    const result = BOARD_MANIFEST_V1_SCHEMA.safeParse(manifest)
    expect(result.success).toBe(false)
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toContain(
      'formulas.0.expression.toString.field_key'
    )
  })
})
