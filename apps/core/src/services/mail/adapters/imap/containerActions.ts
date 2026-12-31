import { requireHumanMailOpen } from '../../../mailHumanOpen'
import type { ImapFlow } from 'imapflow'
import { OperationError } from '../../../../utils/errors'

type Locator = { folder: string; uid: number; uidvalidity: string }
type ContainerAction = 'archive' | 'trash' | 'restore'
type Input = {
  client: ImapFlow
  action: ContainerAction
  locator: Locator
  params: Record<string, unknown>
  identity: Parameters<typeof requireHumanMailOpen>[0]
  beforeWrite: () => Promise<void>
  checkpoint: (patch: { locator?: Locator; params?: Record<string, unknown> }) => Promise<void>
}

const storedFolder = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 && !value.includes('\0') ? value : null
const sameFolder = (left: string, right: string): boolean =>
  left === right || (left.toUpperCase() === 'INBOX' && right.toUpperCase() === 'INBOX')

/** Move only the stored UID; retain COPYUID before readback so retries use the new identity. */
export async function applyImapContainerAction(input: Input) {
  requireHumanMailOpen(input.identity)
  const guardedWrite = async () => {
    await input.beforeWrite()
    requireHumanMailOpen(input.identity)
  }
  const { client, action, locator, checkpoint } = input
  const folders = await client.list()
  const specialUse = action === 'archive' ? '\\Archive' : '\\Trash'
  // ImapFlow also guesses specialUse from names; only a server-advertised flag is authority.
  const specialTarget = action === 'restore' ? null : folders.find(folder =>
    folder.flags.has(specialUse) && !folder.flags.has('\\Noselect'))
  const target = action === 'restore' ? storedFolder(input.params.origin_folder) ?? 'INBOX' : specialTarget?.path
  if (!target) throw new OperationError('The required IMAP special-use folder is unavailable.', 'MAIL_ACTION_UNAVAILABLE', 409)
  const folderRole = action === 'restore'
    ? (typeof input.params.origin_folder_role === 'string' ? input.params.origin_folder_role : 'inbox')
    : action === 'archive' ? 'archive' : 'trash'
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
    if (!sameFolder(locator.folder, target)) {
      // Avoid ImapFlow's COPY + EXPUNGE fallback and require an exact destination identity.
      if (!client.capabilities.has('MOVE') || !client.capabilities.has('UIDPLUS'))
        throw new OperationError('IMAP MOVE and UIDPLUS are required for this action.', 'MAIL_ACTION_UNAVAILABLE', 409)
      if (action !== 'restore' && !storedFolder(params.origin_folder)) {
        params = { ...params, origin_folder: locator.folder }
      }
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
    if (!actual || !actual.flags || actual.uid !== current.uid || !sameFolder(current.folder, target))
      throw new Error('MAIL_ACTION_READBACK_MISMATCH')
    return {
      flags: { seen: actual.flags.has('\\Seen') },
      raw: { folder: current.folder, uid: current.uid, uidvalidity: current.uidvalidity },
      locator: current,
      folderRole,
      evidence: { provider: 'imap', command: 'UID MOVE', moved, readback_confirmed: true,
        destination_uid_recorded: moved, observed_after_at: new Date().toISOString() },
    }
  } finally {
    targetLock.release()
  }
}
