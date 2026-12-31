import { validateEmailSpeakerView, type EmailMessageSpeakerView } from '../EmailMessageSpeakerView'
import type { EmailMessageSpeakerViewService } from '../EmailMessageSpeakerViewService'
import { SemanticSourceDataError } from '../semantic-memory/admission/SemanticSourceFailure'
import type { EmailAtomicUnitEvidenceBasis } from '../semantic-memory/sources/EmailAtomicUnitEvidenceMapper'
import { mapEmailAuthorship } from './PreparedAtomicUnitEmailSourceMapping'
import type { PreparedEmailMaterializationSource } from './PreparedAtomicUnitEmailMaterializationPipelineService'

type StoredSpeakerView = NonNullable<
  Awaited<ReturnType<EmailMessageSpeakerViewService['readCurrent']>>
>

/** The same source-author test is used by preparation and read-only source measurements. */
export function isEmailSpeakerAtomicUnitEvidence(
  segment: Pick<
    EmailMessageSpeakerView['segments'][number],
    'author' | 'kind' | 'confidence' | 'quoted' | 'text'
  >,
  fromEmail: string | null
): boolean {
  const email = segment.author.email?.trim().toLowerCase()
  return Boolean(
    email &&
    /^[^\s@]+@[^\s@]+$/.test(email) &&
    email === fromEmail?.trim().toLowerCase() &&
    segment.confidence === 'high' &&
    !segment.quoted &&
    (segment.kind === 'own_text' || segment.kind === 'inline_reply') &&
    segment.text.trim()
  )
}

/** Map the canonical speaker view once for evidence, reference context and native contact fields. */
export function mapEmailSpeakerAtomicUnitSource(input: {
  tenantId: string
  messageId: string
  sourceProvider: string
  sourceHash: string
  sourceVersion: string
  sourceObservedAt: string
  fromEmail: string | null
  view: StoredSpeakerView
}) {
  if (!validateEmailSpeakerView(input.view))
    throw new SemanticSourceDataError('EMAIL_MESSAGE_SPEAKER_VIEW_INVALID')
  const evidenceBases: EmailAtomicUnitEvidenceBasis[] = []
  const referenceOnlySpeakerContext: NonNullable<
    PreparedEmailMaterializationSource['context']['referenceOnlySpeakerContext']
  >[number][] = []
  const nativeContactText: string[] = []
  const sender = input.fromEmail?.trim().toLowerCase() || null
  for (const segment of input.view.segments) {
    const email = segment.author.email?.trim().toLowerCase() || null
    const knownAuthor = email !== null && /^[^\s@]+@[^\s@]+$/.test(email)
    const nativeStatement = !segment.quoted && ['own_text', 'inline_reply'].includes(segment.kind)
    const eligible = isEmailSpeakerAtomicUnitEvidence(segment, input.fromEmail)
    if (eligible) {
      const segmentTime =
        segment.sent_at && /(?:Z|[+-]\d{2}:\d{2})$/i.test(segment.sent_at)
          ? new Date(segment.sent_at)
          : null
      evidenceBases.push({
        evidence: {
          kind: 'text_span',
          messageRef: {
            tenant_id: input.tenantId,
            object_type: 'email_message',
            object_id: input.messageId,
          },
          segmentRef: {
            tenant_id: input.tenantId,
            object_type: 'email_message_segment',
            object_id: segment.id,
          },
          startOffset: 0,
          endOffset: segment.text.length,
          sourceHash: input.sourceHash,
        },
        authorship: mapEmailAuthorship(
          { source_provider: input.sourceProvider, from_email_norm: email },
          input.tenantId
        ),
        sourceVersions: [
          {
            object: {
              tenant_id: input.tenantId,
              object_type: 'email_message',
              object_id: input.messageId,
            },
            sourceVersion: input.sourceVersion,
          },
        ],
        sensitivity: 'normal',
        promptText: segment.text,
        coordinateSpace: 'speaker_view',
        observedAt:
          segmentTime && Number.isFinite(segmentTime.getTime())
            ? segmentTime.toISOString()
            : input.sourceObservedAt,
        speaker: {
          kind: segment.kind,
          authorEmail: email,
          authorName: segment.author.name,
          confidence: segment.confidence,
        },
      })
    } else {
      referenceOnlySpeakerContext.push({
        messageId: input.messageId,
        authorEmail: email,
        authorName: segment.author.name,
        sentAt: segment.sent_at,
        kind: segment.kind,
        confidence: segment.confidence,
        text: segment.text,
        ...(segment.links.length
          ? {
              links: segment.links.map((link) => ({
                url: link.url,
                kind: link.kind,
                ownerEmail: email,
              })),
            }
          : {}),
      })
    }
    if (
      knownAuthor &&
      email === sender &&
      segment.confidence === 'high' &&
      !segment.quoted &&
      (nativeStatement || segment.kind === 'signature')
    )
      nativeContactText.push(segment.text)
  }
  return {
    evidenceBases,
    referenceOnlySpeakerContext,
    nativeContactText: nativeContactText.join(''),
  }
}
