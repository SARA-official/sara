import {
  deriveEmailSourceParticipantRef,
  type EmailAuthorship,
  type EmailSourceParticipantRef,
} from '../semantic-memory/sources/EmailSemanticSourceContracts'

export interface EmailSourceParticipantInput {
  readonly from_email_norm: string | null
  readonly to_emails_norm?: unknown
  readonly cc_emails_norm?: unknown
  readonly bcc_emails_norm?: unknown
}

export interface EmailSourceGenerationParticipantIdentity {
  readonly sourceParticipantRef: EmailSourceParticipantRef
  readonly addressNorm: string
}

export function mapEmailSourceParticipants(
  tenantId: string,
  sourceProvider: string,
  message: EmailSourceParticipantInput
) {
  const values: Array<{ role: 'sender' | 'to' | 'cc' | 'bcc'; addressNorm: string }> = []
  if (message.from_email_norm) {
    values.push({ role: 'sender', addressNorm: normalizeEmail(message.from_email_norm) })
  }
  for (const [role, source] of [
    ['to', message.to_emails_norm],
    ['cc', message.cc_emails_norm],
    ['bcc', message.bcc_emails_norm],
  ] as const) {
    for (const address of stringArray(source)) {
      values.push({ role, addressNorm: normalizeEmail(address) })
    }
  }
  return values
    .filter((value) => value.addressNorm.includes('@'))
    .map((value) => ({
      ...value,
      sourceParticipantRef: deriveEmailSourceParticipantRef({
        tenantId,
        sourceProvider,
        externalParticipantKey: value.addressNorm,
      }),
    }))
}

/**
 * Projects role-bearing envelope participants into the exact strict source-generation shape.
 * Sender/recipient placement already carries the role at this boundary, while downstream
 * participant context retains the original role-bearing mapping above.
 */
export function mapEmailSourceGenerationParticipants(
  tenantId: string,
  sourceProvider: string,
  message: EmailSourceParticipantInput
): {
  readonly sender: EmailSourceGenerationParticipantIdentity
  readonly recipients: readonly EmailSourceGenerationParticipantIdentity[]
} | null {
  const participants = mapEmailSourceParticipants(tenantId, sourceProvider, message)
  const sender = participants.find((participant) => participant.role === 'sender')
  const recipients = participants.filter((participant) => participant.role !== 'sender')
  if (!sender || recipients.length === 0) return null
  return {
    sender: toGenerationIdentity(sender),
    recipients: recipients.map(toGenerationIdentity),
  }
}

export function mapEmailAuthorship(
  message: { source_provider: string; from_email_norm: string | null },
  tenantId: string
): EmailAuthorship {
  if (!message.from_email_norm) throw new Error('EMAIL_PREPARED_SOURCE_AUTHOR_MISSING')
  return {
    kind: 'authored',
    sourceActorRef: deriveEmailSourceParticipantRef({
      tenantId,
      sourceProvider: message.source_provider,
      externalParticipantKey: normalizeEmail(message.from_email_norm),
    }),
    attributedParticipantRef: null,
  }
}

export function contentSafeEmailSourceError(error: unknown, fallback: string): string {
  const value = error instanceof Error ? error.message : fallback
  return (
    value
      .toUpperCase()
      .replace(/[^A-Z0-9_]/g, '_')
      .slice(0, 64) || fallback
  )
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

function normalizeEmail(value: string): string {
  return value.trim().toLocaleLowerCase('en-US')
}

function toGenerationIdentity(input: {
  readonly sourceParticipantRef: EmailSourceParticipantRef
  readonly addressNorm: string
}): EmailSourceGenerationParticipantIdentity {
  return {
    sourceParticipantRef: input.sourceParticipantRef,
    addressNorm: input.addressNorm,
  }
}
