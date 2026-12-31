import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Kysely } from 'kysely'
import * as ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import { KnowledgeRecordService } from '../KnowledgeRecordService'
import { createMemoryFirewallAtomicUnitShadowHook } from '../memory/MemoryFirewallAtomicUnitShadowRuntime'
import { AtomicUnitDurableMemoryShadowHook } from './AtomicUnitDurableMemoryProductionRuntime'
import { getAtomicUnitProductionRuntime } from './AtomicUnitProductionRuntime'

const tenantId = '11111111-1111-4111-8111-111111111111'

function fakeDb(control: Record<string, unknown> | null = null, fenceInstalled = control !== null) {
  const chain = (result: Record<string, unknown> | null) => {
    const query = {
      select: vi.fn(),
      selectAll: vi.fn(),
      innerJoin: vi.fn(),
      where: vi.fn(),
      orderBy: vi.fn(),
      forShare: vi.fn(),
      executeTakeFirst: vi.fn(async () => result),
      executeTakeFirstOrThrow: vi.fn(async () => {
        if (!result) throw new Error('No row')
        return result
      }),
    }
    query.select.mockReturnValue(query)
    query.selectAll.mockReturnValue(query)
    query.innerJoin.mockReturnValue(query)
    query.where.mockReturnValue(query)
    query.orderBy.mockReturnValue(query)
    query.forShare.mockReturnValue(query)
    return query
  }
  const controlQuery = chain(control)
  const fenceQuery = chain(fenceInstalled ? { oid: 2 } : null)
  const catalogQuery = chain(fenceInstalled ? { oid: 1 } : null)
  const existingQuery = chain({
    id: 'existing-record',
    source_hash: 'same-source',
    generation_prompt_version: null,
    generation_model_provider: null,
    generation_model_name: null,
    generation_model_version: null,
    metadata_json: {},
  })
  const selectFrom = vi.fn((table: unknown) => {
    if (table === 'pg_catalog.pg_proc as fence_function') return fenceQuery
    if (table === 'pg_catalog.pg_class as relation_record') return catalogQuery
    if (table === 'ai_knowledge_record') return existingQuery
    if (typeof table === 'object' && table !== null) return controlQuery
    throw new Error(`Unexpected table in AU6 composition test: ${table}`)
  })
  const writes: Array<{ operation: string; table: unknown; payload: unknown }> = []
  const writeChain = (operation: string, table: unknown) => {
    // Built like `chain()` above: the self-references are attached after the object exists, so the
    // mock does not reference itself inside its own initializer (TS7022/TS7024).
    const query = {
      set: vi.fn(),
      values: vi.fn(),
      where: vi.fn(),
      execute: vi.fn(async () => []),
    }
    const record = (payload: unknown) => {
      writes.push({ operation, table, payload })
      return query
    }
    query.set.mockImplementation(record)
    query.values.mockImplementation(record)
    query.where.mockReturnValue(query)
    if (operation === 'delete') writes.push({ operation, table, payload: null })
    return query
  }
  const trx = {
    selectFrom,
    updateTable: vi.fn((table: unknown) => writeChain('update', table)),
    insertInto: vi.fn((table: unknown) => writeChain('insert', table)),
    deleteFrom: vi.fn((table: unknown) => writeChain('delete', table)),
  }
  const transactionExecute = vi.fn(async (callback: (transaction: typeof trx) => unknown) =>
    callback(trx)
  )
  const db = {
    selectFrom,
    transaction: vi.fn(() => ({ execute: transactionExecute })),
  }
  return {
    db: db as unknown as Kysely<Database>,
    selectFrom,
    transaction: db.transaction,
    transactionExecute,
    controlQuery,
    writes,
  }
}

function knowledgeInput() {
  return {
    record: {
      tenantId,
      recordType: 'initiative_context',
      generationMode: 'auto' as const,
      primaryEntityType: 'initiative',
      primaryEntityId: 'initiative-1',
    },
    links: [],
    evidence: [],
    sourceHash: 'same-source',
  }
}

/** A legacy generation payload that does not match the existing row, so a record is written. */
function legacyGenerationInput() {
  return {
    record: {
      tenantId,
      recordType: 'initiative_context',
      generationMode: 'auto' as const,
      primaryEntityType: 'initiative',
      primaryEntityId: 'initiative-1',
      title: 'Initiative context',
      summaryShort: 'Legacy generated summary.',
      summaryLong: 'Legacy generated summary, long form.',
      generationModelProvider: 'google',
      generationModelName: 'gemini-flash',
      generationModelVersion: '1',
      generationPromptVersion: 'knowledge-v1',
    },
    links: [],
    evidence: [],
    sourceHash: 'legacy-generation-source',
  }
}

/** `randomUUID` differs per run; everything else in the payload must not. */
function withoutGeneratedIds(
  writes: Array<{ operation: string; table: unknown; payload: unknown }>
) {
  return writes.map((write) => {
    if (!write.payload || typeof write.payload !== 'object') return write
    const { id: _id, ...rest } = write.payload as Record<string, unknown>
    return { ...write, payload: rest }
  })
}

function writerControl(stage: 'legacy_primary' | 'writer_freeze') {
  return {
    object_family: 'initiative',
    capability_id: 'atomic-units.compatibility.initiative',
    capability_version: '1.0.0',
    stage,
    decision_id: '22222222-2222-4222-8222-222222222222',
    decision_revision: '5',
    control_version: 3,
  }
}

describe('Atomic Unit production composition', () => {
  it('counts every direct knowledge writer from source and fences the legacy refresh paths', async () => {
    const coreRoot = existsSync(resolve(process.cwd(), 'src/services/KnowledgeRecordService.ts'))
      ? process.cwd()
      : resolve(process.cwd(), 'apps/core')
    // This checked-in source fixture is deliberately compared with every non-test source match:
    // another call, including one in an existing file, changes the observed list and fails.
    const expected = [
      [
        'src/services/atomic-units/AtomicUnitPersistedCompatibilityWriter.ts',
        'compatibility_projector',
      ],
      ['src/services/KnowledgeGenerationService.ts', 'legacy_generation'],
      ['src/services/memory/MemoryFirewallService.ts', 'legacy_generation'],
    ] as const
    const sourceMatches = (path: string): string[] =>
      readdirSync(resolve(coreRoot, path), { withFileTypes: true }).flatMap((entry) => {
        const entryPath = `${path}/${entry.name}`
        if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceMatches(entryPath)
        if (!entry.isFile() || !/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) return []
        if (/\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) return []
        const text = readFileSync(resolve(coreRoot, entryPath), 'utf8')
        return Array.from(text.matchAll(/\.createOrReplaceCurrent[^\S\r\n]*\(/g), (match) => {
          const before = text.slice(0, match.index)
          const line = before.split('\n').length
          const column = match.index - before.lastIndexOf('\n')
          return `${entryPath}:${line}:${column}:.createOrReplaceCurrent(`
        })
      })
    const observed = sourceMatches('src').map((match) => {
      const [, path, line, column] =
        /^(.+):(\d+):(\d+):\.createOrReplaceCurrent\($/.exec(match) ?? []
      if (!path || !line || !column) throw new Error(`Unexpected writer inventory match: ${match}`)
      const text = readFileSync(resolve(coreRoot, path), 'utf8')
      const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
      let call: ts.CallExpression | undefined
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'createOrReplaceCurrent'
        ) {
          const at = source.getLineAndCharacterOfPosition(node.expression.name.getStart(source) - 1)
          if (at.line + 1 === Number(line) && at.character + 1 === Number(column)) call = node
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
      const argument = call?.arguments[0]
      if (!argument || !ts.isObjectLiteralExpression(argument)) {
        throw new Error(`Writer options are not a direct object literal at ${path}:${line}`)
      }
      const propertyName = (property: ts.ObjectLiteralElementLike): string => {
        if (
          ts.isSpreadAssignment(property) ||
          !property.name ||
          !('text' in property.name) ||
          typeof property.name.text !== 'string'
        ) {
          throw new Error(`Writer options contain an opaque property at ${path}:${line}`)
        }
        return property.name.text
      }
      const writerMembers = argument.properties.filter(
        (property) => propertyName(property) === 'writer'
      )
      if (writerMembers.length > 1) throw new Error(`Duplicate writer role at ${path}:${line}`)
      const writer = writerMembers[0]
      let role: 'legacy_generation' | 'compatibility_projector' = 'legacy_generation'
      if (writer) {
        if (!ts.isPropertyAssignment(writer)) {
          throw new Error(`Writer role is indirect at ${path}:${line}`)
        }
        if (!ts.isObjectLiteralExpression(writer.initializer)) {
          throw new Error(`Writer role is indirect at ${path}:${line}`)
        }
        const kinds = writer.initializer.properties.filter(
          (property) => propertyName(property) === 'writer'
        )
        if (kinds.length !== 1) throw new Error(`Writer role is opaque at ${path}:${line}`)
        const kind = kinds[0]
        if (
          !ts.isPropertyAssignment(kind) ||
          !ts.isStringLiteral(kind.initializer) ||
          kind.initializer.text !== 'compatibility_projector'
        ) {
          throw new Error(`Writer role is unknown at ${path}:${line}`)
        }
        role = kind.initializer.text
      }
      return { path, role }
    })
    expect(observed).toHaveLength(expected.length)
    expect(observed.map(({ path, role }) => [path, role])).toEqual(
      expect.arrayContaining([...expected])
    )

    let allowed = 0
    for (const { role } of observed) {
      const frozen = fakeDb(writerControl('writer_freeze'))
      const input = {
        ...legacyGenerationInput(),
        writer:
          role === 'compatibility_projector'
            ? {
                writer: 'compatibility_projector' as const,
                objectFamily: 'initiative',
                capabilityId: 'atomic-units.compatibility.initiative',
                capabilityVersion: '1.0.0',
                expectedDecisionId: '22222222-2222-4222-8222-222222222222',
                expectedDecisionRevision: '5',
              }
            : undefined,
      }
      const write = new KnowledgeRecordService(frozen.db).createOrReplaceCurrent(input)
      if (role === 'compatibility_projector') {
        await expect(write).resolves.toMatchObject({ id: expect.any(String) })
        expect(frozen.writes.some(({ table }) => table === 'ai_knowledge_record')).toBe(true)
        allowed += 1
      } else {
        await expect(write).rejects.toMatchObject({ code: 'LEGACY_WRITER_FROZEN' })
        expect(frozen.writes).toEqual([])
      }
    }
    expect(allowed).toBe(1)

    // Both operator entry points use the inventoried generation caller. The HTTP default queues
    // the same refreshEntity path; this is source-path proof, not a live route or script smoke.
    const parsed = (path: string) =>
      ts.createSourceFile(
        path,
        readFileSync(resolve(coreRoot, path), 'utf8'),
        ts.ScriptTarget.Latest,
        true
      )
    const methodBody = (path: string, name: string) => {
      const file = parsed(path)
      const methods: ts.MethodDeclaration[] = []
      const visit = (node: ts.Node): void => {
        if (ts.isMethodDeclaration(node) && node.name.getText(file) === name) methods.push(node)
        ts.forEachChild(node, visit)
      }
      visit(file)
      expect(methods).toHaveLength(1)
      return methods[0].body?.getText(file) ?? ''
    }
    const routeFile = parsed('src/routes/knowledge.ts')
    const refreshHandlers: ts.Expression[] = []
    const visitRoute = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'post' &&
        ts.isStringLiteral(node.arguments[0]) &&
        node.arguments[0].text === '/api/knowledge/entity/:entityType/:entityId/refresh' &&
        node.arguments[2]
      )
        refreshHandlers.push(node.arguments[2])
      ts.forEachChild(node, visitRoute)
    }
    visitRoute(routeFile)
    expect(refreshHandlers).toHaveLength(1)
    const route = refreshHandlers[0].getText(routeFile)
    expect(route).toContain('getKnowledgeJobService().enqueueEntityRefresh({')
    expect(route).toContain("source: 'api_refresh'")
    expect(route).toContain('getKnowledgeGenerationService().refreshEntity({')

    const enqueue = methodBody('src/services/KnowledgeJobService.ts', 'enqueueEntityRefresh')
    expect(enqueue).toContain("job_type: 'refresh_entity'")
    expect(enqueue).toContain("'knowledge_refresh'")
    const worker = readFileSync(resolve(coreRoot, 'src/workers/factories/coreWorkers.ts'), 'utf8')
    const refreshCase = worker.split("case 'knowledge_refresh':")[1]?.split('case ')[0] ?? ''
    expect(refreshCase).toContain('getKnowledgeJobService().processJobById(')
    expect(methodBody('src/services/KnowledgeJobService.ts', 'processJobById')).toContain(
      'this.processRefresh(existing.id, job)'
    )
    expect(methodBody('src/services/KnowledgeJobService.ts', 'processRefresh')).toContain(
      'getKnowledgeGenerationService().refreshEntity({'
    )

    const scriptFile = parsed('src/scripts/contact-rollup-refresh-all.ts')
    const mains = scriptFile.statements.filter(
      (statement): statement is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(statement) && statement.name?.text === 'main'
    )
    expect(mains).toHaveLength(1)
    const script = mains[0].body?.getText(scriptFile) ?? ''
    expect(script).toContain('getKnowledgeGenerationService()')
    expect(script).toContain('service.refreshContactKnowledgeVariants({')

    const generation = 'src/services/KnowledgeGenerationService.ts'
    const entity = methodBody(generation, 'refreshEntity')
    expect(entity).toContain('this.refreshContactKnowledgeVariants({')
    expect(entity).toContain('this.refreshFromContext({')
    expect(methodBody(generation, 'refreshContactKnowledgeVariants')).toContain(
      'this.refreshContactKnowledgeVariant({'
    )
    expect(methodBody(generation, 'refreshContactKnowledgeVariant')).toContain(
      'this.refreshFromContext({'
    )
    expect(methodBody(generation, 'refreshFromContext')).toContain(
      'this.recordService.createOrReplaceCurrent({'
    )
  })

  it('exposes AU6 and AU7 production boundaries and preserves each injected DB', async () => {
    const first = fakeDb()
    const second = fakeDb()

    const firstRuntime = getAtomicUnitProductionRuntime(first.db)
    const secondRuntime = getAtomicUnitProductionRuntime(second.db)

    expect(firstRuntime).not.toBe(secondRuntime)
    expect(firstRuntime.projection).toMatchObject({
      projection: { materialize: expect.any(Function) },
      compatibilityWriter: { write: expect.any(Function) },
      writerControl: { assertWriteAllowed: expect.any(Function) },
      knowledgeRecords: { createOrReplaceCurrent: expect.any(Function) },
    })
    expect(firstRuntime.durableMemory).toMatchObject({
      hook: { afterPrimaryPromotion: expect.any(Function) },
      recorder: { record: expect.any(Function) },
    })
    expect(createMemoryFirewallAtomicUnitShadowHook(first.db)).toBeInstanceOf(
      AtomicUnitDurableMemoryShadowHook
    )

    await firstRuntime.projection!.writerControl.assertWriteAllowed({
      tenantId,
      recordType: 'initiative_context',
      primaryEntityType: 'initiative',
      writer: { writer: 'legacy_generation' },
    })
    await secondRuntime.projection!.writerControl.assertWriteAllowed({
      tenantId,
      recordType: 'initiative_context',
      primaryEntityType: 'initiative',
      writer: { writer: 'legacy_generation' },
    })

    expect(first.selectFrom).toHaveBeenCalledOnce()
    expect(second.selectFrom).toHaveBeenCalledOnce()
  })

  it('makes the normal KnowledgeRecord path consult persisted freeze and restore controls', async () => {
    const frozen = fakeDb(writerControl('writer_freeze'))
    const restored = fakeDb(writerControl('legacy_primary'))

    await expect(
      new KnowledgeRecordService(frozen.db).createOrReplaceCurrent(knowledgeInput())
    ).rejects.toMatchObject({ code: 'LEGACY_WRITER_FROZEN' })
    expect(frozen.transactionExecute).toHaveBeenCalledOnce()
    expect(frozen.controlQuery.select).toHaveBeenCalledOnce()

    await expect(
      new KnowledgeRecordService(restored.db).createOrReplaceCurrent(knowledgeInput())
    ).resolves.toMatchObject({ id: 'existing-record' })
    expect(restored.transactionExecute).toHaveBeenCalledOnce()
    expect(restored.controlQuery.select).toHaveBeenCalledOnce()
  })

  it('writes the same legacy payload after a writer_freeze to legacy_primary fallback', async () => {
    // The rollback boundary of C13 is "restore legacy writer and prior current record pointer".
    // The existing proofs assert that the gate opens again; this one asserts that what the legacy
    // writer then persists is byte-equal to what it persisted before the promotion, with the same
    // stub clock, model and prompt version.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-07T10:00:00.000Z'))
    try {
      const beforePromotion = fakeDb(writerControl('legacy_primary'))
      const beforeResult = await new KnowledgeRecordService(
        beforePromotion.db
      ).createOrReplaceCurrent(legacyGenerationInput())

      const promoted = fakeDb(writerControl('writer_freeze'))
      await expect(
        new KnowledgeRecordService(promoted.db).createOrReplaceCurrent(legacyGenerationInput())
      ).rejects.toMatchObject({ code: 'LEGACY_WRITER_FROZEN' })
      expect(promoted.writes).toEqual([])

      const afterFallback = fakeDb(writerControl('legacy_primary'))
      const afterResult = await new KnowledgeRecordService(afterFallback.db).createOrReplaceCurrent(
        legacyGenerationInput()
      )

      expect(withoutGeneratedIds(afterFallback.writes)).toEqual(
        withoutGeneratedIds(beforePromotion.writes)
      )
      expect(afterResult).toEqual(beforeResult)
      expect(
        afterFallback.writes.some(
          (write) => write.operation === 'insert' && write.table === 'ai_knowledge_record'
        )
      ).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails closed when the installed fence has no persisted control row', async () => {
    const missing = fakeDb(null, true)
    const service = new KnowledgeRecordService(missing.db)

    await expect(service.createOrReplaceCurrent(knowledgeInput())).rejects.toMatchObject({
      code: 'WRITER_CONTROL_UNPROVISIONED',
    })

    expect(missing.controlQuery.select).toHaveBeenCalledOnce()
    expect(missing.transactionExecute).toHaveBeenCalledOnce()
  })
})
