export const CHAT_NOTE_RETIREMENT_SCOPE = { label_key: 'sara.chat_note', object_family: 'chat_thread',
  decision_revision: 'sara-chat-note-retirement-v1' } as const

export type ChatNoteTarget = { tenantId: string; actorUserId: string; targetId: string }

export interface ChatNoteHistoricalCorrectionState {
  unitSequence: number
  previousState: 'inactive'
  /** Current empty slots, already locked and matched to this note's withdrawal snapshot. */
  replacementHeads: Array<{
    head_key_hash: string
    head_version: number
    current_unit_id: null
    current_assessment_id: null
    exposure_state: 'inactive'
  }>
}

export { isOwnedChatNoteRetraction, readChatNoteHistoricalCorrectionState } from '../../db/repositories/atomicUnitChatNotePolicy'
