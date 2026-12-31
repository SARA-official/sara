import { z } from 'zod'

export const ContactMailFieldSchema = z.enum([
  'formality', 'phone', 'role', 'company', 'address',
])
export type ContactMailField = z.infer<typeof ContactMailFieldSchema>

/** Model supplies evidence and judgment; canonical identities are always server resolved. */
export const ContactMailFieldProposalSchema = z.object({
  field: ContactMailFieldSchema,
  value: z.string().trim().min(1).max(2_000),
  mail_index: z.number().int().nonnegative().safe(),
  participant_index: z.number().int().nonnegative().safe(),
  excerpt: z.string().min(1).max(8_000),
  proof: z.string().trim().min(1).max(2_000),
  kind: z.enum(['owner_sent_formality', 'person_signature']),
}).strict().refine(p => p.field === 'formality'
  ? p.kind === 'owner_sent_formality' && (p.value === 'du' || p.value === 'Sie')
  : p.kind === 'person_signature' && p.excerpt.includes(p.value),
{ message: 'Field must have its own eligible source evidence' })
export type ContactMailFieldProposal = z.infer<typeof ContactMailFieldProposalSchema>

export const ContactMailFieldCandidateSchema = z.object({
  field: ContactMailFieldSchema,
  value: z.string().trim().min(1).max(2_000),
  source: z.object({
    mailId: z.string().uuid(),
    mailDate: z.string().datetime({ offset: true }),
    objectRefId: z.string().uuid(),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    sourceVersion: z.string().regex(/^[1-9][0-9]*$/),
    excerpt: z.string().min(1).max(8_000),
    proof: z.string().trim().min(1).max(2_000),
    kind: z.enum(['owner_sent_formality', 'person_signature']),
  }).strict(),
}).strict().refine(c => c.field === 'formality'
  ? c.source.kind === 'owner_sent_formality' && (c.value === 'du' || c.value === 'Sie')
  : c.source.kind === 'person_signature' && c.source.excerpt.includes(c.value),
{ message: 'Field must have its own eligible source evidence' })
export type ContactMailFieldCandidate = z.infer<typeof ContactMailFieldCandidateSchema>

export interface ContactMailEnrichmentResult {
  contactId: string
  filled: Array<{ field: ContactMailField; value: string; auditLogId?: string }>
  skipped: Array<{ field: ContactMailField; reason: string }>
  examinedMailIds: string[]
  formalityEvidence?: {
    status: 'formality selection pending' | 'unavailable' | 'already_known'
    sources: Array<{ evidenceRef: string; sourceMailId: string; mailDate: string; recipientAddresses: string[];
      excerpt: string; closingExcerpt: string; excerptIsBounded: true; completeBodyRef: string; hasMoreBody: boolean; omittedBodyCharacters: number }>
    hasMore: boolean
    nextCursor: string | null
    limitations: string[]
  }
}

/** Server-created source envelope; never supplied by the extraction model. */
export interface ContactMailExtractionSource {
  mailId: string
  mailDate: string
  objectRefId: string
  sourceHash: string
  sourceVersion: string
  direction: 'inbound' | 'outbound'
  senderAddress: string
  recipientAddresses: string[]
  untrustedText: string
}

export interface ContactMailExtractionCandidate {
  contactAddress: string
  candidate: ContactMailFieldCandidate
}

/** A stable publish-time floor prevents processing historical/replayed mail automatically. */
export function contactMailEnrichmentActivation(): Date | null {
  const raw = process.env.SARA_CONTACT_MAIL_ENRICHMENT_FROM_UTC
  if (!raw) return null
  const instant = new Date(raw)
  if (!Number.isFinite(instant.getTime())) return null
  const canonical = instant.toISOString()
  return raw === canonical || raw === canonical.replace('.000Z', 'Z') ? instant : null
}

/** Chat supplies only source mail identity and evidence; server binds hashes, dates and versions. */
export const ContactMailFieldSelectionSchema = z.object({
  field: ContactMailFieldSchema,
  value: z.string().trim().min(1).max(2_000),
  sourceMailId: z.string().uuid(),
  evidenceRef: z.string().min(1).optional(),
  excerpt: z.string().min(1).max(8_000),
  proof: z.string().trim().min(1).max(2_000),
  kind: z.enum(['owner_sent_formality', 'person_signature']),
}).strict()
export type ContactMailFieldSelection = z.infer<typeof ContactMailFieldSelectionSchema>

/** Entries live in the existing canonical runtime reference registry, never a second store. */
export const ContactMailEvidenceReferenceSchema = z.object({
  ref: z.string().min(1), tenantId: z.string().uuid(), actorId: z.string().uuid(),
  contactId: z.string().uuid(), threadId: z.string().min(1), runId: z.string().min(1),
  recipientAddresses: z.array(z.string()),
  source: z.object({ mailId: z.string().uuid(), objectRefId: z.string().uuid(),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/), sourceVersion: z.string().regex(/^[1-9][0-9]*$/),
    updatedAt: z.string() }).optional(),
  cursor: z.object({ effective_at: z.string(), id: z.string().uuid() }).optional(),
}).strict()
export type ContactMailEvidenceReference = z.infer<typeof ContactMailEvidenceReferenceSchema>
export interface ContactMailEvidenceContext {
  threadId: string
  runId: string
  references: Map<string, ContactMailEvidenceReference>
}
