import type { ImapFlow } from 'imapflow'
import { requireHumanMailOpen } from '../../../mailHumanOpen'
import { OperationError } from '../../../../utils/errors'

interface Input {
  client: ImapFlow
  locator: { folder: string; uid: number; uidvalidity: string }
  label: string
  add: boolean
  identity: Parameters<typeof requireHumanMailOpen>[0]
  beforeWrite: () => Promise<void>
}

/** IMAP keywords are only writable when the mailbox advertises PERMANENTFLAGS \\*. */
export async function applyImapLabelAction(input: Input) {
  requireHumanMailOpen(input.identity)
  if (!/^[^\x00-\x20(){%*"\\\]]{1,128}$/.test(input.label))
    throw new OperationError('The stored keyword is not a valid IMAP keyword.', 'MAIL_ACTION_PARAMS_INVALID', 409)
  const { client, locator, label } = input
  const lock = await client.getMailboxLock(locator.folder, { readOnly: false })
  try {
    if (!client.mailbox || String(client.mailbox.uidValidity) !== locator.uidvalidity)
      throw new OperationError('IMAP UID validity changed.', 'IMAP_IDENTITY_CHANGED', 409)
    const permanent = client.mailbox.permanentFlags ? new Set(client.mailbox.permanentFlags) : new Set<string>()
    if (input.add && !permanent.has('\\*'))
      throw new OperationError('This mailbox does not advertise PERMANENTFLAGS \\*.', 'IMAP_KEYWORDS_UNAVAILABLE', 409)
    const before = await client.fetchOne(locator.uid, { uid: true, flags: true }, { uid: true })
    if (!before || before.uid !== locator.uid || !before.flags) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
    const beforeFlags = [...before.flags].sort()
    const noOp = before.flags.has(label) === input.add
    let stored: boolean | null = null
    if (!noOp) {
      await input.beforeWrite()
      requireHumanMailOpen(input.identity)
      stored = input.add
        ? await client.messageFlagsAdd(locator.uid, [label], { uid: true })
        : await client.messageFlagsRemove(locator.uid, [label], { uid: true })
    }
    const after = await client.fetchOne(locator.uid, { uid: true, flags: true }, { uid: true })
    if (!after || after.uid !== locator.uid || !after.flags || after.flags.has(label) !== input.add)
      throw new Error('MAIL_ACTION_READBACK_MISMATCH')
    const afterFlags = [...after.flags].sort()
    return { flags: { seen: after.flags.has('\\Seen'), flagged: after.flags.has('\\Flagged') }, evidence: {
      provider: 'imap', action: input.add ? 'label_add' : 'label_remove', label,
      command: 'UID STORE', no_op: noOp, store_result: stored,
      permanent_flags: [...permanent], before_flags: beforeFlags, after_flags: afterFlags,
      added_flags: afterFlags.filter(value => !beforeFlags.includes(value)),
      removed_flags: beforeFlags.filter(value => !afterFlags.includes(value)),
      observed_after_at: new Date().toISOString(),
    } }
  } finally {
    lock.release()
  }
}
