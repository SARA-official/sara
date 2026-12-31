// Review of lane F (cdd82a40ec): failure and stop paths of the question's source registration, and the
// visibility mode after a relation read. Isolated database, rights of sara_app, no model.
import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import '../../routes/chat/messages'
import { closeDatabase, getDatabase } from '../../config/database'
import { withPointParents } from '../../db/repositories/knowledgeRead'
import { registerCanonicalChatMessageSource } from '../../services/chat/ChatAtomicUnitSourceRegistrationService'
import { createSemanticUnitRelationView, SemanticUnitRelationView } from '../../services/atomic-units/SemanticUnitRelationView'
import { chatTurnLifecycleService } from '../../services/chat/ChatTurnLifecycleService'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { ensurePreparedRetrievalArrival } from '../../services/prepared-work/PreparedRetrievalPipelineService'
import { admin, insert, newTenant, type Tenant } from './work-fixture'

let t: Tenant
const as = <T>(run: () => Promise<T>) => runWithDatabaseTenantContext(
  { tenantId: t.tenantId, userId: t.userId, tenantRole: 'admin', isPlatformAdmin: false }, run)

async function question(options: { visibility?: 'tenant'; category?: string; owner_user_id?: string } = {}) {
  const thread = await insert('chat_threads', { tenant_id: t.tenantId, owner_user_id: t.userId, assigned_agent_id: t.agents.sara, visibility: 'private', title: 'TEST review', ...options })
  const message = await insert('chat_messages', { id: randomUUID(), thread_id: thread.id, role: 'user', content: 'Wann ist die Lieferung an den Kunden faellig?' })
  const turn = await as(() => chatTurnLifecycleService.createOrGet({ tenantId: t.tenantId, threadId: thread.id, userMessageId: message.id,
    requestedByUserId: t.userId, agentId: t.agents.sara, agentLoopVersion: 'canonical', agentSessionId: null }))
  return { thread, message, turn }
}
async function registered(messageId: string) {
  const { rows } = await admin.query(`SELECT count(*)::int AS n FROM object_ref WHERE tenant_id=$1 AND object_type='chat_message' AND object_id=$2`, [t.tenantId, messageId])
  return rows[0].n as number
}

beforeAll(async () => { t = await newTenant('TEST review f') }, 120_000)
afterAll(async () => { await closeDatabase(); await admin.end() })

describe('question registered as a source when the accept registration was lost', () => {
  it('control: this fixture can register a question', async () => {
    const q = await question()
    const result = await as(() => ensurePreparedRetrievalArrival({ tenantId: t.tenantId, userId: t.userId, objectType: 'chat_message', objectId: q.message.id }))
    process.stdout.write(`\nREVIEW control ${JSON.stringify(result)}\n`)
    expect(await registered(q.message.id)).toBe(1)
  })
  it('failure with a failure notice', async () => {
    const q = await question()
    const result = await as(() => chatTurnLifecycleService.finalizeFailure({ tenantId: t.tenantId, threadId: q.thread.id, turnId: q.turn.id,
      reason: 'worker_failed', message: 'The run failed.' }))
    process.stdout.write(`\nREVIEW failure ${result?.kind} ${result?.message?.semantic_type}\n`)
    expect(result?.kind).toBe('created')
    expect(result?.message?.semantic_type).toBe('error_notice')
    expect(await registered(result!.message!.id)).toBe(0)
    expect(await registered(q.message.id)).toBe(1)
    expect(await sources(q.message.id)).toMatchObject([{ jobs: 1 }])
  })
  it('stop before a run exists', async () => {
    const q = await question()
    const result = await as(() => chatTurnLifecycleService.cancelThread({ tenantId: t.tenantId, threadId: q.thread.id }))
    expect(result.cancelledTurnIds).toEqual([q.turn.id])
    expect(await registered(q.message.id)).toBe(1)
    expect(await sources(q.message.id)).toMatchObject([{ jobs: 1 }])
  })
})

describe('visibility mode after reads of one transaction', () => {
  it('is restored after a relation read', async () => {
    const modes = await as(() => getDatabase().transaction().execute(async trx => {
      const mode = async () => (await sql<{ mode: string | null }>`SELECT current_setting('app.atomic_unit_visibility_mode', true) AS mode`.execute(trx)).rows[0]!.mode ?? ''
      const before = await mode()
      await createSemanticUnitRelationView(trx).relations({ tenantId: t.tenantId, unitIds: [randomUUID()] })
      return { before, after: await mode() }
    }))
    process.stdout.write(`\nREVIEW mode ${JSON.stringify(modes)}\n`)
    expect(modes.after).toBe(modes.before)
  })
})

async function sources(messageId: string) {
  const { rows } = await admin.query(`
    SELECT ref.id, ref.xmin::text AS written, ref.visibility_scope, ref.owner_user_id,
      (SELECT count(*)::int FROM prepared_job job WHERE job.tenant_id = ref.tenant_id
        AND job.object_ref_id = ref.id AND job.lane = 'prepared.chunk') AS jobs
    FROM object_ref ref WHERE ref.tenant_id = $1 AND ref.object_type = 'chat_message' AND ref.object_id = $2`,
    [t.tenantId, messageId])
  return rows
}

describe('terminal question registration and source protection', () => {
  const stop = (q: Awaited<ReturnType<typeof question>>) =>
    as(() => chatTurnLifecycleService.cancelThread({ tenantId: t.tenantId, threadId: q.thread.id }))
  const accept = (q: Awaited<ReturnType<typeof question>>) =>
    as(() => ensurePreparedRetrievalArrival({ tenantId: t.tenantId, userId: t.userId,
      objectType: 'chat_message', objectId: q.message.id }))

  it('keeps the original question reference and one job if accept already finished', async () => {
    const q = await question()
    await accept(q)
    const before = await sources(q.message.id)
    expect(before).toMatchObject([{ jobs: 1 }])
    await stop(q)
    expect(await sources(q.message.id)).toEqual(before)
  })

  it('finishes an interrupted arrival with only the source committed', async () => {
    const q = await question()
    await as(() => registerCanonicalChatMessageSource(getDatabase(), {
      tenantId: t.tenantId, userId: t.userId, messageId: q.message.id }))
    const before = await sources(q.message.id)
    expect(before).toMatchObject([{ jobs: 0 }])
    await stop(q)
    expect(await sources(q.message.id)).toMatchObject([{ id: before[0].id, jobs: 1 }])
  })

  it('keeps one source and one job when accept overlaps stop', async () => {
    const q = await question()
    await Promise.all([accept(q), stop(q)])
    expect(await sources(q.message.id)).toMatchObject([{ jobs: 1 }])
  })

  it('registers a shared question after failure with the actual thread owner', async () => {
    const q = await question({ visibility: 'tenant', owner_user_id: t.member.userId })
    await as(() => chatTurnLifecycleService.finalizeFailure({ tenantId: t.tenantId, threadId: q.thread.id,
      turnId: q.turn.id, reason: 'worker_failed', message: 'The run failed.' }))
    expect(await sources(q.message.id)).toMatchObject([{ visibility_scope: 'tenant', owner_user_id: t.member.userId, jobs: 1 }])
  })

  it('retains the categorized reference without enabling ordinary background chunking', async () => {
    const q = await question({ category: 'dev_control' })
    await stop(q)
    expect(await sources(q.message.id)).toMatchObject([{ visibility_scope: 'scope', owner_user_id: t.userId, jobs: 0 }])
    const accepted = await question({ category: 'dev_control' })
    await accept(accepted)
    const before = await sources(accepted.message.id)
    expect(before).toMatchObject([{ visibility_scope: 'scope', jobs: 0 }])
    await stop(accepted)
    expect(await sources(accepted.message.id)).toEqual(before)
  })

  it('does not register another member’s private question, a disabled shared message or a deleted message', async () => {
    const other = await question({ owner_user_id: t.member.userId })
    const disabled = await question({ visibility: 'tenant' })
    const deleted = await question({ category: 'dev_control' })
    await admin.query('UPDATE chat_messages SET ai_context_enabled = false WHERE id = $1', [disabled.message.id])
    await admin.query('UPDATE chat_messages SET deleted_at = now() WHERE id = $1', [deleted.message.id])
    for (const q of [other, disabled, deleted]) {
      expect((await stop(q)).cancelledTurnIds).toEqual([q.turn.id])
      expect(await sources(q.message.id)).toEqual([])
    }
  })
})

it('restores bulk after a rejected parent read and lets the queued relation read finish', () =>
  as(() => getDatabase().transaction().execute(async trx => {
    await sql`SELECT set_config('app.atomic_unit_visibility_mode', 'bulk', true)`.execute(trx)
    const failure = new Error('interrupted link read')
    const rejected = withPointParents(trx, async () => { throw failure })
    const relations = createSemanticUnitRelationView(trx).relations({ tenantId: t.tenantId, unitIds: [randomUUID()] })
    await expect(rejected).rejects.toBe(failure)
    expect((await relations).coverage.state).toBe('complete')
    const { rows } = await sql<{ mode: string }>`SELECT current_setting('app.atomic_unit_visibility_mode') AS mode`.execute(trx)
    expect(rows[0]!.mode).toBe('bulk')
  })))

it('waits for the link reader to restore the mode if another relation fails first', () =>
  as(() => getDatabase().transaction().execute(async trx => {
    await sql`SELECT set_config('app.atomic_unit_visibility_mode', 'bulk', true)`.execute(trx)
    let finished = false
    const view = new SemanticUnitRelationView({
      async readTransitions() { throw new Error('interrupted transition read') },
      async readDerivationSources() { return [] },
      async readEvidence() { return [] },
      async readInferredCandidates() { return [] },
      async readObjectLinks() {
        await withPointParents(trx, async () => [])
        finished = true
        return []
      },
    })
    expect((await view.relations({ tenantId: t.tenantId, unitIds: [randomUUID()] })).coverage.state).toBe('unknown')
    expect(finished).toBe(true)
    const { rows } = await sql<{ mode: string }>`SELECT current_setting('app.atomic_unit_visibility_mode') AS mode`.execute(trx)
    expect(rows[0]!.mode).toBe('bulk')
  })))
