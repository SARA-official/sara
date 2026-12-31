import type {
  AtomicUnitObjectLinkInput,
  AtomicUnitObjectLinkRole,
} from '../atomic-units/AtomicUnitObjectLinkStore'
import { normalizeWikiAddress } from '../semantic-memory/wiki/ObjectWikiAboutSubject'

/** Canonical, tenant-scoped source identities; the caller resolves refs, never the model. */
export interface EmailAtomicUnitLinkEvidence {
  readonly threadObjectRefId?: string | null
  readonly emailObjectRefId?: string | null
  readonly attachmentObjectRefId?: string | null
  readonly senderAddressNorm?: string | null
  /** Set only for a sent mail whose canonical account belongs to this user. */
  readonly senderUserObjectRefId?: string | null
}

export interface EmailAtomicUnitLinkParticipant {
  readonly addressNorm: string
  readonly canonicalContactObjectRefIds: readonly string[]
}

export interface EmailAtomicUnitLinkSubject {
  readonly objectRefId?: string | null
  readonly objectType?: 'contact' | 'user'
  readonly addressNorm?: string | null
  /** Kept as input so callers need not turn a recorded name into an identity. */
  readonly name?: string | null
}

export interface EmailAtomicUnitLinkPlanInput {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly unitId: string
  readonly evidence: readonly EmailAtomicUnitLinkEvidence[]
  readonly participants: readonly EmailAtomicUnitLinkParticipant[]
  readonly subject?: EmailAtomicUnitLinkSubject | null
  /** Existing contact-to-company assignments only; no address-domain inference. */
  readonly contactCompanies?: readonly {
    readonly contactObjectRefId: string
    readonly companyObjectRefId: string
  }[]
}

/** Plan append-only links from existing identities, with no reads, writes or name resolution. */
export function planEmailAtomicUnitLinks(
  input: EmailAtomicUnitLinkPlanInput
): AtomicUnitObjectLinkInput[] {
  const rows: AtomicUnitObjectLinkInput[] = []
  const seen = new Set<string>()
  const linkedContacts = new Set<string>()
  const contactsByAddress = new Map<string, Set<string>>()
  for (const participant of input.participants) {
    const address = normalizeWikiAddress(participant.addressNorm)
    if (!address) continue
    const refs = contactsByAddress.get(address) ?? new Set<string>()
    for (const ref of participant.canonicalContactObjectRefIds) if (ref) refs.add(ref)
    contactsByAddress.set(address, refs)
  }
  const add = (
    role: AtomicUnitObjectLinkRole,
    objectRefId?: string | null,
    address?: string | null
  ) => {
    if (!objectRefId && !address) return
    const key = `${role}:${objectRefId ? `ref:${objectRefId}` : `address:${address}`}`
    if (seen.has(key)) return
    seen.add(key)
    rows.push({
      tenantId: input.tenantId,
      workspaceKey: input.workspaceKey,
      unitId: input.unitId,
      role,
      ...(objectRefId ? { objectRefId } : { participantEmailNorm: address! }),
    })
  }
  const addAddress = (role: 'author' | 'about', value?: string | null) => {
    const address = normalizeWikiAddress(value)
    if (!address) return
    const refs = contactsByAddress.get(address)
    if (refs?.size === 1) {
      const ref = [...refs][0]!
      add(role, ref)
      linkedContacts.add(ref)
    } else {
      add(role, null, address)
    }
  }

  for (const evidence of input.evidence) {
    add('thread', evidence.threadObjectRefId)
    add('email', evidence.emailObjectRefId)
    add('attachment', evidence.attachmentObjectRefId)
    if (evidence.senderUserObjectRefId) add('author', evidence.senderUserObjectRefId)
    else addAddress('author', evidence.senderAddressNorm)
  }
  const subject = input.subject
  if (subject?.objectRefId && (subject.objectType === 'contact' || subject.objectType === 'user')) {
    add('about', subject.objectRefId)
    if (subject.objectType === 'contact') linkedContacts.add(subject.objectRefId)
  } else {
    addAddress('about', subject?.addressNorm)
  }
  for (const association of input.contactCompanies ?? []) {
    if (linkedContacts.has(association.contactObjectRefId))
      add('company', association.companyObjectRefId)
  }
  return rows
}
