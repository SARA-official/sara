// Stores what stands beside a contact's identity, through the services of the contact page, one step after the other.
import { contactChannelService } from '../../services/contacts/channels/service'
import { contactChannelWriter, type ChannelWriteContext } from '../../services/contacts/channels/writer'
import { normalizeChannel } from '../../services/contacts/channels/normalize'
import { ContactBusinessRelationshipService } from '../../services/contacts/relations/ContactBusinessRelationshipService'
import type { ContactRelationPrincipalContext } from '../../services/contacts/relations/ContactRelationWriteService'
import { contactService } from '../../services/ContactService'
import { OperationError } from '../../utils/errors'
import type { ContactAddressEntry, EmailEntry, PhoneEntry, WebEntry } from '../entries'
import type { ContactProfileChange } from './fields'

const flat = (value: string | null | undefined) => (value ?? '').toLowerCase().replace(/[\s,]+/g, ' ').trim()

interface Stored { id: string; value_raw: string; label: string | null; valid_to?: unknown; line_1?: string | null }

/** The one current entry `existing` names, by its value first and by its label or street after that. */
function one(rows: readonly Stored[], existing: string, kind: string, same: (row: Stored) => boolean): Stored {
  for (const test of [same, (row: Stored) => flat(row.label) === flat(existing) || flat(row.line_1) === flat(existing),
    (row: Stored) => flat(row.value_raw).includes(flat(existing))]) {
    const found = rows.filter(test)
    if (found.length === 1) return found[0]!
    if (found.length) break
  }
  throw new OperationError(`existing "${existing}" does not name exactly one current ${kind} of this contact. ` +
    (rows.length ? `Send one of these as existing: ${rows.map(row => `"${row.value_raw.replace(/\n/g, ', ')}"`).join('; ')}.` : `It has no ${kind}; send the entry without existing to add it.`),
  'CONTACT_ENTRY_NOT_FOUND', 404)
}

export interface ContactProfileResult { stored: string[] }

/** `stored` grows with every step that is done, so that a failure can name what was saved before it. */
export async function writeContactProfile(writer: ContactRelationPrincipalContext, ctx: ChannelWriteContext, contactId: string,
  change: ContactProfileChange, observedVersion: number | undefined, result: ContactProfileResult): Promise<void> {
  let observed = observedVersion
  /** The contact as it is now. The first step also refuses it when it is no longer the one that was read. */
  const current = async () => {
    const read = await contactChannelService.read(writer.tenantId, contactId, writer.principalId)
    if (typeof read.record_version !== 'number') throw new OperationError('The contact version is unavailable.', 'VERSION_CONFLICT', 409)
    if (observed !== undefined && read.record_version !== observed) throw new OperationError('The contact was changed since it was read.', 'VERSION_CONFLICT', 409)
    observed = undefined
    return read as typeof read & { record_version: number }
  }

  const channels = async (name: string, type: 'email' | 'phone' | 'url', entries: readonly (EmailEntry | PhoneEntry | WebEntry)[] = []) => {
    for (const entry of entries) {
      const read = await current()
      const rows = read.channels.filter(channel => channel.type === type && channel.valid_to === null) as unknown as Stored[]
      const value = (entry as EmailEntry).address ?? (entry as PhoneEntry).number ?? (entry as WebEntry).url
      const norm = (text: string) => normalizeChannel(type, text)
      const named = entry.existing ? one(rows, entry.existing, type === 'url' ? 'web address' : type, row => norm(row.value_raw) === norm(entry.existing!))
        : rows.find(row => norm(row.value_raw) === norm(value!))
      const { label, primary, verified } = entry
      if (named && entry.remove) await contactChannelWriter.endChannel(ctx, contactId, named.id, read.record_version)
      else if (named && (!value || norm(value) === norm(named.value_raw))) {
        if (label === undefined && verified === undefined && !primary) { result.stored.push(name); continue }
        await contactChannelWriter.updateChannel(ctx, contactId, named.id, { label, verified, ...(primary ? { primary: true as const } : {}), expected_version: read.record_version })
      } else {
        // The page cannot rewrite a value either: the old one is ended and the new one takes its place.
        const old = named as (Stored & { primary?: boolean; verified?: boolean | null }) | undefined
        const version = old ? (await contactChannelWriter.endChannel(ctx, contactId, old.id, read.record_version)).record_version : read.record_version
        await contactChannelWriter.addChannel(ctx, contactId, { type, value_raw: value!, label: label === undefined ? old?.label : label,
          primary: primary ?? (old ? old.primary : undefined), verified: verified === undefined ? old?.verified : verified, expected_version: version })
      }
      result.stored.push(name)
    }
  }
  await channels('emails', 'email', change.emails)
  await channels('phones', 'phone', change.phones)
  await channels('websites', 'url', change.websites)

  for (const entry of change.address_changes ?? [] as ContactAddressEntry[]) {
    const read = await current()
    const rows = read.postal_addresses.filter(address => address.valid_to === null) as unknown as Stored[]
    const { existing, remove, primary, ...parts } = entry
    const named = one(rows, existing!, 'address', row => flat(row.value_raw) === flat(existing))
    if (remove) await contactChannelWriter.endAddress(ctx, contactId, named.id, read.record_version)
    else await contactChannelWriter.updateAddress(ctx, contactId, named.id, { ...parts, ...(primary ? { primary: true as const } : {}), expected_version: read.record_version })
    result.stored.push('postal_addresses')
  }

  if (change.business_relationship !== undefined) {
    const read = await current()
    await new ContactBusinessRelationshipService().store(writer.tenantId, contactId,
      { business_relationship: change.business_relationship, expected_version: read.record_version }, writer.actorContext)
    result.stored.push('business_relationship')
  }
  if (change.is_active !== undefined) {
    await current()
    await contactService.setActive(contactId, writer.tenantId, change.is_active, writer.actorContext)
    result.stored.push('is_active')
  }
}
