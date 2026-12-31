import type { ContactsChannelErrorCode } from '@sara/contracts/src/contacts/channels'

/**
 * The one failure shape of every channel and postal-address write:
 * `{ error: { code, message, contact_id?, channel_id?, reason? } }` with the codes of
 * `ContactsChannelErrorCodeSchema`. It lives apart from the writer so a route (or a test) can
 * answer with it without loading the writer's world.
 */
export const CHANNEL_ERROR_STATUS: Record<ContactsChannelErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  invalid_request: 400,
  invalid_value: 400,
  not_found: 404,
  channel_not_found: 404,
  CONTACT_IN_TRASH: 409,
  ADDRESS_SUPPRESSED: 409,
  contact_merged: 409,
  already_linked: 409,
  channel_ended: 409,
  stale: 409,
  undo_not_allowed: 409,
}

export type UndoRefusal = 'not_hand_added' | 'shared_value' | 'schema_pending'

export class ChannelWriteError extends Error {
  constructor(
    readonly code: ContactsChannelErrorCode,
    message: string,
    readonly extra: { contact_id?: string; channel_id?: string; reason?: UndoRefusal } = {}
  ) {
    super(message)
    this.name = 'ChannelWriteError'
  }

  get status(): number {
    return CHANNEL_ERROR_STATUS[this.code]
  }

  body() {
    return { error: { code: this.code, message: this.message, ...this.extra } }
  }
}
