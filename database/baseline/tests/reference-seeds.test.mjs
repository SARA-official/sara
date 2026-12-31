import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const sqlPath = resolve(repositoryRoot, 'database/baseline/sql/30-reference-seeds.sql')
const assertionsPath = resolve(repositoryRoot, 'database/baseline/reference-seed-assertions.json')
const descriptorPath = resolve(
  repositoryRoot,
  'database/baseline/components/30-reference-seeds.component.json'
)

const source = {
  settings: 'supabase/migrations/20260718100000_settings_workload_limits_wave.sql',
  pricesV1: 'supabase/migrations/20260722130000_ai_budget_price_seeds_v1.sql',
  pricesV2: 'supabase/migrations/20260722190000_ai_budget_deepseek_prices_v2.sql',
  enrichment: 'apps/core/src/migrations/20260430_unified_object_metadata_ai_enrichment_core_v1.ts',
  graph: 'apps/core/src/migrations/20260507_object_intelligence_graph_v1.ts',
  fields: 'apps/core/src/migrations/20260508_object_intelligence_all_object_fields_v1.ts',
  finish: 'apps/core/src/migrations/20260509_object_layer_all_object_finish_v1.ts',
  hardening: 'apps/core/src/migrations/20260509_object_layer_finalization_hardening_v1.ts',
}

const explicitExclusions = [
  'chat_source_space_registry',
  'tool_catalog',
  'plans_and_entitlements',
  'tenant_bootstrap_data',
  'credentials',
  'users_and_memberships',
  'customer_data',
  'operational_ledgers',
  'fixtures',
  'historical_backfills',
  'rollback_repairs',
]

const catalogDefinitions = {
  object_enrichment_recipe: {
    key: 'recipe_key',
    timestamp: '2026-04-30T00:00:00.000Z',
    sources: [source.enrichment],
    stageColumns: `
  recipe_key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  prompt_layer TEXT NOT NULL,
  object_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  default_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  feature_flag TEXT,
  model_profile_key TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  description TEXT,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),`,
    payloadColumns: [
      'recipe_key',
      'label',
      'prompt_layer',
      'object_types',
      'default_enabled',
      'feature_flag',
      'model_profile_key',
      'version',
      'description',
      'config',
      'is_active',
    ],
    hasId: true,
  },
  object_field_definition: {
    key: 'field_key',
    sources: [source.graph, source.fields, source.finish],
    sourceTimestamps: {
      [source.graph]: '2026-05-07T00:00:00.000Z',
      [source.fields]: '2026-05-08T00:00:00.000Z',
      [source.finish]: '2026-05-09T00:00:00.000Z',
    },
    stageColumns: `
  field_key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  description TEXT,
  value_type TEXT NOT NULL,
  field_group TEXT NOT NULL,
  applies_to_object_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  applies_to_schema_profiles TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  aliases TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  examples JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_core BOOLEAN NOT NULL DEFAULT FALSE,
  is_sensitive BOOLEAN NOT NULL DEFAULT FALSE,
  is_searchable BOOLEAN NOT NULL DEFAULT TRUE,
  is_agent_visible BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),`,
    payloadColumns: [
      'field_key',
      'label',
      'description',
      'value_type',
      'field_group',
      'applies_to_object_types',
      'applies_to_schema_profiles',
      'aliases',
      'examples',
      'is_core',
      'is_sensitive',
      'is_searchable',
      'is_agent_visible',
    ],
    hasId: true,
  },
  object_schema_profile: {
    key: 'profile_key',
    sources: [source.graph, source.finish],
    sourceTimestamps: {
      [source.graph]: '2026-05-07T00:00:00.000Z',
      [source.finish]: '2026-05-09T00:00:00.000Z',
    },
    stageColumns: `
  profile_key TEXT PRIMARY KEY,
  object_type TEXT NOT NULL,
  semantic_type TEXT,
  required_fields TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  recommended_fields TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  optional_fields TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  relation_rules JSONB NOT NULL DEFAULT '[]'::jsonb,
  extraction_rules JSONB NOT NULL DEFAULT '{}'::jsonb,
  validation_rules JSONB NOT NULL DEFAULT '{}'::jsonb,
  version INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),`,
    payloadColumns: [
      'profile_key',
      'object_type',
      'semantic_type',
      'required_fields',
      'recommended_fields',
      'optional_fields',
      'relation_rules',
      'extraction_rules',
      'validation_rules',
      'version',
      'is_active',
    ],
    hasId: true,
  },
  relationship_type_definition: {
    key: 'relationship_type',
    sources: [source.graph, source.hardening],
    sourceTimestamps: {
      [source.graph]: '2026-05-07T00:00:00.000Z',
      [source.hardening]: '2026-05-09T00:00:01.000Z',
    },
    stageColumns: `
  relationship_type TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  inverse_relationship_type TEXT,
  allowed_source_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  allowed_target_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  description TEXT,
  auto_confirm_policy TEXT NOT NULL DEFAULT 'never',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),`,
    payloadColumns: [
      'relationship_type',
      'label',
      'inverse_relationship_type',
      'allowed_source_types',
      'allowed_target_types',
      'description',
      'auto_confirm_policy',
      'is_active',
    ],
    hasId: false,
  },
  context_pack_recipe: {
    key: 'recipe_key',
    sources: [source.graph, source.finish, source.hardening],
    sourceTimestamps: {
      [source.graph]: '2026-05-07T00:00:00.000Z',
      [source.finish]: '2026-05-09T00:00:00.000Z',
      [source.hardening]: '2026-05-09T00:00:01.000Z',
    },
    stageColumns: `
  recipe_key TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  allowed_object_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  allowed_schema_profiles TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  include_projection BOOLEAN NOT NULL DEFAULT TRUE,
  include_fields BOOLEAN NOT NULL DEFAULT TRUE,
  include_items BOOLEAN NOT NULL DEFAULT TRUE,
  include_verified_snippets BOOLEAN NOT NULL DEFAULT TRUE,
  include_evidence BOOLEAN NOT NULL DEFAULT TRUE,
  include_relationships BOOLEAN NOT NULL DEFAULT FALSE,
  include_relation_candidates BOOLEAN NOT NULL DEFAULT FALSE,
  include_memory_candidates BOOLEAN NOT NULL DEFAULT FALSE,
  include_source_map BOOLEAN NOT NULL DEFAULT FALSE,
  include_full_source_text BOOLEAN NOT NULL DEFAULT FALSE,
  max_related_objects INTEGER NOT NULL DEFAULT 0,
  max_snippets INTEGER,
  max_segments INTEGER,
  source_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  field_filter JSONB NOT NULL DEFAULT '{}'::jsonb,
  runtime_defaults JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),`,
    payloadColumns: [
      'recipe_key',
      'purpose',
      'allowed_object_types',
      'allowed_schema_profiles',
      'include_projection',
      'include_fields',
      'include_items',
      'include_verified_snippets',
      'include_evidence',
      'include_relationships',
      'include_relation_candidates',
      'include_memory_candidates',
      'include_source_map',
      'include_full_source_text',
      'max_related_objects',
      'max_snippets',
      'max_segments',
      'source_policy',
      'field_filter',
      'runtime_defaults',
      'is_active',
    ],
    hasId: true,
  },
}

const settingsRows = [
  {
    key: 'ai.workload_rollout',
    value: { catalog_version: '2026-07-18.v1', mode: 'shadow' },
    revision: 1,
    created_at: '2026-07-18T10:00:00.000Z',
    updated_at: '2026-07-18T10:00:00.000Z',
  },
  {
    key: 'chat_upload_limits',
    value: {
      defaults: {
        maxAggregateBytes: 262144000,
        maxFileBytes: 31457280,
        maxFilesPerMessage: 50,
      },
      maximums: {
        maxAggregateBytes: 262144000,
        maxFileBytes: 31457280,
        maxFilesPerMessage: 50,
      },
    },
    revision: 1,
    created_at: '2026-07-18T10:00:00.000Z',
    updated_at: '2026-07-18T10:00:00.000Z',
  },
]

function buildPriceRows() {
  const rows = []
  const priceClasses = {
    flash: {
      usage_total: 280000,
      input_tokens: 140000,
      cached_input_tokens: 2800,
      output_tokens: 280000,
    },
    pro: {
      usage_total: 870000,
      input_tokens: 435000,
      cached_input_tokens: 3625,
      output_tokens: 870000,
    },
  }
  const addDeepSeekWindow = ({ models, effectiveFrom, effectiveUntil, revision, createdAt }) => {
    for (const [exactModel, priceClass] of models) {
      for (const [sku, rateMicros] of Object.entries(priceClasses[priceClass])) {
        rows.push({
          scope: 'platform',
          tenant_id: null,
          resolved_provider: 'deepseek',
          credential_alias: null,
          exact_model: exactModel,
          protocol: 'deepseek_chat_completions',
          sku,
          unit: 'token',
          currency: 'USD',
          rate_micros: rateMicros,
          unit_quantity: 1000000,
          effective_from: effectiveFrom,
          effective_until: effectiveUntil,
          source_kind: 'provider_public',
          source_revision: revision,
          created_by: 'set-m12-migration',
          created_at: createdAt,
        })
      }
    }
  }

  addDeepSeekWindow({
    models: [
      ['deepseek-v4-flash', 'flash'],
      ['deepseek-chat', 'flash'],
      ['deepseek-reasoner', 'flash'],
      ['deepseek-v4-pro', 'pro'],
    ],
    effectiveFrom: '2026-07-22T00:00:00.000Z',
    effectiveUntil: '2026-07-24T15:59:00.000Z',
    revision: 'deepseek-pricing-2026-07-22-v4',
    createdAt: '2026-07-22T13:00:00.000Z',
  })

  for (const provider of [
    'openai',
    'openrouter',
    'anthropic',
    'cohere',
    'deepseek',
    'zhipu',
    'groq',
    'jina',
  ]) {
    rows.push({
      scope: 'platform',
      tenant_id: null,
      resolved_provider: provider,
      credential_alias: null,
      exact_model: 'provider-control-plane',
      protocol: 'provider_control_plane',
      sku: 'request_count',
      unit: 'request',
      currency: 'USD',
      rate_micros: 0,
      unit_quantity: 1,
      effective_from: '2026-07-22T00:00:00.000Z',
      effective_until: '9999-12-31T23:59:59.000Z',
      source_kind: 'manual',
      source_revision: 'sara-provider-control-free-v1',
      created_by: 'set-m12-migration',
      created_at: '2026-07-22T13:00:00.000Z',
    })
  }

  addDeepSeekWindow({
    models: [
      ['deepseek-v4-flash', 'flash'],
      ['deepseek-v4-pro', 'pro'],
    ],
    effectiveFrom: '2026-07-24T15:59:00.000Z',
    effectiveUntil: '2026-08-24T15:59:00.000Z',
    revision: 'deepseek-pricing-2026-07-22-post-alias-v4',
    createdAt: '2026-07-22T19:00:00.000Z',
  })

  return rows.sort((left, right) => priceKey(left).localeCompare(priceKey(right)))
}

function priceKey(row) {
  return [
    row.scope,
    row.resolved_provider,
    row.exact_model,
    row.protocol,
    row.sku,
    row.unit,
    row.currency,
    row.effective_from,
    row.effective_until,
  ].join('|')
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stableValue(entry)])
    )
  }
  return value
}

function stableStringify(value) {
  return JSON.stringify(stableValue(value))
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

function readSource(path) {
  return readFileSync(resolve(repositoryRoot, path), 'utf8')
}

function extractInsert(path, table) {
  const contents = readSource(path)
  const start = contents.indexOf(`INSERT INTO ${table}`)
  assert.notEqual(start, -1, `missing ${table} insert in ${path}`)
  const end = contents.indexOf(';\n', start)
  assert.notEqual(end, -1, `unterminated ${table} insert in ${path}`)
  return contents.slice(start, end + 1)
}

function splitValueTuples(statement) {
  const valuesMarker = statement.indexOf(') VALUES')
  const conflictMarker = statement.indexOf('\nON CONFLICT', valuesMarker)
  assert.notEqual(valuesMarker, -1)
  assert.notEqual(conflictMarker, -1)
  const input = statement.slice(valuesMarker + ') VALUES'.length, conflictMarker)
  const tuples = []
  let depth = 0
  let start = -1
  let quoted = false

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index]
    if (quoted) {
      if (character === "'" && input[index + 1] === "'") {
        index += 1
      } else if (character === "'") {
        quoted = false
      }
      continue
    }
    if (character === "'") {
      quoted = true
    } else if (character === '(') {
      if (depth === 0) start = index
      depth += 1
    } else if (character === ')') {
      depth -= 1
      if (depth === 0 && start !== -1) {
        tuples.push(input.slice(start, index + 1).trim())
        start = -1
      }
    }
  }

  assert.equal(depth, 0, 'unbalanced seed tuple')
  return tuples
}

function tupleKey(tuple) {
  const match = tuple.match(/^\(\s*'((?:''|[^'])*)'/s)
  assert.ok(match, `seed tuple has no literal natural key: ${tuple.slice(0, 80)}`)
  return match[1].replaceAll("''", "'")
}

function normalizedTuple(tuple) {
  return tuple.replace(/\s+/g, ' ').trim()
}

function catalogState(table, definition) {
  const rows = new Map()
  const origins = new Map()
  for (const path of definition.sources) {
    const statement = extractInsert(path, table)
    for (const tuple of splitValueTuples(statement)) {
      const key = tupleKey(tuple)
      rows.set(key, normalizedTuple(tuple))
      origins.set(key, path)
    }
  }
  return [...rows]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, tuple]) => ({
      key,
      payload_sha256: sha256(tuple),
      source: origins.get(key),
    }))
}

function catalogConsolidation(table, definition) {
  const origins = new Map()
  const overrides = []
  let sourceTupleCount = 0
  for (const path of definition.sources) {
    const statement = extractInsert(path, table)
    for (const tuple of splitValueTuples(statement)) {
      sourceTupleCount += 1
      const key = tupleKey(tuple)
      const previousSource = origins.get(key)
      if (previousSource) {
        overrides.push({
          key,
          previous_source: previousSource,
          final_source: path,
        })
      }
      origins.set(key, path)
    }
  }
  return {
    source_tuple_count: sourceTupleCount,
    final_key_count: origins.size,
    overrides,
  }
}

function uuidExpression(table, keyExpression) {
  return `extensions.uuid_generate_v5(
    '6ba7b810-9dad-11d1-80b4-00c04fd430c8'::UUID,
    'getsara.pro/database-baseline/v1/${table}/' || ${keyExpression}
  )`
}

function indent(value, spaces) {
  const prefix = ' '.repeat(spaces)
  return value
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n')
}

function buildSettingsSql() {
  const values = settingsRows
    .map(
      (row) =>
        `  (${sqlString(row.key)}, ${sqlString(stableStringify(row.value))}::JSONB, ${
          row.revision
        }, ${sqlString(row.created_at)}::TIMESTAMPTZ, ${sqlString(row.updated_at)}::TIMESTAMPTZ)`
    )
    .join(',\n')

  return `-- seed-payload-begin: platform_runtime_settings
CREATE TEMP TABLE sara_reference_seed_platform_runtime_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  revision BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
) ON COMMIT DROP;

INSERT INTO pg_temp.sara_reference_seed_platform_runtime_settings (
  key, value, revision, created_at, updated_at
) VALUES
${values};
-- seed-payload-end: platform_runtime_settings

INSERT INTO public.platform_runtime_settings (
  key, value, revision, created_by, updated_by, created_at, updated_at
)
SELECT key, value, revision, NULL, NULL, created_at, updated_at
FROM pg_temp.sara_reference_seed_platform_runtime_settings
ORDER BY key
ON CONFLICT (key) DO NOTHING;

DO $sara_verify_platform_runtime_settings$
DECLARE
  mismatch_count BIGINT;
BEGIN
  SELECT count(*) INTO mismatch_count
  FROM pg_temp.sara_reference_seed_platform_runtime_settings AS expected
  LEFT JOIN public.platform_runtime_settings AS actual USING (key)
  WHERE actual.key IS NULL
    OR ROW(
      actual.value,
      actual.revision,
      actual.created_by,
      actual.updated_by,
      actual.created_at,
      actual.updated_at
    ) IS DISTINCT FROM ROW(
      expected.value,
      expected.revision,
      NULL::UUID,
      NULL::UUID,
      expected.created_at,
      expected.updated_at
    );

  IF mismatch_count <> 0 THEN
    RAISE EXCEPTION
      'reference seed mismatch for platform_runtime_settings: % row(s)',
      mismatch_count;
  END IF;
END;
$sara_verify_platform_runtime_settings$;`
}

function buildPricesSql(priceRows) {
  const columns = [
    'scope',
    'tenant_id',
    'resolved_provider',
    'credential_alias',
    'exact_model',
    'protocol',
    'sku',
    'unit',
    'currency',
    'rate_micros',
    'unit_quantity',
    'effective_from',
    'effective_until',
    'source_kind',
    'source_revision',
    'created_by',
    'created_at',
  ]
  const values = priceRows
    .map((row) => {
      const rendered = columns.map((column) => {
        const value = row[column]
        if (value === null) return 'NULL'
        if (['rate_micros', 'unit_quantity'].includes(column)) return String(value)
        if (['effective_from', 'effective_until', 'created_at'].includes(column)) {
          return `${sqlString(value)}::TIMESTAMPTZ`
        }
        return sqlString(value)
      })
      return `  (${rendered.join(', ')})`
    })
    .join(',\n')

  const naturalKeyExpression = [
    'expected.scope',
    'expected.resolved_provider',
    'expected.exact_model',
    'expected.protocol',
    'expected.sku',
    'expected.unit',
    'expected.currency',
    `to_char(expected.effective_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    `to_char(expected.effective_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  ].join(` || '|' || `)
  const deterministicId = uuidExpression('ai_pricing_version', naturalKeyExpression)

  return `-- seed-payload-begin: ai_pricing_version
CREATE TEMP TABLE sara_reference_seed_ai_pricing_version (
  scope TEXT NOT NULL,
  tenant_id UUID,
  resolved_provider TEXT NOT NULL,
  credential_alias UUID,
  exact_model TEXT NOT NULL,
  protocol TEXT NOT NULL,
  sku TEXT NOT NULL,
  unit TEXT NOT NULL,
  currency TEXT NOT NULL,
  rate_micros BIGINT NOT NULL,
  unit_quantity BIGINT NOT NULL,
  effective_from TIMESTAMPTZ NOT NULL,
  effective_until TIMESTAMPTZ NOT NULL,
  source_kind TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (
    scope, resolved_provider, exact_model, protocol, sku, unit, currency,
    effective_from, effective_until
  )
) ON COMMIT DROP;

INSERT INTO pg_temp.sara_reference_seed_ai_pricing_version (${columns.join(', ')})
VALUES
${values};
-- seed-payload-end: ai_pricing_version

INSERT INTO public.ai_pricing_version (
  id, scope, tenant_id, resolved_provider, credential_alias, exact_model,
  protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from,
  effective_until, source_kind, source_revision, created_by, created_at
)
SELECT
${indent(deterministicId, 2)},
  expected.scope,
  expected.tenant_id,
  expected.resolved_provider,
  expected.credential_alias,
  expected.exact_model,
  expected.protocol,
  expected.sku,
  expected.unit,
  expected.currency,
  expected.rate_micros,
  expected.unit_quantity,
  expected.effective_from,
  expected.effective_until,
  expected.source_kind,
  expected.source_revision,
  expected.created_by,
  expected.created_at
FROM pg_temp.sara_reference_seed_ai_pricing_version AS expected
WHERE NOT EXISTS (
  SELECT 1
  FROM public.ai_pricing_version AS actual
  WHERE actual.scope = expected.scope
    AND actual.tenant_id IS NOT DISTINCT FROM expected.tenant_id
    AND actual.resolved_provider = expected.resolved_provider
    AND actual.credential_alias IS NOT DISTINCT FROM expected.credential_alias
    AND actual.exact_model = expected.exact_model
    AND actual.protocol = expected.protocol
    AND actual.sku = expected.sku
    AND actual.unit = expected.unit
    AND actual.currency = expected.currency
    AND actual.effective_from = expected.effective_from
    AND actual.effective_until = expected.effective_until
)
ORDER BY
  expected.scope,
  expected.resolved_provider,
  expected.exact_model,
  expected.protocol,
  expected.sku,
  expected.effective_from;

DO $sara_verify_ai_pricing_version$
DECLARE
  mismatch_count BIGINT;
BEGIN
  SELECT count(*) INTO mismatch_count
  FROM pg_temp.sara_reference_seed_ai_pricing_version AS expected
  LEFT JOIN public.ai_pricing_version AS actual
    ON actual.scope = expected.scope
    AND actual.tenant_id IS NOT DISTINCT FROM expected.tenant_id
    AND actual.resolved_provider = expected.resolved_provider
    AND actual.credential_alias IS NOT DISTINCT FROM expected.credential_alias
    AND actual.exact_model = expected.exact_model
    AND actual.protocol = expected.protocol
    AND actual.sku = expected.sku
    AND actual.unit = expected.unit
    AND actual.currency = expected.currency
    AND actual.effective_from = expected.effective_from
    AND actual.effective_until = expected.effective_until
  WHERE actual.id IS NULL
    OR ROW(
      actual.id,
      actual.rate_micros,
      actual.unit_quantity,
      actual.source_kind,
      actual.source_revision,
      actual.created_by,
      actual.created_at
    ) IS DISTINCT FROM ROW(
${indent(deterministicId, 6)},
      expected.rate_micros,
      expected.unit_quantity,
      expected.source_kind,
      expected.source_revision,
      expected.created_by,
      expected.created_at
    );

  IF mismatch_count <> 0 THEN
    RAISE EXCEPTION
      'reference seed mismatch for ai_pricing_version: % row(s)',
      mismatch_count;
  END IF;
END;
$sara_verify_ai_pricing_version$;`
}

function sourceTimestamp(definition, path) {
  return definition.sourceTimestamps?.[path] ?? definition.timestamp
}

function buildCatalogSql(table, definition) {
  const stage = `sara_reference_seed_${table}`
  const blocks = []
  for (const path of definition.sources) {
    const original = extractInsert(path, table)
    const statement = original.replace(`INSERT INTO ${table}`, `INSERT INTO pg_temp.${stage}`)
    const keys = splitValueTuples(original).map(tupleKey).sort()
    const timestamp = sourceTimestamp(definition, path)
    blocks.push(`-- provenance-source: ${path}
${statement}

UPDATE pg_temp.${stage}
SET
  created_source_at = COALESCE(created_source_at, ${sqlString(timestamp)}::TIMESTAMPTZ),
  updated_source_at = ${sqlString(timestamp)}::TIMESTAMPTZ,
  final_source_path = ${sqlString(path)}
WHERE ${definition.key} IN (${keys.map(sqlString).join(', ')});`)
  }

  const insertColumns = [
    ...(definition.hasId ? ['id'] : []),
    ...definition.payloadColumns,
    'created_at',
    'updated_at',
  ]
  const selectColumns = [
    ...(definition.hasId ? [uuidExpression(table, `expected.${definition.key}`)] : []),
    ...definition.payloadColumns.map((column) => `expected.${column}`),
    'expected.created_source_at',
    'expected.updated_source_at',
  ]
  const actualCompare = [
    ...(definition.hasId ? [`actual.id`] : []),
    ...definition.payloadColumns.map((column) => `actual.${column}`),
    'actual.created_at',
    'actual.updated_at',
  ]
  const expectedCompare = [
    ...(definition.hasId ? [uuidExpression(table, `expected.${definition.key}`)] : []),
    ...definition.payloadColumns.map((column) => `expected.${column}`),
    'expected.created_source_at',
    'expected.updated_source_at',
  ]

  return `-- seed-payload-begin: ${table}
CREATE TEMP TABLE ${stage} (
${definition.stageColumns}
  created_source_at TIMESTAMPTZ,
  updated_source_at TIMESTAMPTZ,
  final_source_path TEXT
) ON COMMIT DROP;

${blocks.join('\n\n')}
-- seed-payload-end: ${table}

INSERT INTO public.${table} (${insertColumns.join(', ')})
SELECT
${selectColumns.map((column) => indent(column, 2)).join(',\n')}
FROM pg_temp.${stage} AS expected
ORDER BY expected.${definition.key}
ON CONFLICT (${definition.key}) DO NOTHING;

DO $sara_verify_${table}$
DECLARE
  mismatch_count BIGINT;
BEGIN
  SELECT count(*) INTO mismatch_count
  FROM pg_temp.${stage} AS expected
  LEFT JOIN public.${table} AS actual USING (${definition.key})
  WHERE actual.${definition.key} IS NULL
    OR expected.created_source_at IS NULL
    OR expected.updated_source_at IS NULL
    OR expected.final_source_path IS NULL
    OR ROW(
${actualCompare.map((column) => indent(column, 6)).join(',\n')}
    ) IS DISTINCT FROM ROW(
${expectedCompare.map((column) => indent(column, 6)).join(',\n')}
    );

  IF mismatch_count <> 0 THEN
    RAISE EXCEPTION
      'reference seed mismatch for ${table}: % row(s)',
      mismatch_count;
  END IF;
END;
$sara_verify_${table}$;`
}

function buildSql() {
  const priceRows = buildPriceRows()
  const catalogSql = Object.entries(catalogDefinitions)
    .map(([table, definition]) => buildCatalogSql(table, definition))
    .join('\n\n')

  return `-- Canonical DBB-M09 reference data.
-- Generated and drift-checked by database/baseline/tests/reference-seeds.test.mjs.
-- Fresh-install baseline only: do not execute this component against live/customer data.

${buildSettingsSql()}

${buildPricesSql(priceRows)}

${catalogSql}
`
}

function tableAssertion(keyName, rows) {
  return {
    natural_key: keyName,
    expected_count: rows.length,
    expected_keys: rows.map((row) => row.key),
    payload_sha256: sha256(stableStringify(rows)),
    rows,
  }
}

function buildAssertions(sql) {
  const priceRows = buildPriceRows().map((row) => ({
    key: priceKey(row),
    payload_sha256: sha256(stableStringify(row)),
    source:
      row.source_revision === 'deepseek-pricing-2026-07-22-post-alias-v4'
        ? source.pricesV2
        : source.pricesV1,
  }))
  const settingAssertions = settingsRows.map((row) => ({
    key: row.key,
    payload_sha256: sha256(stableStringify(row)),
    source: source.settings,
  }))
  const catalogs = Object.fromEntries(
    Object.entries(catalogDefinitions).map(([table, definition]) => [
      table,
      tableAssertion(definition.key, catalogState(table, definition)),
    ])
  )

  return {
    schema: 'sara.db-baseline.reference-seed-assertions.v1',
    component_id: 'reference-seeds',
    sql_sha256: sha256(sql),
    provenance: Object.values(source)
      .sort()
      .map((path) => ({
        path,
        sha256: sha256(readSource(path)),
      })),
    exclusions: explicitExclusions,
    catalog_consolidation: Object.fromEntries(
      Object.entries(catalogDefinitions).map(([table, definition]) => [
        table,
        catalogConsolidation(table, definition),
      ])
    ),
    tables: {
      platform_runtime_settings: tableAssertion('key', settingAssertions),
      ai_pricing_version: tableAssertion('immutable_price_key', priceRows),
      ...catalogs,
    },
  }
}

function buildDescriptor() {
  return {
    schema: 'sara.db-baseline.component.v1',
    id: 'reference-seeds',
    kind: 'reference-seeds',
    order: 30,
    data_policy: 'reference-data',
    requires: ['security-bootstrap'],
    provenance: Object.values(source).sort(),
    files: [
      'database/baseline/reference-seed-assertions.json',
      'database/baseline/sql/30-reference-seeds.sql',
    ],
  }
}

function jsonDocument(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

function generatedArtifacts() {
  const sql = buildSql()
  return {
    sql,
    assertions: jsonDocument(buildAssertions(sql)),
    descriptor: jsonDocument(buildDescriptor()),
  }
}

if (process.argv.includes('--write')) {
  const artifacts = generatedArtifacts()
  writeFileSync(sqlPath, artifacts.sql)
  writeFileSync(assertionsPath, artifacts.assertions)
  writeFileSync(descriptorPath, artifacts.descriptor)
}

test('checked-in reference-seed artifacts are deterministic', () => {
  const artifacts = generatedArtifacts()
  assert.equal(readFileSync(sqlPath, 'utf8'), artifacts.sql)
  assert.deepEqual(
    JSON.parse(readFileSync(assertionsPath, 'utf8')),
    JSON.parse(artifacts.assertions)
  )
  assert.deepEqual(
    JSON.parse(readFileSync(descriptorPath, 'utf8')),
    JSON.parse(artifacts.descriptor)
  )
})

test('assertions preserve frozen provenance, keys, counts, and payload hashes', () => {
  const assertions = JSON.parse(readFileSync(assertionsPath, 'utf8'))
  assert.equal(assertions.provenance.length, 8)
  for (const entry of assertions.provenance) {
    assert.equal(sha256(readSource(entry.path)), entry.sha256)
  }
  for (const table of Object.values(assertions.tables)) {
    assert.equal(table.expected_count, table.expected_keys.length)
    assert.equal(table.expected_count, table.rows.length)
    assert.deepEqual(
      table.expected_keys,
      [...table.expected_keys].sort((left, right) => left.localeCompare(right))
    )
    assert.equal(new Set(table.expected_keys).size, table.expected_count)
    assert.equal(table.payload_sha256, sha256(stableStringify(table.rows)))
    for (const row of table.rows) {
      assert.match(row.payload_sha256, /^[a-f0-9]{64}$/)
    }
  }
  assert.deepEqual(assertions.catalog_consolidation, {
    object_enrichment_recipe: {
      source_tuple_count: 3,
      final_key_count: 3,
      overrides: [],
    },
    object_field_definition: {
      source_tuple_count: 167,
      final_key_count: 167,
      overrides: [],
    },
    object_schema_profile: {
      source_tuple_count: 20,
      final_key_count: 18,
      overrides: [
        {
          key: 'contact.identity.v1',
          previous_source: source.graph,
          final_source: source.finish,
        },
        {
          key: 'company.identity.v1',
          previous_source: source.graph,
          final_source: source.finish,
        },
      ],
    },
    relationship_type_definition: {
      source_tuple_count: 44,
      final_key_count: 39,
      overrides: [
        {
          key: 'attached_to',
          previous_source: source.graph,
          final_source: source.hardening,
        },
        {
          key: 'attachment_of',
          previous_source: source.graph,
          final_source: source.hardening,
        },
        {
          key: 'has_attachment',
          previous_source: source.graph,
          final_source: source.hardening,
        },
        {
          key: 'linked_to',
          previous_source: source.graph,
          final_source: source.hardening,
        },
        {
          key: 'has_attendee',
          previous_source: source.graph,
          final_source: source.hardening,
        },
      ],
    },
    context_pack_recipe: {
      source_tuple_count: 15,
      final_key_count: 15,
      overrides: [],
    },
  })
})

test('SQL is idempotent, exact-match rejecting, and limited to safe tables', () => {
  const sql = readFileSync(sqlPath, 'utf8')
  const publicTargets = [...sql.matchAll(/\bINSERT INTO public\.([a-z0-9_]+)/g)].map(
    (match) => match[1]
  )
  assert.deepEqual([...new Set(publicTargets)].sort(), [
    'ai_pricing_version',
    'context_pack_recipe',
    'object_enrichment_recipe',
    'object_field_definition',
    'object_schema_profile',
    'platform_runtime_settings',
    'relationship_type_definition',
  ])
  assert.equal(/\b(?:UPDATE|DELETE FROM) public\./i.test(sql), false)
  assert.equal((sql.match(/\bRAISE EXCEPTION\b/g) ?? []).length, 7)
  assert.equal((sql.match(/\bDO NOTHING\b/g) ?? []).length, 6)
  assert.equal(sql.includes('WHERE NOT EXISTS ('), true)
  assert.equal(sql.includes('extensions.uuid_generate_v5'), true)
  assert.equal(sql.includes('NOW()'), true, 'NOW() is allowed only inside isolated staging')
  assert.equal(/(?:created_source_at|updated_source_at)\s*=\s*NOW\(\)/i.test(sql), false)
  const topLevelSql = sql.replace(/\bDO\s+\$([a-z0-9_]+)\$[\s\S]*?\$\1\$;/gi, '')
  assert.equal(
    /^\s*(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT)\b/im.test(topLevelSql),
    false,
    'the baseline coordinator exclusively owns transaction control'
  )
})

test('artifacts have explicit exclusions and no credential, identity, or tenant payload', () => {
  const assertions = JSON.parse(readFileSync(assertionsPath, 'utf8'))
  assert.deepEqual(assertions.exclusions, explicitExclusions)
  const artifacts = [
    readFileSync(sqlPath, 'utf8'),
    readFileSync(assertionsPath, 'utf8'),
    readFileSync(descriptorPath, 'utf8'),
  ].join('\n')

  assert.equal(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(artifacts), false)
  assert.equal(/\b(?:sk|pk|rk)_[A-Za-z0-9_-]{20,}\b/.test(artifacts), false)
  assert.equal(/\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\./.test(artifacts), false)
  assert.equal(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(artifacts), false)
  assert.equal(
    /\btenant_id\s*,\s*'(?!00000000-0000-0000-0000-000000000000)[a-f0-9-]{36}'/i.test(artifacts),
    false
  )
})
