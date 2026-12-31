import { normalizeMailComposeRecipient } from './settings'

const record = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}

/** Only annotate attachment metadata the admitted reader actually returned. */
export function withMailAttachmentTextStatus(message: Record<string, unknown>) {
  if (!Array.isArray(message.attachments)) return message
  const attachments = message.attachments.map(value => {
    const attachment = record(value)
    if (attachment.has_extracted_text !== false || typeof attachment.filename !== 'string' || !attachment.filename.trim())
      return value
    return { ...attachment, text_note: `Attachment without text: ${attachment.filename}` }
  })
  return { ...message, attachments }
}

/** Summarize evidence already delivered by the canonical email reader in this Chat run. */
export function chatMailStyleSource(reads: readonly unknown[], recipients: readonly string[]) {
  const addresses = new Set(recipients.map(normalizeMailComposeRecipient))
  const samples = new Map<string, { ref: string; subject: string | null }>()
  let instructionOrigin: string | null = null
  for (const raw of reads) {
    let read = record(raw)
    if (typeof raw === 'string') {
      try { read = record(JSON.parse(raw)) }
      catch { continue }
    }
    const writing = record(read.mail_writing_context)
    if (typeof writing.recipient === 'string' && addresses.has(writing.recipient) &&
      typeof writing.instruction_origin === 'string' &&
      (writing.instruction || writing.rules?.length)) instructionOrigin = writing.instruction_origin

    const result = record(read.result)
    if (result.read_adapter_meta?.query_shape !== 'email.message_detail' || !Array.isArray(result.records)) continue
    for (const message of result.records.map(record)) {
      if (typeof message.ref !== 'string' || message.direction !== 'outbound' ||
        !Array.isArray(message.to_addrs) || !Array.isArray(message.segments)) continue
      const exactRecipient = message.to_addrs.some((value: unknown) => {
        const address = typeof value === 'string' ? value : record(value).email
        return typeof address === 'string' && addresses.has(normalizeMailComposeRecipient(address))
      })
      const ownText = message.segments.map(record).some((segment: Record<string, any>) =>
        segment.kind === 'own_text' && segment.author?.role === 'me' &&
        segment.confidence === 'high' && !segment.quoted && typeof segment.text === 'string' && segment.text.trim())
      if (exactRecipient && ownText) samples.set(message.ref, {
        ref: message.ref, subject: typeof message.subject === 'string' ? message.subject : null,
      })
    }
  }
  return {
    kind: samples.size ? 'exact_recipient_sent' : instructionOrigin ? 'instruction' : 'no_observed_style',
    style_samples: samples.size,
    instruction_origin: instructionOrigin,
    samples: [...samples.values()],
  }
}
