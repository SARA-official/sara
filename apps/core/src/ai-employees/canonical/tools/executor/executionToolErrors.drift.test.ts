import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { EXECUTION_TOOL_ERROR_TABLES, EXECUTION_TOOL_ERROR_SOURCES } from './executionToolErrors'
import { generateToolErrorCodes, generateInternalToolErrorCodes, internalToolMetadataPaths } from '../../../../../../../scripts/generate-tool-error-codes'

const executorDirectory = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = fileURLToPath(new URL('../../../../../../../', import.meta.url))
function sourceText(path: string): string {
  return readFileSync(resolve(/^(?:apps|packages)\//.test(path) ? repositoryRoot : executorDirectory, path), 'utf8')
}
function parse(source: string) {
  return ts.createSourceFile('contract.ts', source, ts.ScriptTarget.Latest, true)
}
function propertyName(node: ts.PropertyName): string | undefined {
  return ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : undefined
}
function expression(node: ts.Expression): ts.Expression {
  while (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) node = node.expression
  return node
}
function variableInitializer(source: string, name: string): ts.Expression {
  let found: ts.Expression | undefined
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      found = expression(node.initializer)
    }
    ts.forEachChild(node, visit)
  }
  visit(parse(source))
  if (!found) throw new Error(`Missing contract declaration ${name}`)
  return found
}
function declaredObjectKeys(source: string, name: string): string[] {
  const object = variableInitializer(source, name)
  if (!ts.isObjectLiteralExpression(object)) throw new Error(`${name} is not an object declaration`)
  return object.properties.flatMap(property => {
    if (ts.isSpreadAssignment(property)) throw new Error(`Inspect spread declaration in ${name}; coverage must remain explicit`)
    return property.name ? propertyName(property.name) ?? [] : []
  }).sort()
}

function registerCodedConstructors(node: ts.Node, positions: Map<string, number>): void {
  if (ts.isClassDeclaration(node) && node.name) for (const member of node.members) {
    if (ts.isConstructorDeclaration(member)) member.parameters.forEach((parameter, index) => {
      if (ts.isIdentifier(parameter.name) && parameter.name.text === 'code') positions.set(node.name!.text, index)
    })
  }
  ts.forEachChild(node, child => registerCodedConstructors(child, positions))
}

/** Scan error positions, not arbitrary strings: business keys, time formats and status values
 * are not error declarations. A lower-case code is valid when an error class/shape declares it. */
function declaredErrorCodes(source: string): string[] {
  const file = parse(source)
  const codePositions = new Map(codedConstructors)
  registerCodedConstructors(file, codePositions)
  const codes = new Set<string>()
  const addLiteral = (node: ts.Node, allowLowercase = false) => {
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) node = expression(node)
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) {
      const code = node.text.split(':', 1)[0]
      if (/^[A-Z][A-Z0-9_]+$/.test(code) || (allowLowercase && /^[a-z][a-z0-9_]*$/.test(code))) codes.add(code)
    } else if (ts.isTemplateExpression(node)) {
      addLiteral(node.head, allowLowercase)
    } else if (ts.isConditionalExpression(node)) {
      addLiteral(node.whenTrue, allowLowercase)
      addLiteral(node.whenFalse, allowLowercase)
    } else if (ts.isBinaryExpression(node) &&
        [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) {
      addLiteral(node.left, allowLowercase)
      addLiteral(node.right, allowLowercase)
    }
  }
  const isErrorObject = (object: ts.Node): boolean => {
    if (!ts.isObjectLiteralExpression(object)) return false
    if (object.properties.some(property => ts.isPropertyAssignment(property) &&
      ['error_code', 'retryable', 'runtime_retryable', 'planner_retryable'].includes(propertyName(property.name) ?? ''))) return true
    let parent: ts.Node | undefined = object.parent
    while (parent && (ts.isAsExpression(parent) || ts.isParenthesizedExpression(parent) || ts.isConditionalExpression(parent))) parent = parent.parent
    return Boolean(parent && (ts.isReturnStatement(parent) ||
      ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && /error/i.test(parent.expression.getText(file)))))
  }
  const visit = (node: ts.Node) => {
    if (ts.isNewExpression(node) && /Error$/.test(node.expression.getText(file))) {
      const name = node.expression.getText(file)
      const position = codePositions.get(name)
      const argument = node.arguments?.[position ?? 0]
      if (argument && (ts.isStringLiteralLike(argument) || ts.isTemplateExpression(argument))) {
        addLiteral(argument, position !== undefined)
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'rejected' && node.arguments[0]) {
      addLiteral(node.arguments[0], true)
    }
    if (ts.isPropertyAssignment(node)) {
      const name = propertyName(node.name)
      const object = node.parent
      const errorShape = isErrorObject(object)
      if (name === 'error_code' || name === 'failure_code' || name?.endsWith('_error_code') ||
          name === 'task_artifact_readiness_code' || (name === 'code' && errorShape)) {
        addLiteral(node.initializer, true)
      }
      if (name === 'reason') addLiteral(node.initializer)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return [...codes].sort()
}

function namedTypeCodes(source: string, name: string): string[] {
  const codes = new Set<string>()
  let found = false
  const literals = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node)) codes.add(node.text)
    ts.forEachChild(node, literals)
  }
  const visit = (node: ts.Node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === name) { found = true; literals(node.type) }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      found = true; literals(node.initializer)
    }
    if (ts.isClassDeclaration(node) && node.name?.text === name) {
      found = true
      for (const member of node.members) if (ts.isConstructorDeclaration(member)) {
        for (const parameter of member.parameters) {
          if (ts.isIdentifier(parameter.name) && parameter.name.text === 'code' && parameter.type) literals(parameter.type)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(parse(source))
  if (!found || !codes.size) throw new Error(`Missing nonempty error taxonomy ${name}`)
  return [...codes].sort()
}
function missingCodes(codes: readonly string[], tools: readonly string[]): string[] {
  const declared = new Set(tools.flatMap(tool => (EXECUTION_TOOL_ERROR_TABLES[tool] ?? []).map(row => row.code)))
  return codes.filter(code => !declared.has(code))
}

// Read constructor declarations rather than treating a reason/offset argument as a wire code.
const codedConstructors = new Map<string, number>()
for (const path of [
  'apps/core/src/utils/errors.ts',
  'apps/core/src/services/contacts/merge/types.ts',
  'apps/core/src/services/contacts/channels/errors.ts',
  'apps/core/src/services/semantic-memory/wiki/ObjectWikiItemActionContracts.ts',
]) {
  registerCodedConstructors(parse(sourceText(path)), codedConstructors)
}

const metadataSource = sourceText('../metadata.ts')
const taxonomies: Array<{ path: string; type: string; tools: string[] }> = [
  { path: 'apps/core/src/artifacts/types.ts', type: 'ArtifactErrorCode', tools: ['artifact_create'] },
  { path: 'apps/core/src/services/audio-presentation/AudioPresentationService.ts', type: 'AudioPresentationErrorCode',
    tools: ['audio_presentation_create', 'presentation_create', 'presentation_revise'] },
  { path: 'apps/core/src/toolbroker/errors/ToolBrokerError.ts', type: 'ToolBrokerErrorCode',
    tools: ['connected_system_read', 'workspace_read', 'connected_result_read', 'connected_system_operations_list', 'connected_record_find', 'source_summary_create'] },
  { path: 'apps/core/src/toolbroker/errors/ToolBrokerError.ts', type: 'ToolBrokerModelErrorCode',
    tools: ['connected_system_read', 'workspace_read', 'connected_result_read'] },
  { path: 'apps/core/src/toolbroker/writes/errors.ts', type: 'ToolBrokerWriteErrorCode', tools: ['connected_change_propose'] },
  { path: 'apps/core/src/services/WebPageReadService.ts', type: 'WebPageReadErrorCode', tools: ['web_page_read'] },
  { path: 'apps/core/src/services/browser/BrowserRunnerContract.ts', type: 'BrowseErrorCode', tools: ['web_browse'] },
  { path: 'apps/core/src/services/SearchService.ts', type: 'SearchErrorCode', tools: ['web_search'] },
  { path: 'apps/core/src/services/semantic-memory/wiki/ObjectWikiItemActionContracts.ts', type: 'ObjectWikiItemActionErrorCode', tools: ['knowledge_correct', 'knowledge_retract'] },
  { path: 'apps/core/src/services/contacts/merge/types.ts', type: 'ContactMergeError', tools: ['crm_contact_merge'] },
  { path: 'packages/contracts/src/contacts/channels.ts', type: 'ContactsChannelErrorCodeSchema', tools: ['crm_contact_update'] },
]

describe('Ausführen error-contract drift', () => {
  it('covers every exposed schema/metadata tool and every registered internal write', () => {
    const metadataTools = declaredObjectKeys(metadataSource, 'metadataMap')
    const schemaTools = declaredObjectKeys(sourceText('../schemas.ts'), 'exposedToolSchemas')
    expect(metadataTools).toEqual(schemaTools)
    for (const tool of [...schemaTools, 'planner_report', 'user_info_send', 'my_background_work_stop']) {
      expect(EXECUTION_TOOL_ERROR_TABLES[tool], `Missing table for ${tool}`).toBeDefined()
      expect(EXECUTION_TOOL_ERROR_TABLES[tool].length, tool).toBeGreaterThan(0)
    }
    const owned = new Set(Object.values(EXECUTION_TOOL_ERROR_SOURCES).flat())
    for (const tool of schemaTools) expect(owned.has(tool), `Missing throwing-code ownership for ${tool}`).toBe(true)
  })

  it('generates metadata codes from tables without any stale hand-maintained list', () => {
    expect(generateToolErrorCodes(metadataSource) === metadataSource, 'Run scripts/generate-tool-error-codes.ts').toBe(true)
    for (const [tool, path] of Object.entries(internalToolMetadataPaths)) {
      const source = readFileSync(path, 'utf8')
      expect(generateInternalToolErrorCodes(tool, source) === source, `Regenerate internal metadata for ${tool}`).toBe(true)
    }
  })

  it('covers every direct throw and declared nested error in its owning handler table', () => {
    const missing: Record<string, string[]> = {}
    for (const [path, tools] of Object.entries(EXECUTION_TOOL_ERROR_SOURCES)) {
      const absent = missingCodes(declaredErrorCodes(sourceText(path)), tools)
      if (absent.length) missing[path] = absent
    }
    expect(missing).toEqual({})
  })

  it('covers source-bound knowledge and contact service rejections behind the adapters', () => {
    const sources: Array<{ path: string; tools: string[] }> = [
      { path: 'apps/core/src/services/atomic-units/KnowledgeRetractionService.ts', tools: ['knowledge_correct', 'knowledge_retract'] },
      { path: 'apps/core/src/services/atomic-units/ContactMailEnrichmentService.ts', tools: ['crm_contact_enrich_from_mail'] },
      { path: 'apps/core/src/services/contacts/lifecycle/service.ts', tools: ['crm_contact_trash'] },
      { path: 'apps/core/src/services/contacts/identity/service.ts', tools: ['crm_contact_create', 'crm_contact_update'] },
      { path: 'apps/core/src/services/contacts/channels/writer.ts', tools: ['crm_contact_update'] },
      { path: 'apps/core/src/services/contacts/merge/service.ts', tools: ['crm_contact_merge'] },
      { path: 'apps/core/src/services/DeliveryAcceptanceService.ts', tools: ['company_acceptance_decide', 'company_acceptance_add_evidence', 'company_acceptance_revoke_decision', 'company_acceptance_revoke_evidence'] },
    ]
    const missing: Record<string, string[]> = {}
    for (const source of sources) {
      const absent = missingCodes(declaredErrorCodes(sourceText(source.path)), source.tools)
      if (absent.length) missing[source.path] = absent
    }
    expect(missing).toEqual({})
  })

  it('keeps common executor rejection/throw codes available to every tool', () => {
    const commonCodes = new Set(['errors.ts', 'shared.ts', 'index.ts', 'principalMailExposure.ts']
      .flatMap(path => declaredErrorCodes(sourceText(path))))
    const missing: Record<string, string[]> = {}
    for (const tool of Object.keys(EXECUTION_TOOL_ERROR_TABLES)) {
      const absent = missingCodes([...commonCodes], [tool])
      if (absent.length) missing[tool] = absent
    }
    expect(missing).toEqual({})
  })

  it('covers closed downstream error taxonomies without importing their runtime dependencies', () => {
    const missing: Record<string, string[]> = {}
    for (const taxonomy of taxonomies) {
      const absent = missingCodes(namedTypeCodes(sourceText(taxonomy.path), taxonomy.type), taxonomy.tools)
      if (absent.length) missing[`${taxonomy.path}#${taxonomy.type}`] = absent
    }
    expect(missing).toEqual({})
  })

  it('fails lookup for newly thrown or nested codes, including lowercase error classes', () => {
    const codes = declaredErrorCodes("throw new Error('NEW_TOOL_REJECTION'); throw new ContactMergeError('new_merge_rejection'); return { error_code: 'NEW_RESULT_ERROR', detected: { failure_code: 'NEW_NESTED_ERROR' } }")
    expect(codes).toEqual(['NEW_NESTED_ERROR', 'NEW_RESULT_ERROR', 'NEW_TOOL_REJECTION', 'new_merge_rejection'])
    expect(missingCodes(codes, ['knowledge_remember'])).toEqual(codes)
    expect(declaredErrorCodes("class AddedError extends Error {constructor(readonly code: string) {super(code)}}; throw new AddedError('new_added_error')"))
      .toEqual(['new_added_error'])
    expect(declaredErrorCodes("const timestamp='HH24'; const timezone='UTC'; const form='NFKC'; const value={code:'invoice',country_code:'AT'}")).toEqual([])
  })

  it('requires unique codes and readable result hints for every table row', () => {
    for (const [tool, rows] of Object.entries(EXECUTION_TOOL_ERROR_TABLES)) {
      expect(new Set(rows.map(row => row.code)).size, tool).toBe(rows.length)
      for (const row of rows) {
        expect(row.message.trim(), `${tool}:${row.code}`).not.toBe(row.code)
        expect(row.message.trim().length, `${tool}:${row.code}`).toBeGreaterThan(0)
        expect(row.what_went_wrong.trim().length, `${tool}:${row.code}`).toBeGreaterThan(0)
        expect(row.corrective_action.trim().length, `${tool}:${row.code}`).toBeGreaterThan(0)
        expect(typeof row.retry).toBe('boolean')
      }
    }
  })
})
