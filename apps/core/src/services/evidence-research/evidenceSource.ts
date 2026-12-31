export interface EvidenceSource {
  title: string
  url?: string
  kind: 'email_message' | 'email_attachment' | 'asset' | 'document_text' | 'report'
  entity_type: string
  entity_id: string
  evidence_ids: string[]
  description?: string
  purpose?: 'source' | 'result'
}

export type EvidenceResearchProgressReporter = (event: { progressKey: string; label: string }) => Promise<void> | void

export function evidenceAssetHref(assetId: string | null | undefined): string | undefined {
  return assetId ? `/dam?asset=${encodeURIComponent(assetId)}` : undefined
}

export function evidenceEmailMessageHref(messageId: string | null | undefined): string | undefined {
  return messageId ? `/emails?message=${encodeURIComponent(messageId)}&timeframe=all` : undefined
}
