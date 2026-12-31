import { createHash, sign, type KeyObject } from 'node:crypto'

import * as ts from 'typescript'

import {
  loadSettingsInventorySources,
  type SettingsInventorySource,
} from '../../../../../scripts/validation/settings-inventory/source-files'
import { canonicalJson, stableHash } from './AtomicUnitStore'
import type { AtomicUnitAu7Scope } from './AtomicUnitAu7Governance'
import type { AtomicUnitLegacyRetirementEvidenceVerifier } from './AtomicUnitLegacyRetirementEvidence'

export const ATOMIC_UNIT_C15_SCAN_REPORT_SCHEMA =
  'sara.atomic-unit-c15-repository-access-scan.v1' as const
export const ATOMIC_UNIT_C15_SCAN_REPORT_ARTIFACT_KIND = 'atomic_unit_c15_scan_report' as const

export type C15AccessKind =
  | 'direct_reader'
  | 'direct_writer'
  | 'export'
  | 'deletion'
  | 'dashboard'
  | 'failure_injection'
  | 'fallback_restore'

export interface C15RepositoryAccessFinding {
  readonly access_kind: 'direct_reader' | 'direct_writer' | 'unresolved_reference'
  readonly file: string
  readonly line: number
  readonly column: number
  readonly operation: string
  readonly family_match:
    | 'exact_primary_entity_type'
    | 'broad_or_dynamic'
    | 'unresolved'
    | 'provably_disjoint'
  readonly record_types: readonly string[]
  readonly target: 'ai_knowledge_record'
}

export interface C15RepositoryAccessScanReport {
  readonly schema: typeof ATOMIC_UNIT_C15_SCAN_REPORT_SCHEMA
  readonly status: 'measured' | 'failed'
  readonly acceptance: 'not_acceptable'
  readonly acceptance_reasons: readonly string[]
  readonly captured_at: string
  readonly family: string
  readonly scope: AtomicUnitAu7Scope | null
  readonly source_revision: string | null
  readonly source_content_hash: string | null
  readonly build_identity_hash: string | null
  readonly coverage: {
    readonly roots: readonly string[]
    readonly extensions: readonly string[]
    readonly files_scanned: number | null
    readonly source_bytes: number | null
    readonly tests_excluded: true
    readonly symlinks_skipped: true
    readonly skipped_roots: readonly string[]
    readonly source_load_error: string | null
    readonly parse_error_count: number | null
  }
  readonly class_results: Readonly<
    Record<
      C15AccessKind,
      {
        readonly status: 'measured_accesses' | 'not_measured'
        readonly direct_access_count: number | null
        readonly reason: string
      }
    >
  >
  readonly unresolved_reference_count: number | null
  readonly findings: readonly C15RepositoryAccessFinding[]
}

const SOURCE_ROOTS = ['apps', 'packages', 'scripts'] as const
const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]sx?)$/u
const C15_TABLE = /\b(?:public\s*\.\s*)?ai_knowledge_record\b/iu
const TABLE_QUERY_METHODS = new Map<string, 'direct_reader' | 'direct_writer'>([
  ['selectFrom', 'direct_reader'],
  ['insertInto', 'direct_writer'],
  ['updateTable', 'direct_writer'],
  ['deleteFrom', 'direct_writer'],
])
const NON_CODE_CLASS_REASONS: Readonly<
  Record<Exclude<C15AccessKind, 'direct_reader' | 'direct_writer'>, string>
> = {
  export: 'Repository source scan does not establish export parity or runtime export access.',
  deletion: 'Repository source scan does not establish deletion and retention parity.',
  dashboard:
    'Repository source scan does not establish dashboard migration or operational coverage.',
  failure_injection: 'Repository source scan does not execute injected-failure recovery.',
  fallback_restore: 'Repository source scan does not execute fallback restoration.',
}

function isTestFile(file: string): boolean {
  return /(?:^|\/)(?:__tests__|tests?)(?:\/|$)|(?:\.|-)(?:test|spec)\.[cm]?[jt]sx?$/iu.test(file)
}

function hashSources(sources: readonly SettingsInventorySource[]): string {
  const hash = createHash('sha256')
  for (const source of sources) {
    hash.update(source.file)
    hash.update('\0')
    hash.update(source.text)
    hash.update('\0')
  }
  return hash.digest('hex')
}

function parseTableName(node: ts.Expression): string | null {
  if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  return null
}

function enclosingStatementText(node: ts.Node, source: ts.SourceFile): string {
  let current: ts.Node = node
  while (current.parent && !ts.isStatement(current)) current = current.parent
  return source.text.slice(node.getStart(source), current.end)
}

function queryChainText(node: ts.CallExpression, source: ts.SourceFile): string {
  let current: ts.Node = node
  while (
    current.parent &&
    ((ts.isPropertyAccessExpression(current.parent) && current.parent.expression === current) ||
      (ts.isCallExpression(current.parent) && current.parent.expression === current))
  ) {
    current = current.parent
  }
  return source.text.slice(node.getStart(source), current.end)
}

function exactFamilyPredicate(text: string, family: string): boolean {
  const escaped = family.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const quoted = String.raw`['"]${escaped}['"]`
  const wherePredicate = new RegExp(
    String.raw`\.where\s*\(\s*['"][\w.]*primary_entity_type['"]\s*,\s*['"]=[ '"]\s*,\s*${quoted}`,
    'iu'
  )
  const sqlPredicate = new RegExp(String.raw`primary_entity_type\s*=\s*${quoted}`, 'iu')
  return wherePredicate.test(text) || sqlPredicate.test(text)
}

function recordTypeFilters(text: string): string[] {
  const values = new Set<string>()
  const eq = /\.where\s*\(\s*['"][\w.]*record_type['"]\s*,\s*['"]=['"]\s*,\s*['"]([^'"]+)['"]/giu
  const sql = /record_type\s*=\s*['"]([^'"]+)['"]/giu
  for (const regex of [eq, sql]) {
    for (const match of text.matchAll(regex)) if (match[1]) values.add(match[1])
  }
  return [...values].sort()
}

function provablyDisjoint(query: ts.CallExpression, family: string): boolean {
  if (family !== 'contact') return false
  let current: ts.Node = query
  let foreignEntity: string | null = null
  while (
    current.parent &&
    ts.isPropertyAccessExpression(current.parent) &&
    current.parent.expression === current &&
    current.parent.parent &&
    ts.isCallExpression(current.parent.parent) &&
    current.parent.parent.expression === current.parent
  ) {
    const method = current.parent.name.text
    const call = current.parent.parent
    if (method === 'where') {
      const [column, operator, value] = call.arguments
      if (
        call.arguments.length !== 3 ||
        !column ||
        !operator ||
        !value ||
        !ts.isStringLiteralLike(column) ||
        column.text !== 'primary_entity_type' ||
        !ts.isStringLiteralLike(operator) ||
        operator.text !== '=' ||
        !ts.isStringLiteralLike(value) ||
        value.text === family
      )
        return false
      foreignEntity = value.text
    } else if (
      ![
        'select',
        'selectAll',
        'orderBy',
        'limit',
        'offset',
        'execute',
        'executeTakeFirst',
      ].includes(method)
    ) {
      return false
    }
    current = call
  }
  return foreignEntity !== null
}

function operationFinding(input: {
  source: ts.SourceFile
  sourcePath: string
  call: ts.CallExpression
  operation: string
  accessKind: 'direct_reader' | 'direct_writer'
  family: string
}): C15RepositoryAccessFinding {
  const { line, character } = input.source.getLineAndCharacterOfPosition(
    input.call.getStart(input.source)
  )
  const queryText = queryChainText(input.call, input.source)
  return {
    access_kind: input.accessKind,
    file: input.sourcePath,
    line: line + 1,
    column: character + 1,
    operation: input.operation,
    family_match: provablyDisjoint(input.call, input.family)
      ? 'provably_disjoint'
      : exactFamilyPredicate(queryText, input.family)
        ? 'exact_primary_entity_type'
        : 'broad_or_dynamic',
    record_types: recordTypeFilters(queryText),
    target: 'ai_knowledge_record',
  }
}

function scanSource(
  source: SettingsInventorySource,
  family: string
): {
  findings: C15RepositoryAccessFinding[]
  parseErrors: number
} {
  const scriptKind = source.file.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : source.file.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : /\.(?:[cm]?js)$/u.test(source.file)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS
  const parsed = ts.createSourceFile(
    source.file,
    source.text,
    ts.ScriptTarget.Latest,
    true,
    scriptKind
  )
  const findings: C15RepositoryAccessFinding[] = []
  const recognizedSpans: Array<{ start: number; end: number }> = []
  const parseDiagnostics =
    (parsed as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ??
    []
  const parseErrors = parseDiagnostics.length

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const operation = node.expression.name.text
      const accessKind = TABLE_QUERY_METHODS.get(operation)
      const argument = node.arguments[0]
      if (accessKind && argument) {
        const literal = parseTableName(argument)
        if (literal && C15_TABLE.test(literal)) {
          findings.push(
            operationFinding({
              source: parsed,
              sourcePath: source.file,
              call: node,
              operation,
              accessKind,
              family,
            })
          )
          recognizedSpans.push({ start: argument.getStart(parsed), end: argument.end })
        } else if (!literal) {
          const { line, character } = parsed.getLineAndCharacterOfPosition(node.getStart(parsed))
          findings.push({
            access_kind: 'unresolved_reference',
            file: source.file,
            line: line + 1,
            column: character + 1,
            operation: `${operation}(dynamic-table)`,
            family_match: 'unresolved',
            record_types: [],
            target: 'ai_knowledge_record',
          })
        }
      }
    }

    if (
      ts.isTaggedTemplateExpression(node) &&
      ts.isIdentifier(node.tag) &&
      node.tag.text === 'sql'
    ) {
      const sqlText = node.template.getText(parsed)
      if (C15_TABLE.test(sqlText)) {
        const hasRead = /\bselect\b/iu.test(sqlText)
        const hasWrite = /\b(?:insert|update|delete|merge|truncate)\b/iu.test(sqlText)
        const operation =
          hasRead && hasWrite
            ? 'sql-read-write'
            : hasRead
              ? 'sql-select'
              : hasWrite
                ? 'sql-write'
                : 'sql-dynamic'
        const accessKind =
          hasRead && hasWrite
            ? 'direct_writer'
            : hasRead
              ? 'direct_reader'
              : hasWrite
                ? 'direct_writer'
                : 'unresolved_reference'
        const { line, character } = parsed.getLineAndCharacterOfPosition(node.getStart(parsed))
        const statementText = enclosingStatementText(node, parsed)
        findings.push({
          access_kind: accessKind,
          file: source.file,
          line: line + 1,
          column: character + 1,
          operation,
          family_match: exactFamilyPredicate(statementText, family)
            ? 'exact_primary_entity_type'
            : 'broad_or_dynamic',
          record_types: recordTypeFilters(statementText),
          target: 'ai_knowledge_record',
        })
        if (hasRead && hasWrite) {
          findings.push({
            access_kind: 'direct_reader',
            file: source.file,
            line: line + 1,
            column: character + 1,
            operation,
            family_match: 'broad_or_dynamic',
            record_types: recordTypeFilters(statementText),
            target: 'ai_knowledge_record',
          })
        }
        recognizedSpans.push({ start: node.getStart(parsed), end: node.end })
      }
    }

    if (
      (ts.isStringLiteralLike(node) || ts.isTemplateLiteral(node) || ts.isTemplateSpan(node)) &&
      C15_TABLE.test(node.getText(parsed))
    ) {
      const start = node.getStart(parsed)
      if (!recognizedSpans.some((span) => start >= span.start && start < span.end)) {
        const { line, character } = parsed.getLineAndCharacterOfPosition(start)
        findings.push({
          access_kind: 'unresolved_reference',
          file: source.file,
          line: line + 1,
          column: character + 1,
          operation: 'unclassified-table-reference',
          family_match: 'unresolved',
          record_types: [],
          target: 'ai_knowledge_record',
        })
        recognizedSpans.push({ start, end: node.end })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)

  for (const diagnostic of parseDiagnostics) {
    const position = diagnostic.start ?? 0
    const { line, character } = parsed.getLineAndCharacterOfPosition(position)
    findings.push({
      access_kind: 'unresolved_reference',
      file: source.file,
      line: line + 1,
      column: character + 1,
      operation: 'source-parse-error',
      family_match: 'unresolved',
      record_types: [],
      target: 'ai_knowledge_record',
    })
  }

  return { findings, parseErrors }
}

function failedClassResults(): C15RepositoryAccessScanReport['class_results'] {
  return {
    direct_reader: {
      status: 'measured_accesses',
      direct_access_count: null,
      reason: 'Scan failed; access count is unknown.',
    },
    direct_writer: {
      status: 'measured_accesses',
      direct_access_count: null,
      reason: 'Scan failed; access count is unknown.',
    },
    export: {
      status: 'not_measured',
      direct_access_count: null,
      reason: NON_CODE_CLASS_REASONS.export,
    },
    deletion: {
      status: 'not_measured',
      direct_access_count: null,
      reason: NON_CODE_CLASS_REASONS.deletion,
    },
    dashboard: {
      status: 'not_measured',
      direct_access_count: null,
      reason: NON_CODE_CLASS_REASONS.dashboard,
    },
    failure_injection: {
      status: 'not_measured',
      direct_access_count: null,
      reason: NON_CODE_CLASS_REASONS.failure_injection,
    },
    fallback_restore: {
      status: 'not_measured',
      direct_access_count: null,
      reason: NON_CODE_CLASS_REASONS.fallback_restore,
    },
  }
}

export async function scanC15RepositoryAccess(input: {
  readonly repositoryRoot: string
  readonly family: string
  readonly scope?: AtomicUnitAu7Scope | null
  readonly sourceRevision: string | null
  readonly buildIdentityHash?: string | null
}): Promise<C15RepositoryAccessScanReport> {
  let loaded: SettingsInventorySource[]
  try {
    loaded = await loadSettingsInventorySources({
      repositoryRoot: input.repositoryRoot,
      roots: SOURCE_ROOTS,
      extensions: SOURCE_EXTENSIONS,
    })
  } catch (error) {
    return {
      schema: ATOMIC_UNIT_C15_SCAN_REPORT_SCHEMA,
      status: 'failed',
      acceptance: 'not_acceptable',
      acceptance_reasons: ['Source loading failed; no zero count is asserted.'],
      captured_at: new Date().toISOString(),
      family: input.family,
      scope: input.scope ?? null,
      source_revision: input.sourceRevision,
      source_content_hash: null,
      build_identity_hash: input.buildIdentityHash ?? null,
      coverage: {
        roots: SOURCE_ROOTS,
        extensions: ['ts', 'tsx', 'cts', 'mts', 'js', 'jsx', 'cjs', 'mjs'],
        files_scanned: null,
        source_bytes: null,
        tests_excluded: true,
        symlinks_skipped: true,
        skipped_roots: ['generated', 'node_modules', '.git', '.next', '.turbo', 'coverage', 'dist'],
        source_load_error: error instanceof Error ? error.message : 'Unknown source loading error.',
        parse_error_count: null,
      },
      class_results: failedClassResults(),
      unresolved_reference_count: null,
      findings: [],
    }
  }

  const sources = loaded.filter((source) => !isTestFile(source.file))
  const scanned = sources.map((source) => scanSource(source, input.family))
  const findings = scanned
    .flatMap((result) => result.findings)
    .sort(
      (left, right) =>
        left.file.localeCompare(right.file) || left.line - right.line || left.column - right.column
    )
  const count = (kind: 'direct_reader' | 'direct_writer') =>
    findings.filter(
      (finding) => finding.access_kind === kind && finding.family_match !== 'provably_disjoint'
    ).length
  const unresolved = findings.filter(
    (finding) => finding.access_kind === 'unresolved_reference'
  ).length
  const directReaders = count('direct_reader')
  const directWriters = count('direct_writer')
  const parseErrorCount = scanned.reduce((sum, result) => sum + result.parseErrors, 0)
  const sourceBytes = sources.reduce((sum, source) => sum + Buffer.byteLength(source.text), 0)
  return {
    schema: ATOMIC_UNIT_C15_SCAN_REPORT_SCHEMA,
    status: parseErrorCount === 0 ? 'measured' : 'failed',
    acceptance: 'not_acceptable',
    acceptance_reasons: [
      ...(directReaders > 0
        ? [`${directReaders} direct or potentially family-applicable reader access(es) remain.`]
        : []),
      ...(directWriters > 0
        ? [`${directWriters} direct or potentially family-applicable writer access(es) remain.`]
        : []),
      ...(unresolved > 0
        ? [`${unresolved} broad, dynamic, or unclassified reference(s) remain.`]
        : []),
      ...Object.values(NON_CODE_CLASS_REASONS),
      ...(input.family !== 'contact'
        ? ['No canonical complete record-type authority is available for this family.']
        : []),
      ...(!input.scope
        ? ['No authoritative tenant/capability scope was supplied for this local scan.']
        : []),
      ...(!input.buildIdentityHash
        ? ['No immutable runtime build identity was supplied for this local scan.']
        : []),
      'No C15 zero/pass artifacts are synthesized by a source scan.',
    ],
    captured_at: new Date().toISOString(),
    family: input.family,
    scope: input.scope ?? null,
    source_revision: input.sourceRevision,
    source_content_hash: hashSources(sources),
    build_identity_hash: input.buildIdentityHash ?? null,
    coverage: {
      roots: SOURCE_ROOTS,
      extensions: ['ts', 'tsx', 'cts', 'mts', 'js', 'jsx', 'cjs', 'mjs'],
      files_scanned: sources.length,
      source_bytes: sourceBytes,
      tests_excluded: true,
      symlinks_skipped: true,
      skipped_roots: ['generated', 'node_modules', '.git', '.next', '.turbo', 'coverage', 'dist'],
      source_load_error: null,
      parse_error_count: parseErrorCount,
    },
    class_results: {
      direct_reader: {
        status: 'measured_accesses',
        direct_access_count: directReaders,
        reason: 'Counts all detected table reads, including broad/dynamic family scope.',
      },
      direct_writer: {
        status: 'measured_accesses',
        direct_access_count: directWriters,
        reason: 'Counts all detected table writes, including broad/dynamic family scope.',
      },
      export: {
        status: 'not_measured',
        direct_access_count: null,
        reason: NON_CODE_CLASS_REASONS.export,
      },
      deletion: {
        status: 'not_measured',
        direct_access_count: null,
        reason: NON_CODE_CLASS_REASONS.deletion,
      },
      dashboard: {
        status: 'not_measured',
        direct_access_count: null,
        reason: NON_CODE_CLASS_REASONS.dashboard,
      },
      failure_injection: {
        status: 'not_measured',
        direct_access_count: null,
        reason: NON_CODE_CLASS_REASONS.failure_injection,
      },
      fallback_restore: {
        status: 'not_measured',
        direct_access_count: null,
        reason: NON_CODE_CLASS_REASONS.fallback_restore,
      },
    },
    unresolved_reference_count: unresolved,
    findings,
  }
}

export function c15ScanArtifactHash(report: C15RepositoryAccessScanReport): string {
  return createHash('sha256').update(canonicalJson(report)).digest('hex')
}

export async function publishC15MeasuredEvidence(input: {
  readonly report: C15RepositoryAccessScanReport
  readonly scope: AtomicUnitAu7Scope
  readonly retirementRevision: number
  readonly existingEvidenceRefs: readonly string[]
  readonly verifier: AtomicUnitLegacyRetirementEvidenceVerifier
  readonly persist: (artifact: {
    tenantId: string
    capabilityId: string
    capabilityVersion: string
    evalRunId: string | null
    scorecardId: string | null
    artifactKind: string
    schemaVersion: string
    idempotencyKey: string
    artifact: unknown
    artifactHash: string
    provenance: Record<string, unknown>
  }) => Promise<{ id: string }>
  readonly evalRunId: string | null
  readonly scorecardId: string | null
  readonly producerId: string
  readonly keyId: string
  readonly signingKey: KeyObject
  readonly clock: () => Date
}): Promise<{
  evidenceRefs: readonly string[]
  inventory: Awaited<ReturnType<AtomicUnitLegacyRetirementEvidenceVerifier['verify']>>['inventory']
}> {
  const {
    ATOMIC_UNIT_C15_EVIDENCE_ARTIFACT_KIND,
    ATOMIC_UNIT_C15_EVIDENCE_SCHEMA,
    ATOMIC_UNIT_C15_EVIDENCE_MAX_AGE_MS,
    atomicUnitC15EvidenceArtifactHash,
  } = await import('./AtomicUnitLegacyRetirementEvidence')
  const { report, scope } = input
  const capturedAtDate = input.clock()
  // The unchanged verifier authenticates all five facts this scanner cannot measure.
  const previous = await input.verifier.verify({
    scope,
    retirementRevision: input.retirementRevision,
    evidenceRefs: input.existingEvidenceRefs,
    now: capturedAtDate,
  })
  if (
    report.status !== 'measured' ||
    scope.objectFamily !== 'contact' ||
    report.coverage.source_load_error ||
    report.coverage.parse_error_count !== 0 ||
    report.family !== scope.objectFamily ||
    canonicalJson(report.scope) !== canonicalJson(scope) ||
    report.build_identity_hash !== previous.buildIdentityHash ||
    !report.source_revision ||
    !report.source_content_hash ||
    report.class_results.direct_reader.direct_access_count !== 0 ||
    report.class_results.direct_writer.direct_access_count !== 0 ||
    report.unresolved_reference_count !== 0
  ) {
    throw new Error(
      'C15 measured repository scan is incomplete, unbound, or contains applicable accesses.'
    )
  }
  if ((input.evalRunId === null) === (input.scorecardId === null)) {
    throw new Error('C15 publication requires exactly one evaluation run or scorecard link.')
  }
  const retained = previous.inventory.filter(
    (entry) => entry.kind !== 'direct_reader' && entry.kind !== 'direct_writer'
  )
  if (retained.length !== 5 || input.signingKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('C15 requires five verified non-code facts and an Ed25519 signing key.')
  }
  const scopeHash = stableHash('atomic-unit-c15-retirement-scope-v1', scope)
  const capturedAt = capturedAtDate.toISOString()
  const freshUntil = new Date(
    capturedAtDate.getTime() + ATOMIC_UNIT_C15_EVIDENCE_MAX_AGE_MS
  ).toISOString()
  const emitted: string[] = []
  for (const kind of ['direct_reader', 'direct_writer'] as const) {
    const artifact = {
      schema: ATOMIC_UNIT_C15_EVIDENCE_SCHEMA,
      evidence_class: kind,
      tenant_id: scope.tenantId,
      object_family: scope.objectFamily,
      retirement_revision: input.retirementRevision,
      retirement_scope_hash: scopeHash,
      build_identity_hash: previous.buildIdentityHash,
      captured_at: capturedAt,
      fresh_until: freshUntil,
      validity: 'valid',
      superseded_by: null,
      result: {
        passed: true,
        inventory_id: `repository-scan:${kind}:${report.source_content_hash}`,
        owner: 'repository-access-inventory',
        path: 'apps/core/src/services/atomic-units/AtomicUnitC15RepositoryAccessInventory.ts',
        status: 'migrated',
        direct_access_count: 0,
        parity: 'passed',
        restoration_available: false,
      },
    }
    const artifactHash = atomicUnitC15EvidenceArtifactHash(artifact)
    const row = await input.persist({
      tenantId: scope.tenantId,
      capabilityId: scope.capabilityId,
      capabilityVersion: scope.capabilityVersion,
      evalRunId: input.evalRunId,
      scorecardId: input.scorecardId,
      artifactKind: ATOMIC_UNIT_C15_EVIDENCE_ARTIFACT_KIND,
      schemaVersion: ATOMIC_UNIT_C15_EVIDENCE_SCHEMA,
      idempotencyKey: `c15:${kind}:${stableHash('atomic-unit-c15-publisher-v1', { artifactHash, evalRunId: input.evalRunId, scorecardId: input.scorecardId })}`,
      artifact,
      artifactHash,
      provenance: {
        schema: 'sara.atomic-unit-c15-evidence-provenance.v1',
        producer_id: input.producerId,
        key_id: input.keyId,
        signature_algorithm: 'ed25519',
        signature_base64: sign(null, Buffer.from(artifactHash, 'hex'), input.signingKey).toString(
          'base64'
        ),
      },
    })
    emitted.push(row.id)
  }
  const evidenceRefs = [...retained.map((entry) => entry.evidenceRef), ...emitted]
  const verified = await input.verifier.verify({
    scope,
    retirementRevision: input.retirementRevision,
    evidenceRefs,
    now: input.clock(),
  })
  return { evidenceRefs, inventory: verified.inventory }
}
