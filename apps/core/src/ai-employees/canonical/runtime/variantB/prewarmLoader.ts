import type { Kysely } from 'kysely'
import type { Database } from '../../../../config/database'
import { buildChatMemoryContextBlock, loadChatMemoryContextData } from '../../sources/chat/chatMemoryContextBlock'
import type { VariantBSnapshot, VariantBSnapshotObject } from './onDemandRead'
import { createHash } from 'node:crypto'

export interface VariantBPrewarmLoadInput {
  tenantId: string
  userId: string
  threadId: string
  sessionId: string
  turnId: string
  messageId: string
  question?: string
}

function storeForPart(part: string): string {
  if (part === 'rules') return 'rule'
  if (part === 'agreements') return 'agreement'
  if (part === 'dev_knowledge') return 'development'
  if (part === 'preferences' || part === 'priorities') return 'knowledge'
  return 'knowledge'
}

/**
 * Prewarms the existing canonical chat-memory read path. The result is a frozen Variant B
 * snapshot with admitted-only objects, revision and digest; nothing is injected into the prompt.
 * The read itself keeps every canonical barrier (RLS/tenant, S83, NoAI, visibility, source,
 * deleted, trash, role) because it is the same `loadChatMemoryContextData` path used today.
 */
export async function loadVariantBPrewarmSnapshot(
  db: Kysely<Database>,
  input: VariantBPrewarmLoadInput,
): Promise<VariantBSnapshot> {
  const target = {
    tenantId: input.tenantId,
    userId: input.userId,
    threadId: input.threadId,
    sessionId: input.sessionId,
    turnId: input.turnId,
  }
  const loaded = await loadChatMemoryContextData(db, target, {
    message: input.question,
    questionPackage: false,
  })
  if (loaded.targetReadable !== true) {
    throw Object.assign(new Error('Variant B prewarm target is not readable for this principal.'), {
      code: 'VARIANT_B_PREWARM_TARGET_UNAVAILABLE',
    })
  }
  if (loaded.rules.status !== 'fulfilled') {
    throw Object.assign(new Error('Variant B prewarm memory read failed.'), {
      code: 'VARIANT_B_PREWARM_MEMORY_UNAVAILABLE',
    })
  }
  const built = buildChatMemoryContextBlock(loaded, {
    source: {
      tenant_id: input.tenantId,
      actor_user_id: input.userId,
      thread_id: input.threadId,
      turn_id: input.turnId,
      source_message_id: input.messageId,
    },
  })
  const items = ((built.compactMemory.items ?? []) as Array<{
    ref: string
    part: string
    line?: string
    convention?: { value?: unknown; label?: unknown } & Record<string, unknown>
    version: string
  }>)
  const observedAt = new Date().toISOString()
  const raw = items
    .map(item => {
      const body = item.line ?? (item.convention ? String(item.convention.value ?? JSON.stringify(item.convention)) : '')
      if (!body) return null
      const store = storeForPart(item.part)
      return {
        ref: item.ref,
        store,
        title: item.part,
        body,
        version: item.version,
      }
    })
    .filter((item): item is { ref: string; store: string; title: string; body: string; version: string } => item !== null)
  const digest = createHash('sha256').update(JSON.stringify(raw)).digest('hex')
  const revision = `rev-b:${digest.slice(0, 16)}`
  // Do not synthesise visibility/NoAI/S83/source/deleted/trash flags here. The canonical memory
  // read already enforced every barrier; the snapshot records that exact read scope as its
  // admission proof and the on-demand contract fails closed without it.
  const objects: VariantBSnapshotObject[] = raw.map(item => ({
    ref: item.ref,
    store: item.store,
    tenantId: input.tenantId,
    revision,
    title: item.title,
    body: item.body,
    provenance: {
      sourceType: item.store,
      sourceRef: item.ref,
      observedAt,
      revision,
    },
  }))
  return {
    state: 'ready',
    revision,
    digest,
    objects,
    admission: {
      reader: 'canonical_chat_memory_read',
      readerInput: {
        tenantId: input.tenantId,
        userId: input.userId,
        threadId: input.threadId,
        turnId: input.turnId,
        sessionId: input.sessionId,
      },
      barriers: ['rls_tenant', 's83', 'noai', 'visibility', 'source', 'deleted', 'trash', 'role'],
      revision,
    },
    observedAt,
  }
}
