import { requireHumanMailOpen } from '../../../mailHumanOpen'
import type { ImapFlow } from 'imapflow'
import { OperationError } from '../../../../utils/errors'

type Locator = { folder: string; uid: number; uidvalidity: string }
type Input = {
  client: ImapFlow
  locator: Locator
  targetPath: string
  targetFolderRole: string | null
  params: Record<string, unknown>
  identity: Parameters<typeof requireHumanMailOpen>[0]
  beforeWrite: () => Promise<void>
  checkpoint: (patch: { locator?: Locator; params?: Record<string, unknown> }) => Promise<void>
}

const storedFolder = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 && !value.includes('\0') ? value : null

/** Move only the stored UID; retain COPYUID before readback so retries use the new identity. */
export async function applyImapMoveAction(input: Input) {
  requireHumanMailOpen(input.identity)
  const guardedWrite = async () => {
    await input.beforeWrite()
    requireHumanMailOpen(input.identity)
  }
  const { client, locator, checkpoint } = input
  const target = storedFolder(input.targetPath)
  if (!target) throw new OperationError('The stored destination folder is missing.', 'MAIL_ACTION_UNAVAILABLE', 409)
  const folders = await client.list()
  // Only a folder the server still advertises is a destination; a stored name alone is not evidence.
  if (!folders.some(folder => folder.path === target && !folder.flags.has('\\Noselect')))
    throw new OperationError('The stored IMAP destination folder is unavailable.', 'MAIL_ACTION_UNAVAILABLE', 409)
  let params: Record<string, unknown> = { ...input.params, target_folder: target }
  let current = { ...locator }
  let moved = false
  const sourceLock = await client.getMailboxLock(locator.folder, { readOnly: false })
  try {
    if (!client.mailbox || String(client.mailbox.uidValidity) !== locator.uidvalidity)
      throw new OperationError('IMAP UID validity changed.', 'IMAP_IDENTITY_CHANGED', 409)
    const source = await client.fetchOne(locator.uid, { uid: true, flags: true }, { uid: true })
    if (!source) throw new OperationError('The stored IMAP UID is unavailable; a prior move may have completed.',
      'MAIL_ACTION_MOVE_OUTCOME_UNKNOWN', 409)
    if (locator.folder !== target) {
      if (!client.capabilities.has('MOVE') || !client.capabilities.has('UIDPLUS'))
        throw new OperationError('IMAP MOVE and UIDPLUS are required for this action.', 'MAIL_ACTION_UNAVAILABLE', 409)
      if (!storedFolder(params.origin_folder)) params = { ...params, origin_folder: locator.folder }
      await checkpoint({ params })
      await guardedWrite()
      const result = await client.messageMove(locator.uid, target, { uid: true })
      const destinationUid = result && result.uidMap?.get(locator.uid)
      if (!result || !destinationUid || !result.uidValidity)
        throw new OperationError('IMAP move did not return a destination identity.', 'MAIL_ACTION_MOVE_OUTCOME_UNKNOWN', 409)
      current = { folder: result.destination, uid: destinationUid, uidvalidity: String(result.uidValidity) }
      // This must precede all additional provider reads: the source UID no longer exists.
      await checkpoint({ locator: current, params })
      moved = true
    }
  } finally {
    sourceLock.release()
  }
  const targetLock = await client.getMailboxLock(current.folder, { readOnly: true })
  try {
    if (!client.mailbox || String(client.mailbox.uidValidity) !== current.uidvalidity)
      throw new OperationError('IMAP destination UID validity changed.', 'IMAP_IDENTITY_CHANGED', 409)
    const actual = await client.fetchOne(current.uid, { uid: true, flags: true }, { uid: true })
    if (!actual || !actual.flags || actual.uid !== current.uid || current.folder !== target)
      throw new Error('MAIL_ACTION_READBACK_MISMATCH')
    return {
      flags: { seen: actual.flags.has('\\Seen') },
      raw: { folder: current.folder, uid: current.uid, uidvalidity: current.uidvalidity },
      locator: current,
      folderRole: input.targetFolderRole ?? 'other',
      evidence: { provider: 'imap', action: 'move', command: 'UID MOVE', moved,
        target_folder: target, readback_confirmed: true, destination_uid_recorded: moved,
        observed_after_at: new Date().toISOString() },
    }
  } finally {
    targetLock.release()
  }
}
