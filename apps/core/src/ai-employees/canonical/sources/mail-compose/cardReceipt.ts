import { mailComposePreviewSchema } from './settings'

/** Only durable tool receipts attach cards; model prose never creates a draft identity. */
export function readMailComposeCardReceipt(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const receipt = value as Record<string, unknown>
  const preview = receipt.state === 'preview' && receipt.saved === false && receipt.sent === false
  const saved = ['created', 'replayed', 'updated'].includes(String(receipt.state)) &&
    receipt.saved === true && receipt.sent === false && typeof receipt.draft_id === 'string'
  if (!preview && !saved || receipt.error_code) return null
  const card = mailComposePreviewSchema.safeParse(receipt.mail_compose)
  // Older/large saved receipts without a card still identify their saved draft truthfully.
  if (saved && receipt.mail_compose === undefined) return null
  if (!card.success || saved && (card.data.draft_id !== receipt.draft_id ||
      card.data.draft_version === undefined)) throw new Error('MAIL_COMPOSE_PREVIEW_RECEIPT_INVALID')
  return card.data
}
