import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const sourceRoot = resolve(process.cwd(), 'src')
const governedTables = new Set([
  'board_scope',
  'board_membership',
  'board_membership_origin',
  'board_view',
  'board_view_item_position',
])

type WriteMethod = 'insertInto' | 'updateTable' | 'deleteFrom'

interface GovernedWriteSite {
  readonly file: 'BoardService.ts' | 'BoardMembershipService.ts'
  readonly method: string
  readonly write: WriteMethod
  readonly table: string
  readonly executor: 'executor' | 'trx'
  readonly tenant: string
}

const governedWriteSites: readonly GovernedWriteSite[] = [
  {
    file: 'BoardService.ts',
    method: 'clearDefaultScopes',
    write: 'updateTable',
    table: 'board_scope',
    executor: 'executor',
    tenant: 'tenantId',
  },
  {
    file: 'BoardService.ts',
    method: 'upsertScope',
    write: 'updateTable',
    table: 'board_scope',
    executor: 'executor',
    tenant: 'tenantId',
  },
  {
    file: 'BoardService.ts',
    method: 'upsertScope',
    write: 'insertInto',
    table: 'board_scope',
    executor: 'executor',
    tenant: 'tenantId',
  },
  {
    file: 'BoardService.ts',
    method: 'replaceScopeRows',
    write: 'deleteFrom',
    table: 'board_scope',
    executor: 'executor',
    tenant: 'tenantId',
  },
  {
    file: 'BoardMembershipService.ts',
    method: 'ensureMembership',
    write: 'insertInto',
    table: 'board_membership',
    executor: 'executor',
    tenant: 'tenantId',
  },
  {
    file: 'BoardMembershipService.ts',
    method: 'upsertOrigin',
    write: 'insertInto',
    table: 'board_membership_origin',
    executor: 'executor',
    tenant: 'input.tenantId',
  },
  {
    file: 'BoardMembershipService.ts',
    method: 'clearExplicit',
    write: 'deleteFrom',
    table: 'board_membership_origin',
    executor: 'trx',
    tenant: 'tenantId',
  },
  {
    file: 'BoardMembershipService.ts',
    method: 'syncTaskMemberships',
    write: 'deleteFrom',
    table: 'board_membership_origin',
    executor: 'executor',
    tenant: 'task.tenant_id',
  },
  {
    file: 'BoardMembershipService.ts',
    method: 'tombstoneTask',
    write: 'deleteFrom',
    table: 'board_membership_origin',
    executor: 'executor',
    tenant: 'tenantId',
  },
  {
    file: 'BoardMembershipService.ts',
    method: 'ensureSystemView',
    write: 'insertInto',
    table: 'board_view',
    executor: 'executor',
    tenant: 'tenantId',
  },
  {
    file: 'BoardMembershipService.ts',
    method: 'replaceViewPositions',
    write: 'deleteFrom',
    table: 'board_view_item_position',
    executor: 'trx',
    tenant: 'input.tenantId',
  },
  {
    file: 'BoardMembershipService.ts',
    method: 'replaceViewPositions',
    write: 'insertInto',
    table: 'board_view_item_position',
    executor: 'trx',
    tenant: 'input.tenantId',
  },
  {
    file: 'BoardMembershipService.ts',
    method: 'replaceViewPositions',
    write: 'updateTable',
    table: 'board_view',
    executor: 'trx',
    tenant: 'input.tenantId',
  },
  {
    file: 'BoardMembershipService.ts',
    method: 'applyLegacyMove',
    write: 'deleteFrom',
    table: 'board_view_item_position',
    executor: 'executor',
    tenant: 'plan.tenantId',
  },
  {
    file: 'BoardMembershipService.ts',
    method: 'applyLegacyMove',
    write: 'insertInto',
    table: 'board_view_item_position',
    executor: 'executor',
    tenant: 'plan.tenantId',
  },
  {
    file: 'BoardMembershipService.ts',
    method: 'applyLegacyMove',
    write: 'updateTable',
    table: 'board_view',
    executor: 'executor',
    tenant: 'plan.tenantId',
  },
  {
    file: 'BoardMembershipService.ts',
    method: 'advanceMembershipVersion',
    write: 'updateTable',
    table: 'board_membership',
    executor: 'executor',
    tenant: 'tenantId',
  },
]

interface ParsedWriteSite {
  readonly file: GovernedWriteSite['file']
  readonly method: string
  readonly write: WriteMethod
  readonly table: string
  readonly executor: string
  readonly call: ts.CallExpression
  readonly source: ts.SourceFile
}

function parseService(file: GovernedWriteSite['file']): ts.SourceFile {
  const path = resolve(sourceRoot, 'services', file)
  return ts.createSourceFile(
    file,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
}

function containingMethodName(node: ts.Node): string | null {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (ts.isMethodDeclaration(current) && current.name && ts.isIdentifier(current.name)) {
      return current.name.text
    }
  }
  return null
}

function governedWrite(call: ts.CallExpression): {
  write: WriteMethod
  table: string
  executor: string
} | null {
  if (!ts.isPropertyAccessExpression(call.expression)) return null
  const write = call.expression.name.text as WriteMethod
  if (!['insertInto', 'updateTable', 'deleteFrom'].includes(write)) return null
  const table = call.arguments[0]
  if (!table || !ts.isStringLiteralLike(table) || !governedTables.has(table.text)) return null
  const receiver = call.expression.expression
  if (!ts.isIdentifier(receiver)) return null
  return { write, table: table.text, executor: receiver.text }
}

function collectGovernedWrites(source: ts.SourceFile, file: GovernedWriteSite['file']) {
  const writes: ParsedWriteSite[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const site = governedWrite(node)
      const method = containingMethodName(node)
      if (site && method) {
        writes.push({ file, method, ...site, call: node, source })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return writes
}

function siteKey(site: Pick<GovernedWriteSite, 'file' | 'method' | 'write' | 'table'>): string {
  return `${site.file}:${site.method}:${site.write}:${site.table}`
}

function directStatementAndBlock(node: ts.Node): { statement: ts.Statement; block: ts.Block } {
  let current: ts.Node = node
  while (current.parent && !ts.isBlock(current.parent)) current = current.parent
  if (!current.parent || !ts.isBlock(current.parent) || !ts.isStatement(current)) {
    throw new Error(`Governed write is not contained by a statement block: ${node.getText()}`)
  }
  return { statement: current, block: current.parent }
}

function callsNamed(node: ts.Node, name: string): ts.CallExpression[] {
  const calls: ts.CallExpression[] = []
  const visit = (candidate: ts.Node) => {
    if (
      ts.isCallExpression(candidate) &&
      ts.isIdentifier(candidate.expression) &&
      candidate.expression.text === name
    ) {
      calls.push(candidate)
    }
    ts.forEachChild(candidate, visit)
  }
  visit(node)
  return calls
}

function containsGovernedWrite(node: ts.Node): boolean {
  let found = false
  const visit = (candidate: ts.Node) => {
    if (found) return
    if (ts.isCallExpression(candidate) && governedWrite(candidate) !== null) {
      found = true
      return
    }
    ts.forEachChild(candidate, visit)
  }
  visit(node)
  return found
}

function isAwaited(call: ts.CallExpression): boolean {
  for (let current: ts.Node | undefined = call.parent; current; current = current.parent) {
    if (ts.isAwaitExpression(current)) return true
    if (ts.isStatement(current)) return false
  }
  return false
}

function assertSameTransactionBump(actual: ParsedWriteSite, expected: GovernedWriteSite): void {
  expect(actual.executor, siteKey(expected)).toBe(expected.executor)
  const { statement, block } = directStatementAndBlock(actual.call)
  const start = block.statements.indexOf(statement)
  const laterStatements = block.statements.slice(start + 1)

  for (const later of laterStatements) {
    const bump = callsNamed(later, 'bumpBoardQueryEpoch')[0]
    if (bump) {
      expect(isAwaited(bump), siteKey(expected)).toBe(true)
      expect(bump.arguments[0]?.getText(actual.source), siteKey(expected)).toBe(expected.executor)
      expect(bump.arguments[1]?.getText(actual.source), siteKey(expected)).toBe(expected.tenant)
      return
    }
    if (containsGovernedWrite(later)) break
  }

  throw new Error(`${siteKey(expected)} has no same-block epoch bump after its write`)
}

describe('Board query epoch write coverage', () => {
  it('keeps the canonical bump transaction-only and schema-qualified', () => {
    const source = readFileSync(resolve(sourceRoot, 'services/BoardQueryService.ts'), 'utf8')
    expect(source).toMatch(
      /bumpBoardQueryEpoch\(\s*transaction: Transaction<Database>,\s*tenantId: string/s
    )
    expect(source).toContain('SELECT public.board_query_epoch_bump_v1(${tenantId}::uuid)')
    expect(source).toContain('.execute(transaction)')
  })

  it('pairs every governed Core write with an awaited bump on the same transaction executor', () => {
    const sources = new Map<GovernedWriteSite['file'], ts.SourceFile>(
      (['BoardService.ts', 'BoardMembershipService.ts'] as const).map(
        (file) => [file, parseService(file)] as const
      )
    )
    const actual = [...sources].flatMap(([file, source]) => collectGovernedWrites(source, file))

    expect(actual.map(siteKey).sort()).toEqual(governedWriteSites.map(siteKey).sort())
    for (const expected of governedWriteSites) {
      const matching = actual.filter((site) => siteKey(site) === siteKey(expected))
      expect(matching, siteKey(expected)).toHaveLength(1)
      assertSameTransactionBump(matching[0]!, expected)
    }
  })
})
