// What has left of a running turn, stored before it leaves: a stop can come at any moment, and the next message must find
// what she was sent without waiting for the stopped run. Each request adds only what is new since the one before, so a
// long turn is not written again with every round. The checkpoint at the end of the turn takes the place of the pieces.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { runtimeEventDedupId } from '../runtime/emitRuntimeEvent'
import { SENT_PIECE_SCHEMA } from './sentPiecesJoin'

export const SENT_PIECE_BLOCK = 'chat_sent_piece'

export type SentPiece = {
  thread_id: string
  actor_user_id: string
  source_message_id: string
  run_ids: [string]
  /** Where in the turn's messages this piece begins. */
  from: number
  messages: unknown[]
  message_metadata: unknown[]
  sent_turn?: Record<string, any>
  chat_signs?: unknown
}

/** The request waits for this write. A statement that hangs, on a lock for one, is ended by the database; the turn goes
 * on, and its checkpoint at the end holds everything anyway. Getting a connection has the pool's own limit. */
const WRITE_ENDS_AFTER = '3s'

export async function writeSentPiece(db: Kysely<Database>, scope: { tenantId: string; sessionId: string }, generation: number, piece: SentPiece) {
  const metadata = { schema: SENT_PIECE_SCHEMA, ...piece }
  const row = { id: runtimeEventDedupId('chat-sent-piece', scope.tenantId, piece.run_ids[0], String(piece.from)), tenant_id: scope.tenantId,
    session_id: scope.sessionId, generation, block_type: SENT_PIECE_BLOCK, content: '[Sent part of a chat turn]', metadata, created_at: new Date() }
  await db.transaction().execute(async trx => {
    await sql`SELECT set_config('statement_timeout', ${WRITE_ENDS_AFTER}, true)`.execute(trx)
    await trx.insertInto('agent_session_context_block').values(row)
      .onConflict(conflict => conflict.column('id').doUpdateSet({ metadata })
        .where('agent_session_context_block.tenant_id', '=', scope.tenantId).where('agent_session_context_block.session_id', '=', scope.sessionId))
      .execute()
  })
}

export async function dropSentPieces(db: Kysely<Database>, scope: { tenantId: string; sessionId: string }, runId: string) {
  await db.deleteFrom('agent_session_context_block').where('tenant_id', '=', scope.tenantId).where('session_id', '=', scope.sessionId)
    .where('block_type', '=', SENT_PIECE_BLOCK).where(sql<boolean>`metadata->'run_ids' ? ${runId}`).execute()
}
