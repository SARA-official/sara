import type { EmailReplacementCandidates } from './EmailAtomicUnitReplacementCandidates'
import {hasEmailContactEnrichmentSources} from './EmailAtomicUnitSemanticPromptBasis'
import { isEmailSemanticTextEvidenceBasis } from '../semantic-memory/sources/EmailAtomicUnitEvidenceMapper'
import { redactSensitiveText } from '../logging/SensitiveLogRedaction'
import type {
  PreparedAtomicUnitEmailMaterializationClaim,
  PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'

export interface EmailAtomicUnitSemanticPromptInput {
  readonly replacement_candidates?: {
    readonly candidates: readonly { ref: string; label_key: string; value: string; observed_at: string }[]
    readonly candidates_offered: number
    readonly candidates_total: number
    readonly limitation?: string
  }
  readonly contact_enrichment_sources?: readonly { index: number; direction: 'inbound' | 'outbound'; sender_index: number | null; recipient_indexes: readonly number[]; untrusted_text: string }[]
  readonly reference_only_speaker_context?: readonly {
    readonly message_index: number
    readonly author_address: string | null
    readonly author_name: string | null
    readonly observed_at: string | null
    readonly kind: string
    readonly confidence: 'high' | 'low'
    readonly untrusted_text: string
    readonly links?: readonly {readonly url:string;readonly kind:string;readonly owner_address:string|null}[]
  }[]
  readonly assessment_only?: boolean
  readonly assessment_current_mail?: { readonly untrusted_text: string }
  readonly source_family: 'email_message' | 'email_thread'
  readonly subject: string
  readonly direction?: 'inbound' | 'outbound'
  readonly participants: readonly { readonly index: number; readonly address: string }[]
  readonly sender_index?: number
  readonly recipient_indexes?: readonly number[]
  readonly observed_at: string | null
  readonly message_summaries?: readonly {
    readonly message_index: number
    readonly sender_index: number | null
    readonly observed_at: string | null
    readonly summary: string
  }[]
  readonly bases: readonly {
    readonly index: number
    readonly message_index: number
    readonly sender_index: number | null
    readonly observed_at: string | null
    readonly source_field?: 'subject'
    readonly author_address?: string
    readonly author_name?: string | null
    readonly segment_kind?: 'own_text' | 'inline_reply'
    readonly coordinate_space?: 'speaker_view'
    readonly source_offsets?: {readonly start:number;readonly end:number;readonly unit:'utf16'}
    readonly authorship: 'authored' | 'quoted' | 'forwarded' | 'attributed'
    readonly untrusted_text: string
  }[]
}

export function buildEmailAtomicUnitSemanticInput(input: {
  readonly replacementCandidates?: EmailReplacementCandidates
  readonly claim: PreparedAtomicUnitEmailMaterializationClaim
  readonly preparedSource: PreparedEmailMaterializationSource
}): EmailAtomicUnitSemanticPromptInput {
  const generation = input.claim.sourceGeneration
  if (generation.sourceFamily === 'email_attachment') {
    throw new Error('EMAIL_EXTRACTION_MODEL_FAMILY_UNSUPPORTED')
  }
  const assessmentText = input.preparedSource.context.assessmentInput?.untrustedText
  if (assessmentText && redactSensitiveText(assessmentText) !== assessmentText)
    throw new Error('EMAIL_EXTRACTION_SENSITIVE_BASIS')
  const participants = input.preparedSource.context.participants
  const participantIndex = new Map(
    participants.map((participant, index) => [participant.sourceParticipantRef, index])
  )
  const messageIndexes = new Map<string, number>()
  if(input.preparedSource.evidenceBases.some(basis=>basis.coordinateSpace==='speaker_view'&&!isEmailSemanticTextEvidenceBasis(basis,false)))
    throw new Error('EMAIL_EXTRACTION_SPEAKER_BASIS_INVALID')
  const eligible = input.preparedSource.evidenceBases.filter(
    (basis) =>
      ((isEmailSemanticTextEvidenceBasis(basis, false)) ||
        basis.evidence.kind === 'message_field') &&
      typeof basis.promptText === 'string' &&
      basis.promptText.length > 0
  )
  const limited = eligible
  if (limited.length === 0 && !input.preparedSource.context.assessmentInput && !hasEmailContactEnrichmentSources(input.preparedSource.context.contactEnrichmentSources))
    throw new Error('EMAIL_EXTRACTION_CLEAN_BASIS_MISSING')
  const bases = limited.map((basis, index) => {
    if (basis.evidence.kind !== 'text_span' && basis.evidence.kind !== 'message_field')
      throw new Error('EMAIL_EXTRACTION_CLEAN_BASIS_MISSING')
    const messageId = basis.evidence.messageRef.object_id
    let messageIndex = messageIndexes.get(messageId)
    if (messageIndex === undefined) {
      messageIndex = messageIndexes.size
      messageIndexes.set(messageId, messageIndex)
    }
    const author = participants.find(participant=>participant.sourceParticipantRef===basis.authorship.sourceActorRef)
    if (basis.coordinateSpace==='speaker_view' && (!author || author.addressNorm !== basis.speaker?.authorEmail?.trim().toLowerCase()))
      throw new Error('EMAIL_EXTRACTION_SPEAKER_AUTHOR_MISMATCH')
    return {
      index,
      message_index: messageIndex,
      ...(basis.coordinateSpace==='speaker_view' && basis.evidence.kind==='text_span' ? {
        author_address:author!.addressNorm,author_name:basis.speaker!.authorName,
        segment_kind:basis.speaker!.kind as 'own_text'|'inline_reply',coordinate_space:'speaker_view' as const,
        source_offsets:{start:basis.evidence.startOffset,end:basis.evidence.endOffset,unit:'utf16' as const},
      } : {}),
      sender_index: participantIndex.get(basis.authorship.sourceActorRef) ?? null,
      observed_at: basis.observedAt ?? null,
      ...(basis.evidence.kind === 'message_field' ? { source_field: 'subject' as const } : {}),
      authorship: basis.authorship.kind,
      untrusted_text: basis.promptText!,
    }
  })
  const referenceContext=input.preparedSource.context.referenceOnlySpeakerContext??[]
  if([...referenceContext,...(input.preparedSource.context.contactEnrichmentSources??[])].some(segment=>redactSensitiveText(JSON.stringify(segment))!==JSON.stringify(segment)))
    throw new Error('EMAIL_EXTRACTION_SENSITIVE_BASIS')
  const referenceOnlySpeakerContext=referenceContext.map(segment=>{
    let messageIndex=messageIndexes.get(segment.messageId)
    if(messageIndex===undefined){messageIndex=messageIndexes.size;messageIndexes.set(segment.messageId,messageIndex)}
    return {message_index:messageIndex,author_address:segment.authorEmail,author_name:segment.authorName,
      observed_at:segment.sentAt,kind:segment.kind,confidence:segment.confidence,untrusted_text:segment.text,
      ...(segment.links?.length?{links:segment.links.map(link=>({url:link.url,kind:link.kind,owner_address:link.ownerEmail}))}:{})}
  })
  const contactSources = input.preparedSource.context.contactEnrichmentSources ?? []
  const replacements = input.replacementCandidates
  if (replacements && (replacements.tenant_id !== input.claim.tenantId ||
      replacements.workspace_key !== generation.workspaceKey)) throw new Error('EMAIL_REPLACEMENT_TENANT_MISMATCH')
  const common = {
    ...(replacements ? { replacement_candidates: {
      candidates: replacements.candidates.map(({ ref, label_key, value, observed_at }) => ({ ref, label_key, value, observed_at })),
      candidates_offered: replacements.candidates_offered,
      candidates_total: replacements.candidates_total,
      ...(replacements.candidates_total > replacements.candidates_offered ? {
        limitation: `${replacements.candidates_offered} of ${replacements.candidates_total} eligible units are offered; the remaining units have older or equal last-change times. Missing candidates do not prove that a statement is new.`,
      } : {}),
    } } : {}),
    ...(input.preparedSource.context.assessmentInput ? {
      assessment_current_mail: { untrusted_text: input.preparedSource.context.assessmentInput.untrustedText },
      assessment_only: input.preparedSource.context.metadata.assessment_only === true,
    } : {}),
    ...(referenceOnlySpeakerContext.length?{reference_only_speaker_context:referenceOnlySpeakerContext}:{}),
    ...(contactSources.length ? { contact_enrichment_sources: contactSources.map((source, index) => ({
      index, direction: source.direction,
      sender_index: participants.some(p => p.addressNorm === source.senderAddress)
        ? participants.findIndex(p => p.addressNorm === source.senderAddress) : null,
      recipient_indexes: participants.flatMap((p, i) => source.recipientAddresses.includes(p.addressNorm) ? [i] : []),
      untrusted_text: source.untrustedText,
    })) } : {}),
    source_family: generation.sourceFamily,
    subject: input.preparedSource.context.subject ?? '',
    participants: participants.map((participant, index) => ({
      index,
      address: participant.addressNorm,
    })),
    observed_at: generation.observedAt,
    bases,
  } as const
  if (generation.sourceFamily === 'email_message') {
    const senderIndex = participantIndex.get(generation.sender.sourceParticipantRef)
    return {
      ...common,
      source_family: 'email_message',
      direction: generation.direction,
      ...(input.preparedSource.context.threadContext?.length ? {
        message_summaries: input.preparedSource.context.threadContext.map((message, index) => ({
          message_index: messageIndexes.size + index,
          sender_index: participants.findIndex((participant) => participant.addressNorm === message.senderAddressNorm) < 0
            ? null : participants.findIndex((participant) => participant.addressNorm === message.senderAddressNorm),
          observed_at: message.observedAt,
          summary: [
            'Reference-only thread context, not extraction evidence.',
            message.senderAddressNorm ? `From: ${message.senderAddressNorm}` : '',
            message.subject ? `Subject: ${message.subject}` : '',
            message.untrustedText,
          ].filter(Boolean).join('\n'),
        })),
      } : {}),
      ...(senderIndex === undefined ? {} : { sender_index: senderIndex }),
      recipient_indexes: generation.recipients.flatMap((recipient) => {
        const index = participantIndex.get(recipient.sourceParticipantRef)
        return index === undefined ? [] : [index]
      }),
    }
  }
  const summaries = [...new Set(bases.map(basis=>basis.message_index))].map((messageIndex) => {
    const first = bases.find((basis) => basis.message_index === messageIndex)!
    return {
      message_index: messageIndex,
      sender_index: first.sender_index,
      observed_at: first.observed_at,
      summary: first.untrusted_text,
    }
  })
  return { ...common, source_family: 'email_thread', message_summaries: summaries }
}

export function serializeEmailAtomicUnitSemanticInput(
  input: EmailAtomicUnitSemanticPromptInput
): string {
  return JSON.stringify(input)
}
