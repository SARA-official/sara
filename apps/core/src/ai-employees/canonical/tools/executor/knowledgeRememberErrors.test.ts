import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { KNOWLEDGE_REMEMBER_ERRORS, findKnowledgeRememberError, knowledgeRememberError } from '../../../../services/prepared-work/knowledgeRememberErrors'
import { generateToolErrorCodes, metadataPath } from '../../../../../../../scripts/generate-tool-error-codes'

// The whole shared pipeline is scanned so a new throw cannot hide in a helper outside the
// public remember methods. Qualified policies/reconciliation are stable code + retained detail.
function declaredCodes(source: string): string[] {
  const file = ts.createSourceFile('writer.ts', source, ts.ScriptTarget.Latest, true)
  const codes = new Set<string>()
  const literals = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) {
      const code = node.text.split(':', 1)[0]
      if (/^[A-Z][A-Z0-9_]+$/.test(code)) codes.add(code)
    }
    ts.forEachChild(node, literals)
  }
  const visit = (node: ts.Node) => {
    if (ts.isThrowStatement(node) ||
        (ts.isReturnStatement(node) && node.expression && ts.isStringLiteralLike(node.expression)) ||
        (ts.isPropertyAssignment(node) && ['reason', 'error_code'].includes(node.name.getText(file))) ||
        (ts.isCallExpression(node) && ['materializationOutcome', 'unsupported'].includes(node.expression.getText(file)))) {
      literals(node)
    }
    // The default reconciliation family is passed implicitly at some call sites.
    if (ts.isParameter(node) && node.name.getText(file) === 'reasonPrefix' && node.initializer) literals(node.initializer)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return [...codes].sort()
}

const writerFiles = [
  '../ai-employees/canonical/tools/executor/knowledgeRetractionTools.ts',
  'prepared-work/PreparedAtomicUnitChatMaterializationPipelineService.ts',
  'atomic-units/KnowledgeRememberService.ts',
  'atomic-units/KnowledgeWorkingNoteService.ts',
  'atomic-units/KnowledgePreferenceService.ts',
]

describe('knowledge_remember single error contract', () => {
  it.each(['MAIL_HARD_REJECTED','MAIL_QUARANTINED'])('exposes %s through the existing non-retryable envelope', code => {
    const error=knowledgeRememberError(code)
    expect(error).toMatchObject({schema:'canonical_agent_tool_error.v1',error_code:code,retryable_by_agent:false})
    expect(error.what_went_wrong).toMatch(/canonical mail precheck/i)
    expect(error.corrective_action).toContain('Do not store this mail')
  })
  it('covers every declared throw/rejection code, including helper and qualified error families', () => {
    const missing: Record<string, string[]> = {}
    for (const path of writerFiles) {
      const source = readFileSync(fileURLToPath(new URL(`../../../../services/${path}`, import.meta.url)), 'utf8')
      const codes = declaredCodes(source).filter(code => !findKnowledgeRememberError(code))
      if (codes.length) missing[path] = codes
    }
    expect(missing).toEqual({})
    expect(findKnowledgeRememberError('INSTRUCTION_REQUIRED')).toBeDefined()
  })

  it('detects a newly thrown code and a qualified rejection absent from the table', () => {
    expect(declaredCodes("throw new Error('NEW_WRITER_ERROR'); return {status: 'rejected', reason: `NEW_POLICY:${detail}`}"))
      .toEqual(['NEW_POLICY', 'NEW_WRITER_ERROR'])
    expect(findKnowledgeRememberError('NEW_WRITER_ERROR')).toBeUndefined()
  })

  it('keeps generated metadata exactly in sync without changing any descriptions', () => {
    const source = readFileSync(metadataPath, 'utf8')
    expect(generateToolErrorCodes(source)).toBe(source)
  })

  it('renders every row through the existing envelope, with readable text and EN corrective action', () => {
    expect(new Set(KNOWLEDGE_REMEMBER_ERRORS.map(row => row.code)).size).toBe(KNOWLEDGE_REMEMBER_ERRORS.length)
    for (const row of KNOWLEDGE_REMEMBER_ERRORS) {
      const result = knowledgeRememberError(row.code, row.code)
      expect(result).toMatchObject({ schema: 'canonical_agent_tool_error.v1', error_code: row.code,
        message: row.message, what_went_wrong: row.what_went_wrong, corrective_action: row.corrective_action,
        retryable_by_agent: row.retry, runtime_retryable: false, planner_retryable: row.retry })
      expect(result.message).not.toBe(result.error_code)
      expect(result.what_went_wrong).not.toBe(result.error_code)
      expect(result.corrective_action.length).toBeGreaterThan(20)
    }
  })

  it('retains qualified reasons and treats unknown dependency errors explicitly', () => {
    expect(knowledgeRememberError('RUN_STATEMENT_POLICY:SOURCE_BLOCKED')).toMatchObject({
      error_code: 'RUN_STATEMENT_POLICY:SOURCE_BLOCKED',
      corrective_action: findKnowledgeRememberError('RUN_STATEMENT_POLICY')!.corrective_action,
    })
    const unknown = knowledgeRememberError('UNEXPECTED_DEPENDENCY_ERROR', 'UNEXPECTED_DEPENDENCY_ERROR')
    expect(unknown.error_code).toBe('UNEXPECTED_DEPENDENCY_ERROR')
    expect(unknown.message).not.toBe(unknown.error_code)
    expect(unknown.retryable_by_agent).toBe(false)
  })
})
