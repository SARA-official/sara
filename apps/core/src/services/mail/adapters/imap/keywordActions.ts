import type { ImapFlow } from 'imapflow'
import { requireHumanMailOpen } from '../../../mailHumanOpen'
import { OperationError } from '../../../../utils/errors'

interface Input {
  client: ImapFlow
  locator: { folder: string; uid: number; uidvalidity: string }
  flagged: boolean
  identity: Parameters<typeof requireHumanMailOpen>[0]
  beforeWrite: () => Promise<void>
}

/** UID STORE changes only Flagged under the stored mailbox identity. */
export async function applyImapKeywordAction(input: Input) {
  requireHumanMailOpen(input.identity)
  const { client, locator } = input
  const lock = await client.getMailboxLock(locator.folder, { readOnly: false })
  try {
    if (!client.mailbox || String(client.mailbox.uidValidity) !== locator.uidvalidity)
      throw new OperationError('IMAP UID validity changed.', 'IMAP_IDENTITY_CHANGED', 409)
    const before = await client.fetchOne(locator.uid, { uid: true, flags: true }, { uid: true })
    if (!before || before.uid !== locator.uid || !before.flags) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
    const beforeFlags = [...before.flags].sort()
    const observedBeforeAt = new Date().toISOString()
    const flag = '\\Flagged'
    const noOp = before.flags.has(flag) === input.flagged
    const request = { command: 'UID STORE', operation: input.flagged ? '+FLAGS' : '-FLAGS', flags: [flag] }
    let stored: boolean | null = null
    if (!noOp) {
      await input.beforeWrite()
      requireHumanMailOpen(input.identity)
      stored = input.flagged
        ? await client.messageFlagsAdd(locator.uid, [flag], { uid: true })
        : await client.messageFlagsRemove(locator.uid, [flag], { uid: true })
    }
    const after = await client.fetchOne(locator.uid, { uid: true, flags: true }, { uid: true })
    if (!after || after.uid !== locator.uid || !after.flags || after.flags.has(flag) !== input.flagged)
      throw new Error('MAIL_ACTION_READBACK_MISMATCH')
    const afterFlags = [...after.flags].sort()
    const added = afterFlags.filter(value => !beforeFlags.includes(value))
    const removed = beforeFlags.filter(value => !afterFlags.includes(value))
    return { flags: { flagged: after.flags.has(flag), seen: after.flags.has('\\Seen') }, evidence: {
      provider: 'imap', action: 'set_flag', request, no_op: noOp, store_result: stored,
      before_flags: beforeFlags, after_flags: afterFlags, added_flags: added, removed_flags: removed,
      only_flagged_changed: [...added, ...removed].every(value => value === flag),
      observed_before_at: observedBeforeAt, observed_after_at: new Date().toISOString(),
    } }
  } finally {
    lock.release()
  }
}
