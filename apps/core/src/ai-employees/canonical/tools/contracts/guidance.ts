export const CANONICAL_AGENT_DOCUMENT_GUIDANCE = {
  search:
    'If the work asks about files, PDFs, scanned PDFs, OCR, invoices, attachments, document names, document contents, or documents connected to an email/contact/company, use `document_find` first unless an exact asset_id is already known.',
  searchClues:
    'Search by the clue available: filename/title, text/reference number, email_message/thread, contact name/email, company name, entity link, or source provenance.',
  readOrExtract:
    'After `document_find`, use `document_text_read` only when a selected result says `readable_for_ai=true`. If text is missing, empty, weak, or OCR failed, use `document_text_extract` to queue native PDF extraction/OCR and do not claim the document was read until extracted text is available.',
} as const

export const CANONICAL_AGENT_EMAIL_GUIDANCE = {
  messageOnly:
    'Email thread tools are temporarily unavailable. Use message-level email tools only: `email_message_search`, `email_message_lookup_many`, and `email_message_lookup_one`.',
  paging:
    'For broad mailbox searches, request pages instead of one huge result. Use `order_by: "oldest_first"` for first-contact or chronological questions and continue with `next_cursor` when `page_info.has_more=true`.',
} as const

export const CANONICAL_AGENT_EVIDENCE_GUIDANCE = {
  firstUse:
    'If the work asks to prove, verify, reconstruct, or document evidence across synced mail plus attachments, use `evidence_research_start` first. This includes contracts, offers, Auftragsbestätigungen/order confirmations, document transmission, recipient/CC proof, and "who received what" questions.',
  followUp:
    'Treat the evidence dossier as the main verified-facts bundle. If it queues extraction/OCR, report what was queued and wait/rerun before making document-content claims. If it marks visual_review_required, do not claim a signature or signed state from text alone. For first-contact, oldest-message, chronology, timeline, or relationship-history questions, keep the relevant participants/terms and request chronological evidence with intent/order_by oldest-first; chronology is primary after relevance filtering.',
  report:
    'If the user asks to save, export, document, create a PDF, or produce a reusable evidence report after evidence research, use `evidence_report_create`. Prefer source=latest_evidence_research so the report preserves the exact dossier and source links.',
} as const

export const CANONICAL_AGENT_ERROR_RECOVERY_GUIDANCE = {
  toolFailure:
    'If a tool fails, self-correct with another valid tool call or use the source-appropriate human-visible failure path; do not stop silently.',
} as const
