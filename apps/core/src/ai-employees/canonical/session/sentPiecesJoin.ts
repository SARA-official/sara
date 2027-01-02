// The pieces of a turn put together again. This file imports nothing: the reader of stored steps uses it, and that reader
// is part of what the repositories load first.

export const SENT_PIECE_SCHEMA = 'sara.chat-sent-piece.v1'

/** The pieces of one run as the one checkpoint they stand for. A later piece counts from where it begins. */
export function joinSentPieces(pieces: readonly Record<string, any>[]): Record<string, any> | undefined {
  const messages: unknown[] = [], metadata: unknown[] = [], projected = new Map<number, string>()
  let sentTurn: Record<string, any> | undefined, last: Record<string, any> | undefined
  for (const piece of [...pieces].sort((a, b) => a.from - b.from)) {
    // Nothing after a piece that is missing: the turn is read as far as it is whole.
    if (piece.from > messages.length) break
    messages.splice(piece.from, messages.length, ...piece.messages)
    metadata.splice(piece.from, metadata.length, ...piece.message_metadata)
    sentTurn ??= piece.sent_turn
    for (const [index, content] of piece.sent_turn?.projected ?? []) projected.set(index, content)
    last = piece
  }
  return last && { schema: 'sara.chat-sent-transcript.v1', transcript_kind: 'logical_source_checkpoint', source_message_id: last.source_message_id,
    actor_user_id: last.actor_user_id, thread_id: last.thread_id, run_ids: last.run_ids, messages, message_metadata: metadata,
    sent_turn: sentTurn && { ...sentTurn, projected: [...projected] }, chat_signs: last.chat_signs }
}
